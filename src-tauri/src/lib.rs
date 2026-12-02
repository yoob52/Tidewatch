//! Tauri 壳：把 tidewatch-core 暴露成命令，并把引擎事件转给界面。业务逻辑都在 core 里。
mod tray;
mod updater;

use serde::Serialize;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use tauri::{Emitter, Manager};
use tidewatch_core::agent::{adapter, mock_process, AgentKind, Detection};
use tidewatch_core::api::ApiServer;
use tidewatch_core::backup;
use tidewatch_core::db::{self, lock};
use tidewatch_core::engine::{
    CodeReviewOptions, DevelopmentTaskPlan, Engine, EngineConfig, EngineEvent, Finalized, PrInput,
    RejectInput, RunOverrides, RunPlan, SchedulerStatus, StartOptions, TaskDiff, TicketRunConfig,
    TicketRunOptions,
};
use tidewatch_core::git;
use tidewatch_core::prompt;
use tidewatch_core::provider;
use tidewatch_core::secrets;
use tidewatch_core::skills::{self, SkillTarget};
use tidewatch_core::store::members::{self, Member};
use tidewatch_core::store::questions::{self, Question};
use tidewatch_core::store::workflows;
use tidewatch_core::store::{
    attachments, code_reviews, projects, providers, reviews, runs, settings, stats, tasks, tickets,
};
use tidewatch_core::sync;
use tidewatch_core::update;

/// 推给界面的事件名。
pub const ENGINE_EVENT: &str = "tw://engine";

pub struct AppState {
    pub engine: Arc<Engine>,
    pub data_dir: PathBuf,
    /// 本地接口：开着时是 Ok，启动失败时留着原因给设置页显示。
    pub api: Mutex<Option<Result<(ApiServer, bool), String>>>,
}

#[derive(Serialize)]
struct ApiStatus {
    running: bool,
    port: Option<u16>,
    remote: bool,
    error: Option<String>,
    /// 这台机器在局域网里的地址（开了远程访问时给别人用）。
    lan_urls: Vec<String>,
}

/// 按设置开 / 关 / 重启本地接口。
fn apply_api(state: &AppState) {
    // 先拿到接口槽再读设置：两次保存并发时，后拿到槽的一定读到最新设置
    let mut slot = state.api.lock().unwrap();
    let st = settings::get(&db::read(state.engine.db())).unwrap_or_default();
    let unchanged = matches!(&*slot, Some(Ok((server, remote)))
        if st.api_enabled && server.port() == st.api_port && *remote == st.api_remote);
    if !unchanged {
        // 先停旧的再起新的：端口可能相同
        if let Some(Ok((server, _))) = slot.take() {
            server.stop();
        }
        if st.api_enabled {
            *slot = Some(
                ApiServer::start(state.engine.clone(), st.api_port, st.api_remote)
                    .map(|s| (s, st.api_remote))
                    .map_err(err),
            );
        }
    }
}

fn api_status_of(state: &AppState) -> ApiStatus {
    let slot = state.api.lock().unwrap();
    let (running, port, remote, error) = match &*slot {
        Some(Ok((server, remote))) => (true, Some(server.port()), *remote, None),
        Some(Err(e)) => (false, None, false, Some(e.clone())),
        None => (false, None, false, None),
    };
    let lan_urls = match (remote, port) {
        (true, Some(port)) => lan_addresses()
            .into_iter()
            .map(|ip| format!("http://{ip}:{port}"))
            .collect(),
        _ => vec![],
    };
    ApiStatus {
        running,
        port,
        remote,
        error,
        lan_urls,
    }
}

/// 本机对外的 IPv4 地址：向一个外部地址"连接"一个 UDP 套接字（不发任何包），看系统选了哪个本地地址。
fn lan_addresses() -> Vec<String> {
    let probe = || -> std::io::Result<String> {
        let s = std::net::UdpSocket::bind("0.0.0.0:0")?;
        s.connect("10.255.255.255:9")?;
        Ok(s.local_addr()?.ip().to_string())
    };
    probe()
        .ok()
        .filter(|ip| ip != "0.0.0.0")
        .into_iter()
        .collect()
}

// 不带 async 的命令在主线程上跑，会卡住界面：除了只动内存的几个，命令都用 `#[tauri::command(async)]` 放到线程池。
type CmdResult<T> = Result<T, String>;
type State<'a> = tauri::State<'a, AppState>;

fn err(e: impl std::fmt::Display) -> String {
    e.to_string()
}

/// 会碰 git / 文件的命令放到阻塞线程池，不卡界面。
async fn blocking<T: Send + 'static>(
    state: State<'_>,
    f: impl FnOnce(&Engine) -> tidewatch_core::Result<T> + Send + 'static,
) -> CmdResult<T> {
    let engine = state.engine.clone();
    tauri::async_runtime::spawn_blocking(move || f(&engine).map_err(err))
        .await
        .map_err(err)?
}

#[derive(Serialize)]
struct SystemInfo {
    version: &'static str,
    data_dir: String,
    db_path: String,
    schema_version: u32,
    sqlite_version: String,
    git_version: Option<String>,
    long_paths_hint: Option<&'static str>,
    os: &'static str,
    secret_store: String,
}

#[tauri::command(async)]
fn system_info(state: State) -> CmdResult<SystemInfo> {
    // 先跑 git 再拿数据库锁：主线程上的命令（如 ticket_get）不用等 git 退出
    let git_version = git::version();
    let conn = db::read(state.engine.db());
    Ok(SystemInfo {
        version: env!("CARGO_PKG_VERSION"),
        data_dir: state.data_dir.display().to_string(),
        db_path: state.data_dir.join("tidewatch.db").display().to_string(),
        schema_version: db::schema_version(&conn).map_err(err)?,
        sqlite_version: db::sqlite_version(&conn).map_err(err)?,
        git_version,
        long_paths_hint: git::long_paths_hint(),
        os: std::env::consts::OS,
        secret_store: state.engine.secrets().describe(),
    })
}

#[tauri::command]
async fn detect_agents() -> CmdResult<Vec<Detection>> {
    tauri::async_runtime::spawn_blocking(|| {
        tidewatch_core::env_path::refresh_path();
        AgentKind::REAL
            .into_iter()
            .chain([AgentKind::Mock])
            .map(|k| {
                let mut d = adapter(k).detect();
                if k == AgentKind::Mock {
                    // 桌面应用自己就能充当演示 Agent
                    d.installed = true;
                    d.path = std::env::current_exe()
                        .ok()
                        .map(|p| p.display().to_string());
                }
                d
            })
            .collect()
    })
    .await
    .map_err(err)
}

// ---- 设置 ----

#[tauri::command(async)]
fn settings_get(state: State) -> CmdResult<settings::Settings> {
    settings::get(&db::read(state.engine.db())).map_err(err)
}

#[tauri::command(async)]
fn settings_save(state: State, settings: settings::Settings) -> CmdResult<settings::Settings> {
    let conn = lock(state.engine.db());
    // 换工作区目录时把附件带过去；带不过去就不换，否则已有的图会全部找不到
    let old = settings::get(&conn)
        .map_err(err)?
        .workspace(&state.data_dir);
    let new = settings.workspace(&state.data_dir);
    if old != new {
        attachments::carry_over(&old, &new)
            .map_err(|e| format!("附件复制到新的工作区目录时出错，目录没有更换：{e}"))?;
    }
    let saved = settings::save(&conn, &settings).map_err(err)?;
    drop(conn);
    apply_api(&state);
    Ok(saved)
}

// ---- 接口与成员 ----

