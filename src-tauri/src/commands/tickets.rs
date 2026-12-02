//! 工单、附件、Agent 提问与智能草稿。
use super::*;
use serde::Serialize;
use tidewatch_core::db::{self, lock};
use tidewatch_core::store::members::{self};
use tidewatch_core::store::questions::{self, Question};
use tidewatch_core::store::workflows;
use tidewatch_core::store::{attachments, code_reviews, projects, reviews, runs, tasks, tickets};
use tidewatch_core::sync;

#[tauri::command(async)]
pub fn ticket_assign(
    state: State,
    id: String,
    member_id: Option<String>,
) -> CmdResult<tickets::Ticket> {
    let t =
        tickets::set_assignee(&lock(state.engine.db()), &id, member_id.as_deref()).map_err(err)?;
    state.engine.ticket_changed(&t.id);
    Ok(t)
}

#[tauri::command(async)]
pub fn question_list(state: State, ticket_id: Option<String>) -> CmdResult<Vec<Question>> {
    let conn = db::read(state.engine.db());
    match ticket_id {
        Some(id) => questions::list_for_ticket(&conn, &id),
        None => questions::list_open(&conn),
    }
    .map_err(err)
}

#[tauri::command(async)]
pub fn question_answer(state: State, id: String, answer: String) -> CmdResult<Question> {
    state
        .engine
        .answer_question(&id, &answer, None)
        .map_err(err)
}

#[tauri::command(async)]
pub fn question_dismiss(state: State, id: String) -> CmdResult<Question> {
    state.engine.dismiss_question(&id).map_err(err)
}

#[derive(Serialize)]
pub struct TicketSummary {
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
pub fn ticket_list(state: State, query: Option<String>) -> CmdResult<Vec<TicketSummary>> {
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
pub struct TicketDetail {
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
pub fn ticket_get(state: State, id: String) -> CmdResult<TicketDetail> {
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
pub fn ticket_create(state: State, input: tickets::TicketInput) -> CmdResult<tickets::Ticket> {
    let mut conn = lock(state.engine.db());
    let t = tickets::create(&mut conn, input).map_err(err)?;
    // 导入 / 粘贴时先放在收件箱里的图，挪到这张工单的目录
    let ws = workspace(&state, &conn);
    let _ = attachments::relocate(&conn, &ws, &t.id, &t.key);
    Ok(t)
}

/// 存一张图（粘贴 / 上传）。`ticket_id` 为空表示工单还没建，建单时认领。
#[tauri::command(async)]
pub fn attachment_add(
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
pub fn attachment_list(state: State, ticket_id: String) -> CmdResult<Vec<attachments::Attachment>> {
    attachments::list_for_ticket(&db::read(state.engine.db()), &ticket_id).map_err(err)
}

/// 图片内容（data URL），界面渲染用。
#[tauri::command(async)]
pub fn attachment_data(state: State, id: String) -> CmdResult<String> {
    let conn = db::read(state.engine.db());
    let a = attachments::get(&conn, &id).map_err(err)?;
    attachments::data_url(&workspace(&state, &conn), &a).map_err(err)
}

#[tauri::command(async)]
pub fn attachment_describe(
    state: State,
    id: String,
    description: String,
) -> CmdResult<attachments::Attachment> {
    attachments::set_description(&lock(state.engine.db()), &id, &description).map_err(err)
}

/// 导入用户在文件对话框里选中的 md / txt / docx / pdf：返回 Markdown，图片存成附件。
#[tauri::command(async)]
pub fn import_document(state: State, path: String) -> CmdResult<tidewatch_core::import::Imported> {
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
pub fn ticket_update(
    state: State,
    id: String,
    input: tickets::TicketInput,
) -> CmdResult<tickets::Ticket> {
    tickets::update(&mut lock(state.engine.db()), &id, input).map_err(err)
}

#[tauri::command(async)]
pub fn ticket_set_agent(
    state: State,
    id: String,
    agent: Option<String>,
    provider_id: Option<String>,
) -> CmdResult<tickets::Ticket> {
    tickets::set_agent_defaults(&lock(state.engine.db()), &id, agent, provider_id).map_err(err)
}

#[tauri::command(async)]
pub fn ticket_bind_projects(
    state: State,
    id: String,
    projects: Vec<tickets::TicketProject>,
) -> CmdResult<tickets::Ticket> {
    tickets::bind_projects(&mut lock(state.engine.db()), &id, &projects).map_err(err)
}

#[tauri::command(async)]
pub fn ticket_save_prd(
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
pub fn ticket_transition(state: State, id: String, to: String) -> CmdResult<tickets::Ticket> {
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

/// 智能创建：从粘贴 / 导入的 Markdown 预填标题、类型、建议的项目、优先级、标签和 Bug 三要素。
/// 只用本机规则，不联网。
#[tauri::command(async)]
pub fn ticket_draft(state: State, markdown: String) -> CmdResult<tickets::Draft> {
    let all = projects::list(&db::read(state.engine.db())).map_err(err)?;
    Ok(tickets::smart_draft(&markdown, &all))
}

/// 智能创建的 AI 分析：让默认 Agent 只读地看一遍正文，结果只用来预填表单。
#[tauri::command]
pub async fn ticket_analyze(
    state: State<'_>,
    markdown: String,
) -> CmdResult<tidewatch_core::engine::SmartAnalysis> {
    blocking(state, move |e| e.smart_analyze(&markdown)).await
}

#[tauri::command]
pub fn ticket_analyze_cancel(state: State) {
    state.engine.cancel_smart_analysis();
}