#[derive(Serialize)]
struct MemberWithToken {
    member: Member,
    /// 只在创建 / 重置时返回这一次。
    token: String,
}

#[tauri::command(async)]
fn api_status(state: State) -> ApiStatus {
    api_status_of(&state)
}

#[tauri::command(async)]
fn member_list(state: State) -> CmdResult<Vec<Member>> {
    members::list(&db::read(state.engine.db())).map_err(err)
}

#[tauri::command(async)]
fn member_create(state: State, name: String, role: String) -> CmdResult<MemberWithToken> {
    members::create(&lock(state.engine.db()), &name, &role)
        .map(|(member, token)| MemberWithToken { member, token })
        .map_err(err)
}

#[tauri::command(async)]
fn member_update(
    state: State,
    id: String,
    name: String,
    role: String,
    disabled: bool,
) -> CmdResult<Member> {
    members::update(&lock(state.engine.db()), &id, &name, &role, disabled).map_err(err)
}

#[tauri::command(async)]
fn member_reset_token(state: State, id: String) -> CmdResult<MemberWithToken> {
    members::reset_token(&lock(state.engine.db()), &id)
        .map(|(member, token)| MemberWithToken { member, token })
        .map_err(err)
}

#[tauri::command(async)]
fn member_delete(state: State, id: String) -> CmdResult<()> {
    members::delete(&lock(state.engine.db()), &id).map_err(err)
}

// ---- 自定义工作流 ----

#[tauri::command(async)]
fn workflow_list(state: State) -> CmdResult<Vec<workflows::Workflow>> {
    workflows::list(&db::read(state.engine.db())).map_err(err)
}

/// `id` 为空是新建。
#[tauri::command(async)]
fn workflow_save(
    state: State,
    id: Option<String>,
    input: workflows::WorkflowInput,
) -> CmdResult<workflows::Workflow> {
    let conn = lock(state.engine.db());
    match id {
        Some(id) => workflows::update(&conn, &id, input),
        None => workflows::create(&conn, input),
    }
    .map_err(err)
}

#[tauri::command(async)]
fn workflow_delete(state: State, id: String) -> CmdResult<()> {
    workflows::delete(&lock(state.engine.db()), &id).map_err(err)
}

#[tauri::command(async)]
fn ticket_stage_pass(
    state: State,
    ticket_id: String,
    stage_id: String,
    note: String,
) -> CmdResult<workflows::StageState> {
    state
        .engine
        .pass_stage(&ticket_id, &stage_id, &note)
        .map_err(err)
}

#[tauri::command(async)]
fn ticket_stage_reject(
    state: State,
    ticket_id: String,
    stage_id: String,
    reason: String,
    to: Option<String>,
) -> CmdResult<workflows::StageState> {
    state
        .engine
        .reject_stage(&ticket_id, &stage_id, &reason, to.as_deref())
        .map_err(err)
}

/// 执行（或重跑）轮到的 AI 环节 / 命令门禁。
#[tauri::command(async)]
fn ticket_stage_run(
    state: State,
    ticket_id: String,
    stage_id: String,
) -> CmdResult<workflows::StageState> {
    state.engine.run_stage(&ticket_id, &stage_id).map_err(err)
}

/// `workflow_id` 为空重新按规则匹配。
#[tauri::command(async)]
fn ticket_workflow_set(
    state: State,
    ticket_id: String,
    workflow_id: Option<String>,
) -> CmdResult<tickets::Ticket> {
    state
        .engine
        .set_ticket_workflow(&ticket_id, workflow_id.as_deref())
        .map_err(err)
}

#[tauri::command(async)]
fn workflow_presets() -> Vec<workflows::WorkflowInput> {
    workflows::presets()
}

// ---- 外部同步 ----

#[tauri::command(async)]
fn sync_source_list(state: State) -> CmdResult<Vec<sync::SyncSource>> {
    sync::list(&db::read(state.engine.db())).map_err(err)
}

/// `id` 为空是新建。`secret`：`None` 不动，空串清除。
#[tauri::command(async)]
fn sync_source_save(
    state: State,
    id: Option<String>,
    input: sync::SourceInput,
    secret: Option<String>,
) -> CmdResult<sync::SyncSource> {
    let conn = lock(state.engine.db());
    let saved = match id {
        Some(id) => sync::update(&conn, &id, input),
        None => sync::create(&conn, input),
    }
    .map_err(err)?;
    match secret {
        Some(s) => {
            sync::store_secret(&conn, state.engine.secrets(), &saved.id, Some(&s)).map_err(err)
        }
        None => Ok(saved),
    }
}

#[tauri::command(async)]
fn sync_source_delete(state: State, id: String) -> CmdResult<()> {
    sync::delete(&lock(state.engine.db()), state.engine.secrets(), &id).map_err(err)
}

/// 联网，可能要几秒到几十秒：放到后台线程，不卡界面。
#[tauri::command(async)]
fn sync_run(state: State, id: String) -> CmdResult<sync::SyncReport> {
    let ws = workspace(&state, &db::read(state.engine.db()));
    sync::run(state.engine.db(), state.engine.secrets(), &ws, &id).map_err(err)
}

#[derive(Serialize)]
struct FeishuImported {
    ticket: tickets::Ticket,
    warnings: Vec<String>,
}

#[tauri::command(async)]
fn sync_feishu_import(state: State, source_id: String, url: String) -> CmdResult<FeishuImported> {
    let ws = workspace(&state, &db::read(state.engine.db()));
    let (ticket, warnings) = sync::import_feishu(
        state.engine.db(),
        state.engine.secrets(),
        &ws,
        &source_id,
        &url,
    )
    .map_err(err)?;
    Ok(FeishuImported { ticket, warnings })
}

/// 把外部的新版本导入为新的 PRD 版本；正文已锁定的工单先发起变更。
#[tauri::command(async)]
fn sync_apply(state: State, ticket_id: String) -> CmdResult<tickets::Ticket> {
    let ticket = tickets::get(&lock(state.engine.db()), &ticket_id).map_err(err)?;
    if sync::needs_change_request(&ticket).map_err(err)? {
        state
            .engine
            .request_change(&ticket.id, "外部来源的内容有更新", false)
            .map_err(err)?;
    }
    sync::apply_pending(&mut lock(state.engine.db()), &ticket.id).map_err(err)
}

#[tauri::command(async)]
fn sync_dismiss(state: State, ticket_id: String) -> CmdResult<()> {
    sync::dismiss_pending(&lock(state.engine.db()), &ticket_id).map_err(err)
}

#[tauri::command(async)]
fn ticket_assign(
    state: State,
    id: String,
    member_id: Option<String>,
) -> CmdResult<tickets::Ticket> {
    let t =
        tickets::set_assignee(&lock(state.engine.db()), &id, member_id.as_deref()).map_err(err)?;
    state.engine.ticket_changed(&t.id);
    Ok(t)
}

// ---- Agent 的提问 ----

#[tauri::command(async)]
fn question_list(state: State, ticket_id: Option<String>) -> CmdResult<Vec<Question>> {
    let conn = db::read(state.engine.db());
    match ticket_id {
        Some(id) => questions::list_for_ticket(&conn, &id),
        None => questions::list_open(&conn),
    }
    .map_err(err)
}

#[tauri::command(async)]
fn question_answer(state: State, id: String, answer: String) -> CmdResult<Question> {
    state
        .engine
        .answer_question(&id, &answer, None)
        .map_err(err)
}

#[tauri::command(async)]
fn question_dismiss(state: State, id: String) -> CmdResult<Question> {
    state.engine.dismiss_question(&id).map_err(err)
}

// ---- 项目 ----

#[tauri::command(async)]
fn project_list(state: State) -> CmdResult<Vec<projects::Project>> {
    projects::list(&db::read(state.engine.db())).map_err(err)
}

#[tauri::command]
async fn project_save(
    state: State<'_>,
    id: Option<String>,
    input: projects::ProjectInput,
) -> CmdResult<projects::Project> {
    blocking(state, move |e| {
        let conn = lock(e.db());
        match id {
            Some(id) => projects::update(&conn, &id, input),
            None => projects::create(&conn, input),
        }
    })
    .await
}

#[tauri::command(async)]
fn project_delete(state: State, id: String) -> CmdResult<()> {
    projects::delete(&lock(state.engine.db()), &id).map_err(err)
}

/// 仓库根目录的 AGENTS.md / CLAUDE.md，供导入为上下文卡片。
#[tauri::command(async)]
fn project_agent_docs(path: String) -> Vec<(String, String)> {
    projects::read_agent_docs(&path)
}

// ---- Provider ----

#[tauri::command(async)]
fn provider_list(state: State) -> CmdResult<Vec<providers::Provider>> {
    providers::list(&db::read(state.engine.db())).map_err(err)
}

/// `secret`：不传 = 不动现有密钥；空串 = 清除；其它 = 存入凭据管理器。
#[tauri::command(async)]
fn provider_save(
    state: State,
    id: Option<String>,
    input: providers::ProviderInput,
    secret: Option<String>,
) -> CmdResult<providers::Provider> {
    let conn = lock(state.engine.db());
    let p = match id {
        Some(id) => providers::update(&conn, &id, input),
        None => providers::create(&conn, input),
    }
    .map_err(err)?;
    match secret {
        Some(s) => {
            providers::store_secret(&conn, state.engine.secrets(), &p.id, Some(&s)).map_err(err)
        }
        None => Ok(p),
    }
}

/// Claude Code / Codex 各自能不能直接用这个协议的 Provider；不能时给出 LiteLLM 桥接的配置示例。
/// 只看表单里的协议、地址和模型，不读密钥。
#[tauri::command(async)]
fn provider_compat(
    name: String,
    protocol: String,
    base_url: Option<String>,
    default_model: Option<String>,
) -> CmdResult<Vec<provider::Compat>> {
    Ok(provider::compatibility(&provider::ProviderConfig {
        name,
        protocol: provider::Protocol::parse(&protocol).map_err(err)?,
        base_url,
        default_model,
        small_model: None,
        extra_env: vec![],
    }))
}

#[tauri::command(async)]
fn provider_delete(state: State, id: String) -> CmdResult<()> {
    let conn = lock(state.engine.db());
    providers::delete(&conn, &id).map_err(err)?;
    state
        .engine
        .secrets()
        .delete(&providers::secret_name(&id))
        .map_err(err)
}

// ---- 工单 ----

#[derive(Serialize)]
struct TicketSummary {
    #[serde(flatten)]
    ticket: tickets::Ticket,
    tasks_total: usize,
    /// 待验收 / 已通过 / 已合并
    tasks_done: usize,
    tasks_running: usize,
    /// 预审提出、还没处理的问题数。
    issues_open: usize,
    /// 正在等的自定义环节（自定义工作流）。
    waiting_stage: Option<String>,
}

#[tauri::command(async)]
fn ticket_list(state: State, query: Option<String>) -> CmdResult<Vec<TicketSummary>> {
    let conn = db::read(state.engine.db());
    let all_tasks = tasks::list_all(&conn).map_err(err)?;
    let open_issues = reviews::open_counts(&conn).map_err(err)?;
    let mut waiting: std::collections::HashMap<String, String> = workflows::waiting(&conn)
        .map_err(err)?
        .into_iter()
        .collect();
    Ok(tickets::list(&conn, query.as_deref())
        .map_err(err)?
        .into_iter()
        .map(|ticket| {
            let mine = all_tasks
                .iter()
                .filter(|t| t.ticket_id == ticket.id && t.status != "cancelled");
            let (mut total, mut done, mut running) = (0, 0, 0);
            for t in mine {
                total += 1;
                done += matches!(t.status.as_str(), "review" | "accepted" | "merged") as usize;
                running += matches!(t.status.as_str(), "queued" | "running") as usize;
            }
            TicketSummary {
                issues_open: open_issues.get(&ticket.id).copied().unwrap_or(0),
                waiting_stage: waiting.remove(&ticket.id),
                ticket,
                tasks_total: total,
                tasks_done: done,
                tasks_running: running,
            }
        })
        .collect())
}

#[derive(Serialize)]
struct TicketDetail {
    ticket: tickets::Ticket,
    versions: Vec<tickets::PrdVersion>,
    tasks: Vec<tasks::Task>,
    runs: Vec<runs::Run>,
    timeline: Vec<tickets::TimelineEvent>,
    /// 每次 AI 预审的结果，旧的在前。
    reviews: Vec<reviews::Review>,
    issues: Vec<reviews::Issue>,
    /// 最近一份拆分建议 / 变更影响分析。
    split: Option<reviews::Proposal>,
    impact: Option<reviews::Proposal>,
    artifacts: Vec<tasks::Artifact>,
    /// AI 交叉审查的结果，新的在前。
    code_reviews: Vec<code_reviews::CodeReview>,
    /// Agent 提的问题，旧的在前。
    questions: Vec<Question>,
    /// 外部来源（GitHub Issue / 飞书文档），以及有没有还没导入的新版本。
    source: Option<sync::TicketSource>,
    /// 自定义工作流的环节，按顺序；没有工作流时为空。
    stages: Vec<workflows::StageState>,
    /// 建单时固化的工作流模板。
    workflow: Option<workflows::WorkflowSnapshot>,
    /// 这张工单实际生效的策略（模板覆盖 + 全局默认）。
    strategy: workflows::Effective,
    /// 负责人的名字。
    assignee: Option<String>,
}

#[tauri::command(async)]
fn ticket_get(state: State, id: String) -> CmdResult<TicketDetail> {
    let conn = db::read(state.engine.db());
    let ticket = tickets::get(&conn, &id).map_err(err)?;
    Ok(TicketDetail {
        versions: tickets::prd_versions(&conn, &ticket.id).map_err(err)?,
        tasks: tasks::list_for_ticket(&conn, &ticket.id).map_err(err)?,
        runs: runs::list_for_ticket(&conn, &ticket.id).map_err(err)?,
        timeline: tickets::timeline(&conn, &ticket.id).map_err(err)?,
        reviews: reviews::list(&conn, &ticket.id).map_err(err)?,
        issues: reviews::issues(&conn, &ticket.id).map_err(err)?,
        split: reviews::latest_proposal(&conn, &ticket.id, "split").map_err(err)?,
        impact: reviews::latest_proposal(&conn, &ticket.id, "impact").map_err(err)?,
        artifacts: tasks::artifacts_for_ticket(&conn, &ticket.id).map_err(err)?,
        code_reviews: code_reviews::list_for_ticket(&conn, &ticket.id).map_err(err)?,
        questions: questions::list_for_ticket(&conn, &ticket.id).map_err(err)?,
        source: sync::ticket_source(&conn, &ticket.id).map_err(err)?,
        stages: workflows::stages_of(&conn, &ticket).map_err(err)?,
        workflow: workflows::snapshot_of(&conn, &ticket).map_err(err)?,
        strategy: workflows::effective(&conn, &ticket).map_err(err)?,
        assignee: ticket
            .assignee_id
            .as_deref()
            .and_then(|id| members::get(&conn, id).ok())
            .map(|m| m.name),
        ticket,
    })
}

#[tauri::command(async)]
fn ticket_create(state: State, input: tickets::TicketInput) -> CmdResult<tickets::Ticket> {
    let mut conn = lock(state.engine.db());
    let t = tickets::create(&mut conn, input).map_err(err)?;
    // 导入 / 粘贴时先放在收件箱里的图，挪到这张工单的目录
    let ws = workspace(&state, &conn);
    let _ = attachments::relocate(&conn, &ws, &t.id, &t.key);
    Ok(t)
}

fn workspace(state: &State, conn: &tidewatch_core::rusqlite::Connection) -> PathBuf {
    settings::get(conn)
        .unwrap_or_default()
        .workspace(&state.data_dir)
}

// ---- 图片附件 ----

/// 存一张图（粘贴 / 上传）。`ticket_id` 为空表示工单还没建，建单时认领。
#[tauri::command(async)]
fn attachment_add(
    state: State,
    ticket_id: Option<String>,
    file_name: String,
    data_base64: String,
    origin: String,
) -> CmdResult<attachments::Attachment> {
    let bytes = attachments::decode_base64(&data_base64).map_err(err)?;
    let conn = lock(state.engine.db());
    let ticket = ticket_id
        .map(|id| tickets::get(&conn, &id))
        .transpose()
        .map_err(err)?;
    attachments::add(
        &conn,
        &workspace(&state, &conn),
        ticket.as_ref().map(|t| (t.id.as_str(), t.key.as_str())),
        &file_name,
        &bytes,
        &origin,
    )
    .map_err(err)
}

#[tauri::command(async)]
fn attachment_list(state: State, ticket_id: String) -> CmdResult<Vec<attachments::Attachment>> {
    attachments::list_for_ticket(&db::read(state.engine.db()), &ticket_id).map_err(err)
}

/// 图片内容（data URL），界面渲染用。
#[tauri::command(async)]
fn attachment_data(state: State, id: String) -> CmdResult<String> {
    let conn = db::read(state.engine.db());
    let a = attachments::get(&conn, &id).map_err(err)?;
    attachments::data_url(&workspace(&state, &conn), &a).map_err(err)
}

#[tauri::command(async)]
fn attachment_describe(
    state: State,
    id: String,
    description: String,
) -> CmdResult<attachments::Attachment> {
    attachments::set_description(&lock(state.engine.db()), &id, &description).map_err(err)
}

/// 导入用户在文件对话框里选中的 md / txt / docx / pdf：返回 Markdown，图片存成附件。
#[tauri::command(async)]
fn import_document(state: State, path: String) -> CmdResult<tidewatch_core::import::Imported> {
    let p = std::path::Path::new(&path);
    let meta = std::fs::metadata(p).map_err(err)?;
    if meta.len() > tidewatch_core::import::MAX_FILE_BYTES as u64 {
        return Err("文件超过 50 MB，没有导入。".into());
    }
    let bytes = std::fs::read(p).map_err(err)?;
    let name = p
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("导入的文件")
        .to_string();
    let conn = lock(state.engine.db());
    tidewatch_core::import::import(&conn, &workspace(&state, &conn), &name, &bytes, p.parent())
        .map_err(err)
}

#[tauri::command(async)]
fn ticket_update(
    state: State,
    id: String,
    input: tickets::TicketInput,
) -> CmdResult<tickets::Ticket> {
    tickets::update(&mut lock(state.engine.db()), &id, input).map_err(err)
}

#[tauri::command(async)]
fn ticket_set_agent(
    state: State,
    id: String,
    agent: Option<String>,
    provider_id: Option<String>,
) -> CmdResult<tickets::Ticket> {
    tickets::set_agent_defaults(&lock(state.engine.db()), &id, agent, provider_id).map_err(err)
}

#[tauri::command(async)]
fn ticket_bind_projects(
    state: State,
    id: String,
    projects: Vec<tickets::TicketProject>,
) -> CmdResult<tickets::Ticket> {
    tickets::bind_projects(&mut lock(state.engine.db()), &id, &projects).map_err(err)
}

#[tauri::command(async)]
fn ticket_save_prd(
    state: State,
    id: String,
    content: String,
    note: Option<String>,
    origin: Option<String>,
) -> CmdResult<tickets::PrdVersion> {
    // 界面只能存两种来源：手动编辑、图片变更（贴图、替换、改效力、移除）
    let origin = match origin.as_deref() {
        Some("image") => "image",
        _ => "edit",
    };
    tickets::save_prd_as(
        &mut lock(state.engine.db()),
        &id,
        &content,
        origin,
        note.as_deref(),
    )
    .map_err(err)
}

/// 手动流转。提交预审和定稿各有自己的命令（要起 AI 运行、做校验），这里转过去，
/// 免得从看板拖动时绕开它们。
#[tauri::command(async)]
fn ticket_transition(state: State, id: String, to: String) -> CmdResult<tickets::Ticket> {
    match to.as_str() {
        "ai_review" => {
            let run = state.engine.start_review(&id).map_err(err)?;
            let ticket_id = run.ticket_id.unwrap_or(id);
            tickets::get(&lock(state.engine.db()), &ticket_id).map_err(err)
        }
        "finalized" => Ok(state.engine.finalize(&id, false).map_err(err)?.ticket),
        _ => {
            let current = tickets::get(&lock(state.engine.db()), &id).map_err(err)?;
            match (current.status.as_str(), to.as_str()) {
                // 定稿后开始开发：能开始的子任务一起入队
                ("finalized", "developing") => {
                    state.engine.start_development(&current.id).map_err(err)?;
                }
                // 预审还在跑：停掉它，引擎收尾时把工单送回人工审核
                ("ai_review", "human_review") => {
                    let active: Vec<String> =
                        runs::list_for_ticket(&lock(state.engine.db()), &current.id)
                            .map_err(err)?
                            .into_iter()
                            .filter(|r| {
                                r.task_id.is_none() && runs::ACTIVE.contains(&r.status.as_str())
                            })
                            .map(|r| r.id)
                            .collect();
                    if active.is_empty() {
                        tickets::transition(&mut lock(state.engine.db()), &current.id, &to)
                            .map_err(err)?;
                    }
                    for run_id in active {
                        state.engine.stop_run(&run_id).map_err(err)?;
                    }
                }
                _ => {
                    tickets::transition(&mut lock(state.engine.db()), &current.id, &to)
                        .map_err(err)?;
                }
            }
            tickets::get(&lock(state.engine.db()), &current.id).map_err(err)
        }
    }
}

// ---- 预审与定稿 ----

/// 提交 AI 预审。
#[tauri::command(async)]
fn review_start(
    state: State,
    id: String,
    options: Option<TicketRunOptions>,
) -> CmdResult<runs::Run> {
    state
        .engine
        .start_review_with(&id, true, options.unwrap_or_default())
        .map_err(err)
}

#[tauri::command(async)]
fn ticket_run_config(state: State, id: String, purpose: String) -> CmdResult<TicketRunConfig> {
    state.engine.ticket_run_config(&id, &purpose).map_err(err)
}

/// 不跑 AI，直接进入人工审核（没有可用的 Agent，或者这份需求不需要预审）。
#[tauri::command(async)]
fn review_skip(state: State, id: String) -> CmdResult<tickets::Ticket> {
    let mut conn = lock(state.engine.db());
    let t = tickets::get(&conn, &id).map_err(err)?;
    if t.status == "draft" {
        tickets::transition(&mut conn, &t.id, "ai_review").map_err(err)?;
    }
    tickets::transition(&mut conn, &t.id, "human_review").map_err(err)
}

/// 采纳 / 忽略这个问题后正文会变成什么样（确认前预览，可以再改）。
#[tauri::command(async)]
fn issue_preview(
    state: State,
    id: String,
    action: String,
    note: Option<String>,
) -> CmdResult<String> {
    let conn = lock(state.engine.db());
    let issue = reviews::issue(&conn, &id).map_err(err)?;
    let prd = tickets::current_prd(&conn, &issue.ticket_id)
        .map_err(err)?
        .map(|v| v.content_md)
        .unwrap_or_default();
    reviews::proposed_prd(&prd, &issue, &action, note.as_deref().unwrap_or("")).map_err(err)
}

#[tauri::command(async)]
fn issue_resolve(
    state: State,
    id: String,
    action: String,
    note: Option<String>,
    content: Option<String>,
) -> CmdResult<reviews::Issue> {
    reviews::resolve(
        &mut lock(state.engine.db()),
        &id,
        &action,
        note.as_deref(),
        content.as_deref(),
    )
    .map_err(err)
}

/// 把待确认的问题整理成一段可以发给需求方的文字。
#[tauri::command(async)]
fn questions_export(state: State, id: String) -> CmdResult<String> {
    reviews::export_questions(&lock(state.engine.db()), &id).map_err(err)
}

#[tauri::command(async)]
fn criteria_set(state: State, id: String, criteria: Vec<String>) -> CmdResult<tickets::Ticket> {
    tickets::set_criteria(&lock(state.engine.db()), &id, criteria).map_err(err)
}

/// 定稿；`split` 为真时让 AI 给出拆分建议（变更后再次定稿且已有子任务时，改为影响分析）。
#[tauri::command(async)]
fn ticket_finalize(
    state: State,
    id: String,
    split: bool,
    options: Option<TicketRunOptions>,
) -> CmdResult<Finalized> {
    state
        .engine
        .finalize_with(&id, split, options.unwrap_or_default())
        .map_err(err)
}

#[tauri::command(async)]
fn proposal_regenerate(
    state: State,
    id: String,
    options: Option<TicketRunOptions>,
) -> CmdResult<runs::Run> {
    state
        .engine
        .regenerate_proposal_with(&id, options.unwrap_or_default())
        .map_err(err)
}

#[tauri::command(async)]
fn proposal_discard(state: State, id: String) -> CmdResult<()> {
    state.engine.discard_proposal(&id).map_err(err)
}

#[tauri::command(async)]
fn split_apply(
    state: State,
    id: String,
    tasks: Vec<reviews::TaskDraft>,
) -> CmdResult<Vec<tasks::Task>> {
    state.engine.apply_split(&id, tasks).map_err(err)
}

#[tauri::command(async)]
fn impact_apply(
    state: State,
    id: String,
    impacts: Vec<reviews::TaskImpact>,
    new_tasks: Vec<reviews::TaskDraft>,
) -> CmdResult<Vec<tasks::Task>> {
    state
        .engine
        .apply_impact(&id, impacts, new_tasks)
        .map_err(err)
}

/// 开始开发：能开始的子任务全部入队。
#[tauri::command(async)]
fn development_start(
    state: State,
    id: String,
    runtime: Option<std::collections::HashMap<String, RunOverrides>>,
) -> CmdResult<Vec<runs::Run>> {
    state
        .engine
        .start_development_with(&id, runtime.unwrap_or_default())
        .map_err(err)
}

#[tauri::command(async)]
fn development_plan(state: State, id: String) -> CmdResult<Vec<DevelopmentTaskPlan>> {
    state.engine.development_plan(&id).map_err(err)
}

/// 发起变更：定稿后的工单回到人工审核。
#[tauri::command]
async fn change_request(
    state: State<'_>,
    id: String,
    reason: String,
    stop_running: bool,
) -> CmdResult<tickets::Ticket> {
    blocking(state, move |e| e.request_change(&id, &reason, stop_running)).await
}

// ---- Prompt 模板 ----

#[tauri::command(async)]
fn prompt_templates(state: State) -> CmdResult<Vec<prompt::TemplateInfo>> {
    let ov = prompt::load_overrides(&db::read(state.engine.db())).map_err(err)?;
    Ok(prompt::template_infos(&ov))
}

#[derive(Serialize)]
struct PromptPreview {
    text: String,
    /// 模板里写了、但这个模板不认识的变量（多半是拼错了）。
    unknown_variables: Vec<String>,
}

#[tauri::command(async)]
fn prompt_preview(name: String, content: String) -> CmdResult<PromptPreview> {
    Ok(PromptPreview {
        text: prompt::preview(&name, &content).map_err(err)?,
        unknown_variables: prompt::unknown_variables(&name, &content).map_err(err)?,
    })
}

/// 保存自定义模板；`content` 为空恢复默认。
#[tauri::command(async)]
fn prompt_save(
    state: State,
    name: String,
    content: Option<String>,
) -> CmdResult<Vec<prompt::TemplateInfo>> {
    let conn = lock(state.engine.db());
    prompt::save_override(&conn, &name, content.as_deref()).map_err(err)?;
    Ok(prompt::template_infos(
        &prompt::load_overrides(&conn).map_err(err)?,
    ))
}

/// 智能创建：从粘贴 / 导入的 Markdown 预填标题、类型、建议的项目、优先级、标签和 Bug 三要素。
/// 只用本机规则，不联网。
#[tauri::command(async)]
fn ticket_draft(state: State, markdown: String) -> CmdResult<tickets::Draft> {
    let all = projects::list(&db::read(state.engine.db())).map_err(err)?;
    Ok(tickets::smart_draft(&markdown, &all))
}

/// 智能创建的 AI 分析：让默认 Agent 只读地看一遍正文，结果只用来预填表单。
#[tauri::command]
async fn ticket_analyze(
    state: State<'_>,
    markdown: String,
) -> CmdResult<tidewatch_core::engine::SmartAnalysis> {
    blocking(state, move |e| e.smart_analyze(&markdown)).await
}

#[tauri::command]
fn ticket_analyze_cancel(state: State) {
    state.engine.cancel_smart_analysis();
}

/// 读取用户在文件对话框里选中的 Markdown / 文本文件。
#[tauri::command(async)]
fn read_text_file(path: String) -> CmdResult<String> {
    let p = std::path::Path::new(&path);
    let ext = p
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    if !matches!(ext.as_str(), "md" | "markdown" | "txt") {
        return Err("只支持导入 .md / .markdown / .txt 文件。".into());
    }
    let meta = std::fs::metadata(p).map_err(err)?;
    if meta.len() > 2 * 1024 * 1024 {
        return Err("文件超过 2 MB，请先精简。".into());
    }
    let bytes = std::fs::read(p).map_err(err)?;
    String::from_utf8(bytes).map_err(|_| "文件不是 UTF-8 编码。".to_string())
}

// ---- 子任务 ----

#[tauri::command(async)]
fn task_create(state: State, input: tasks::TaskInput) -> CmdResult<tasks::Task> {
    tasks::create(&mut lock(state.engine.db()), input).map_err(err)
}

#[tauri::command(async)]
fn task_update(state: State, id: String, input: tasks::TaskInput) -> CmdResult<tasks::Task> {
    tasks::update(&lock(state.engine.db()), &id, input).map_err(err)
}

#[tauri::command(async)]
fn task_plan(state: State, id: String, options: StartOptions) -> CmdResult<RunPlan> {
    state.engine.plan(&id, &options).map_err(err)
}

#[tauri::command(async)]
fn task_start(state: State, id: String, options: StartOptions) -> CmdResult<runs::Run> {
    state.engine.start_task(&id, options).map_err(err)
}

#[tauri::command(async)]
fn task_accept(state: State, id: String) -> CmdResult<tasks::Task> {
    state.engine.accept_task(&id).map_err(err)
}

/// 打回，可以带 Diff 上的行内评论；`input.rerun` 时立刻入队返工。
#[tauri::command(async)]
fn task_reject(state: State, id: String, input: RejectInput) -> CmdResult<tasks::Task> {
    state.engine.reject_task_with(&id, input).map_err(err)
}

/// AI 交叉审查：开一个新会话只读审查这个子任务的 Diff。
#[tauri::command(async)]
fn code_review_start(
    state: State,
    task_id: String,
    agent: Option<String>,
    provider_id: Option<String>,
) -> CmdResult<runs::Run> {
    state
        .engine
        .start_code_review(&task_id, CodeReviewOptions { agent, provider_id })
        .map_err(err)
}

#[derive(Serialize)]
struct UpdateStatus {
    #[serde(flatten)]
    info: update::UpdateInfo,
    /// 这个版本不能在应用内安装的原因；能装时为空。
    install_blocked: Option<String>,
}

/// 联网看有没有新版本。应用启动时或用户手动点「检查更新」时调用。
#[tauri::command]
async fn update_check(app: tauri::AppHandle) -> CmdResult<UpdateStatus> {
    let info = tauri::async_runtime::spawn_blocking(|| {
        // 自己分发的构建可以在编译时用 TIDEWATCH_RELEASES_URL 换成自己的发布源；运行时不能改
        let url = option_env!("TIDEWATCH_RELEASES_URL").unwrap_or(update::RELEASES_URL);
        update::check(env!("CARGO_PKG_VERSION"), url).map_err(err)
    })
    .await
    .map_err(err)??;
    Ok(UpdateStatus {
        info,
        install_blocked: updater::blocked(&app),
    })
}

/// 下载、校验并安装最新版本，然后重启。只在用户点了「下载并安装」并确认之后调用；
/// 有运行在进行时不装，下载和安装期间也不开始新的运行，免得把 Agent 留成孤儿进程。
#[tauri::command]
async fn update_install(
    app: tauri::AppHandle,
    state: State<'_>,
    expected_version: String,
) -> CmdResult<()> {
    if let Some(why) = updater::blocked(&app) {
        return Err(why);
    }
    // 下载要几分钟：这期间不派发新的运行，装完进程就退出了
    let hold = state.engine.hold().map_err(err)?;
    let res = updater::install(&app, &expected_version).await;
    drop(hold);
    res
}

/// 用系统浏览器打开发布页一类的地址。只接受 https，免得页面内容借它打开本地文件或别的协议。
#[tauri::command(async)]
fn open_url(app: tauri::AppHandle, url: String) -> CmdResult<()> {
    use tauri_plugin_opener::OpenerExt;
    if !url.starts_with("https://") {
        return Err("只能打开 https 地址。".into());
    }
    app.opener().open_url(url, None::<&str>).map_err(err)
}

#[tauri::command(async)]
fn backup_list(state: State) -> Vec<backup::BackupFile> {
    backup::list(&state.data_dir)
}

/// 立刻备份一份数据库。
#[tauri::command]
async fn backup_now(state: State<'_>) -> CmdResult<Vec<backup::BackupFile>> {
    let dir = state.data_dir.clone();
    blocking(state, move |e| {
        backup::now(&lock(e.db()), &dir)?;
        Ok(backup::list(&dir))
    })
    .await
}

/// 把全部工单导出成 Markdown 归档（带附件和一份数据库快照），放到用户选的目录下。
#[tauri::command]
async fn export_tickets(state: State<'_>, dest: String) -> CmdResult<backup::Exported> {
    let data_dir = state.data_dir.clone();
    blocking(state, move |e| {
        let conn = lock(e.db());
        let ws = settings::get(&conn)?.workspace(&data_dir);
        backup::export(&conn, &ws, std::path::Path::new(&dest))
    })
    .await
}

/// 把子任务的分支推到远程。只有用户点了才会调用。
#[tauri::command]
async fn task_push(state: State<'_>, id: String) -> CmdResult<tasks::Task> {
    blocking(state, move |e| e.push_task(&id)).await
}

/// 开 PR 对话框里预填的标题和正文。
#[tauri::command(async)]
fn task_pr_draft(state: State, id: String) -> CmdResult<PrInput> {
    state.engine.pr_draft(&id).map_err(err)
}

/// 推送分支并用 `gh pr create` 开 PR。
#[tauri::command]
async fn task_pr_create(state: State<'_>, id: String, input: PrInput) -> CmdResult<tasks::Task> {
    blocking(state, move |e| e.create_pr(&id, input)).await
}

#[tauri::command]
async fn task_merge(state: State<'_>, id: String) -> CmdResult<tasks::Task> {
    blocking(state, move |e| e.merge_task(&id)).await
}

#[tauri::command]
async fn task_cancel(state: State<'_>, id: String) -> CmdResult<tasks::Task> {
    blocking(state, move |e| e.cancel_task(&id)).await
}

/// 多 Agent 同题对比：给这个子任务另建几个候选，一起入队。
#[tauri::command]
async fn task_compare(
    state: State<'_>,
    id: String,
    options: Vec<tasks::CompareOption>,
) -> CmdResult<Vec<tasks::Task>> {
    blocking(state, move |e| e.compare_task(&id, options)).await
}

/// 采用这个候选的结果，同组其余的取消。
#[tauri::command]
async fn task_adopt(state: State<'_>, id: String) -> CmdResult<tasks::Task> {
    blocking(state, move |e| e.adopt_candidate(&id)).await
}

#[tauri::command]
async fn task_diff(state: State<'_>, id: String) -> CmdResult<TaskDiff> {
    blocking(state, move |e| e.task_diff(&id)).await
}

// ---- 运行 ----

#[derive(Serialize)]
struct RunRow {
    #[serde(flatten)]
    run: runs::Run,
    ticket_key: Option<String>,
    ticket_title: Option<String>,
    task_title: Option<String>,
}

fn run_row(conn: &db::Connection, run: runs::Run) -> RunRow {
    let ticket = run
        .ticket_id
        .as_deref()
        .and_then(|id| tickets::get(conn, id).ok());
    let task = run
        .task_id
        .as_deref()
        .and_then(|id| tasks::get(conn, id).ok());
    RunRow {
        ticket_key: ticket.as_ref().map(|t| t.key.clone()),
        ticket_title: ticket.map(|t| t.title),
        task_title: task.map(|t| t.title),
        run,
    }
}

#[tauri::command(async)]
fn run_list(state: State, limit: Option<u32>) -> CmdResult<Vec<RunRow>> {
    let conn = db::read(state.engine.db());
    Ok(runs::list_recent(&conn, limit.unwrap_or(200))
        .map_err(err)?
        .into_iter()
        .map(|mut run| {
            // 列表不需要 Prompt 全文
            run.prompt = String::new();
            run_row(&conn, run)
        })
        .collect())
}

#[derive(Serialize)]
struct RunDetail {
    run: RunRow,
    events: Vec<runs::RunEventRow>,
    reports: Vec<runs::TestReport>,
}

/// `after`：只取序号大于它的事件（增量刷新）。
#[tauri::command(async)]
fn run_get(state: State, id: String, after: Option<i64>) -> CmdResult<RunDetail> {
    let conn = db::read(state.engine.db());
    Ok(RunDetail {
        run: run_row(&conn, runs::get(&conn, &id).map_err(err)?),
        events: runs::events(&conn, &id, after.unwrap_or(0)).map_err(err)?,
        reports: runs::test_reports(&conn, &id).map_err(err)?,
    })
}

#[tauri::command(async)]
fn run_stop(state: State, id: String) -> CmdResult<()> {
    state.engine.stop_run(&id).map_err(err)
}

/// 运行中或刚结束的 Run 追加一条指令：引导 / 打断重开 / 排队。
#[tauri::command(async)]
fn run_followup(
    state: State,
    id: String,
    text: String,
    mode: tidewatch_core::engine::FollowupMode,
) -> CmdResult<tidewatch_core::engine::FollowupResult> {
    state.engine.send_followup(&id, &text, mode).map_err(err)
}

#[tauri::command]
fn run_can_steer(state: State, id: String) -> bool {
    state.engine.can_steer(&id)
}

/// 并发舞台的"暂停流"：排队的运行不再开始，已在跑的照常跑完。
#[tauri::command(async)]
fn scheduler_pause(state: State) -> CmdResult<SchedulerStatus> {
    state.engine.pause_scheduler().map_err(err)
}

#[tauri::command(async)]
fn scheduler_resume(state: State) -> CmdResult<SchedulerStatus> {
    state.engine.resume_scheduler().map_err(err)
}

#[tauri::command(async)]
fn scheduler_status(state: State) -> CmdResult<SchedulerStatus> {
    state.engine.scheduler_status().map_err(err)
}

#[tauri::command(async)]
fn skills_installed() -> CmdResult<Vec<skills::InstalledSkill>> {
    skills::list_installed().map_err(err)
}

#[tauri::command]
async fn skills_market(query: String) -> CmdResult<Vec<skills::MarketSkill>> {
    tauri::async_runtime::spawn_blocking(move || skills::market_search(&query).map_err(err))
        .await
        .map_err(err)?
}

#[tauri::command]
async fn skills_preview(source: String, skill_id: String) -> CmdResult<skills::SkillPreview> {
    tauri::async_runtime::spawn_blocking(move || skills::preview(&source, &skill_id).map_err(err))
        .await
        .map_err(err)?
}

#[tauri::command]
async fn skills_install(
    source: String,
    skill_id: String,
    commit: Option<String>,
    targets: Vec<SkillTarget>,
) -> CmdResult<Vec<String>> {
    tauri::async_runtime::spawn_blocking(move || {
        skills::install(&source, &skill_id, commit.as_deref(), &targets).map_err(err)
    })
    .await
    .map_err(err)?
}

#[tauri::command(async)]
fn skills_remove(target: SkillTarget, name: String) -> CmdResult<()> {
    skills::remove(target, &name).map_err(err)
}

#[tauri::command(async)]
fn skills_create(
    targets: Vec<SkillTarget>,
    name: String,
    description: String,
    body: String,
) -> CmdResult<()> {
    skills::create(&targets, &name, &description, &body).map_err(err)
}

/// 读取检查命令的输出日志；只允许读数据目录下 `logs/` 里的文件。
#[tauri::command(async)]
fn read_log(state: State, path: String) -> CmdResult<String> {
    let logs = tidewatch_core::util::canonical(&state.data_dir.join("logs")).map_err(err)?;
    let p = tidewatch_core::util::canonical(std::path::Path::new(&path)).map_err(err)?;
    if !p.starts_with(&logs) {
        return Err("只能查看观澜自己的运行日志。".into());
    }
    let bytes = std::fs::read(&p).map_err(err)?;
    let start = bytes.len().saturating_sub(200_000);
    Ok(String::from_utf8_lossy(&bytes[start..]).to_string())
}

#[tauri::command(async)]
fn stats_get(state: State) -> CmdResult<stats::Stats> {
    stats::compute(&db::read(state.engine.db())).map_err(err)
}

static NOTIFY_EN: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

/// 界面语言：系统通知跟着界面走。
#[tauri::command]
fn ui_lang_set(lang: String) {
    NOTIFY_EN.store(lang == "en", std::sync::atomic::Ordering::Relaxed);
}

fn notify(app: &tauri::AppHandle, db: &db::Db, ev: &EngineEvent) {
    use tauri_plugin_notification::NotificationExt;
    let en = NOTIFY_EN.load(std::sync::atomic::Ordering::Relaxed);
    let t = |zh: &'static str, e: &'static str| if en { e } else { zh };
    let (title, body): (&str, String) = match ev {
        EngineEvent::RunFinished {
            ticket_key,
            task_title,
            status,
            failed_checks,
            ..
        } => match status.as_str() {
            "succeeded" if failed_checks.is_empty() => (
                t("等你验收", "Ready for acceptance"),
                if en {
                    format!("{ticket_key} {task_title} finished")
                } else {
                    format!("{ticket_key} {task_title} 已完成")
                },
            ),
            "succeeded" => (
                t(
                    "等你验收（检查未通过）",
                    "Ready for acceptance (checks failed)",
                ),
                if en {
                    format!(
                        "{ticket_key} {task_title}: {} failed",
                        failed_checks.join(", ")
                    )
                } else {
                    format!(
                        "{ticket_key} {task_title}：{} 没通过",
                        failed_checks.join("、")
                    )
                },
            ),
            "failed" => (
                t("运行失败", "Run failed"),
                format!("{ticket_key} {task_title}"),
            ),
            _ => return,
        },
        EngineEvent::ReviewFinished {
            ticket_key,
            ticket_title,
            issues,
            blockers,
            error,
            ..
        } => match error {
            Some(_) => (
                t("预审没有完成", "Pre-check did not finish"),
                format!("{ticket_key} {ticket_title}"),
            ),
            None if *issues == 0 => (
                t("预审完成", "Pre-check done"),
                if en {
                    format!("{ticket_key} {ticket_title}: no issues found")
                } else {
                    format!("{ticket_key} {ticket_title}：没有发现问题")
                },
            ),
            None => (
                t("预审完成，等你处理", "Pre-check done, needs you"),
                if en {
                    format!("{ticket_key} {ticket_title}: {issues} issue(s), {blockers} blocking")
                } else {
                    format!("{ticket_key} {ticket_title}：{issues} 个问题，其中 {blockers} 个阻塞")
                },
            ),
        },
        EngineEvent::CodeReviewFinished {
            ticket_key,
            task_title,
            findings,
            blockers,
            error,
            ..
        } => match error {
            Some(_) => (
                t("交叉审查没有完成", "Cross-review did not finish"),
                format!("{ticket_key} {task_title}"),
            ),
            None if *findings == 0 => (
                t("交叉审查没有发现问题", "Cross-review found no issues"),
                format!("{ticket_key} {task_title}"),
            ),
            None => (
                t("交叉审查完成", "Cross-review done"),
                if en {
                    format!("{ticket_key} {task_title}: {findings} issue(s), {blockers} blocking")
                } else {
                    format!("{ticket_key} {task_title}：{findings} 个问题，其中 {blockers} 个阻塞")
                },
            ),
        },
        EngineEvent::ProposalReady {
            ticket_key,
            ticket_title,
            kind,
            error,
            ..
        } => {
            let what = if kind == "impact" {
                t("变更影响分析", "change impact analysis")
            } else {
                t("拆分建议", "split proposal")
            };
            match error {
                Some(_) => (
                    t("没有生成出来", "Could not be generated"),
                    if en {
                        format!("The {what} for {ticket_key} {ticket_title}")
                    } else {
                        format!("{ticket_key} {ticket_title} 的{what}")
                    },
                ),
                None => (
                    t("等你确认", "Waiting for your confirmation"),
                    if en {
                        format!("The {what} for {ticket_key} {ticket_title} is ready")
                    } else {
                        format!("{ticket_key} {ticket_title} 的{what}出来了")
                    },
                ),
            }
        }
        EngineEvent::QuestionAsked {
            ticket_key, body, ..
        } => (
            t("Agent 有问题要问你", "The agent has a question"),
            format!("{ticket_key} {}", body.chars().take(80).collect::<String>()),
        ),
        EngineEvent::ApiDocReady {
            ticket_key,
            task_title,
            unblocked,
            ..
        } if *unblocked > 0 => (
            t("接口文档已产出", "API doc is ready"),
            if en {
                format!("{ticket_key} {task_title}: {unblocked} subtask(s) waiting on the doc can start")
            } else {
                format!("{ticket_key} {task_title}：{unblocked} 个等文档的子任务可以开始了")
            },
        ),
        EngineEvent::Guard {
            ticket_key,
            kind,
            message,
            ..
        } => (
            match kind.as_str() {
                "stuck" => t("Agent 可能卡住了", "The agent may be stuck"),
                "budget" => t("超出预算，已停止", "Over budget, stopped"),
                _ => t("危险命令", "Dangerous command"),
            },
            format!("{ticket_key} {message}"),
        ),
        _ => return,
    };
    if !settings::get(&lock(db))
        .map(|s| s.notifications)
        .unwrap_or(false)
    {
        return;
    }
    let _ = app
        .notification()
        .builder()
        .title(format!("{} · {title}", t("观澜", "Tidewatch")))
        .body(body)
        .show();
}

/// `tidewatch mock-agent ...`：桌面应用充当演示 Agent 子进程。是的话返回退出码。
pub fn maybe_run_mock_agent() -> Option<i32> {
    let args: Vec<String> = std::env::args().collect();
    if args.get(1).map(String::as_str) != Some("mock-agent") {
        return None;
    }
    let value = |flag: &str| {
        args.iter()
            .position(|a| a == flag)
            .and_then(|i| args.get(i + 1))
            .cloned()
    };
    let num = |env: &str, default: u64| {
        std::env::var(env)
            .ok()
            .and_then(|v| v.parse().ok())
            .unwrap_or(default)
    };
    Some(mock_process::run(mock_process::MockArgs {
        model: value("--model").unwrap_or_else(|| "mock-1".into()),
        permission: value("--permission").unwrap_or_else(|| "workspace_write".into()),
        resume: value("--resume"),
        steps: num("TIDEWATCH_MOCK_STEPS", 3) as u32,
        delay_ms: num("TIDEWATCH_MOCK_DELAY_MS", 400),
    }))
}

pub fn run() {
    let mut builder = tauri::Builder::default();
    // 窗口缩在托盘里时再从开始菜单打开，应该叫出原来那个，而不是再起一个。
    // 指定了数据目录的（测试、多开）各管各的，不受限制
    if std::env::var_os("TIDEWATCH_DATA_DIR").is_none() {
        builder = builder.plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            tray::show_main(app)
        }));
    }
    builder
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_opener::init())
        .setup(|app| {
            tidewatch_core::env_path::refresh_path();
            let data_dir = match std::env::var_os("TIDEWATCH_DATA_DIR") {
                Some(p) => PathBuf::from(p),
                None => app.path().app_data_dir()?,
            };
            std::fs::create_dir_all(data_dir.join("logs"))?;
            let db = db::shared(db::open(&data_dir.join("tidewatch.db"))?);
            // 每天备份一次数据库：启动时一次，之后每小时看一眼有没有跨天。失败不影响使用
            {
                let (db, dir) = (db.clone(), data_dir.clone());
                std::thread::spawn(move || loop {
                    if let Err(e) = backup::daily(&lock(&db), &dir) {
                        eprintln!("数据库自动备份失败：{e}");
                    }
                    std::thread::sleep(std::time::Duration::from_secs(3600));
                });
            }
            let handle = app.handle().clone();
            let events_db = db.clone();
            let engine = Engine::start(
                db,
                secrets::default_store(&data_dir),
                EngineConfig {
                    data_dir: data_dir.clone(),
                    mock_binary: std::env::current_exe().ok(),
                },
                Arc::new(move |ev| {
                    notify(&handle, &events_db, &ev);
                    let _ = handle.emit(ENGINE_EVENT, &ev);
                }),
            )?;
            let state = AppState {
                engine: Arc::new(engine),
                data_dir,
                api: Mutex::new(None),
            };
            apply_api(&state);
            app.manage(state);
            // 托盘起不来（比如没有任务栏的环境）时关闭按钮照常退出，不影响使用
            if let Err(e) = tray::setup(app) {
                eprintln!("系统托盘创建失败：{e}");
            }
            Ok(())
        })
        .on_window_event(|window, event| {
            if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                tray::on_close_requested(window, api);
            }
        })
        .invoke_handler(tauri::generate_handler![
            system_info,
            detect_agents,
            settings_get,
            settings_save,
            api_status,
            member_list,
            member_create,
            member_update,
            member_reset_token,
            member_delete,
            workflow_list,
            workflow_save,
            workflow_delete,
            ticket_stage_pass,
            ticket_stage_reject,
            ticket_stage_run,
            ticket_workflow_set,
            workflow_presets,
            sync_source_list,
            sync_source_save,
            sync_source_delete,
            sync_run,
            sync_feishu_import,
            sync_apply,
            sync_dismiss,
            ticket_assign,
            question_list,
            question_answer,
            question_dismiss,
            project_list,
            project_save,
            project_delete,
            project_agent_docs,
            provider_list,
            provider_save,
            provider_delete,
            provider_compat,
            ticket_list,
            ticket_get,
            ticket_create,
            ticket_update,
            ticket_set_agent,
            ticket_bind_projects,
            ticket_save_prd,
            ticket_transition,
            review_start,
            ticket_run_config,
            review_skip,
            issue_preview,
            issue_resolve,
            questions_export,
            criteria_set,
            ticket_finalize,
            proposal_regenerate,
            proposal_discard,
            split_apply,
            impact_apply,
            development_start,
            development_plan,
            change_request,
            prompt_templates,
            prompt_preview,
            prompt_save,
            ticket_draft,
            ticket_analyze,
            ticket_analyze_cancel,
            read_text_file,
            attachment_add,
            attachment_list,
            attachment_data,
            attachment_describe,
            import_document,
            task_create,
            task_update,
            task_plan,
            task_start,
            task_accept,
            task_reject,
            code_review_start,
            update_check,
            update_install,
            open_url,
            backup_list,
            backup_now,
            export_tickets,
            task_push,
            task_pr_draft,
            task_pr_create,
            task_merge,
            task_cancel,
            task_compare,
            task_adopt,
            task_diff,
            run_list,
            run_get,
            run_stop,
            run_followup,
            run_can_steer,
            scheduler_pause,
            scheduler_resume,
            scheduler_status,
            skills_installed,
            skills_market,
            skills_preview,
            skills_install,
            skills_remove,
            skills_create,
            read_log,
            stats_get,
            ui_lang_set,
            tray::tray_labels
        ])
        .run(tauri::generate_context!())
        .expect("启动观澜失败");
}
