//! Tauri 壳：把 tidewatch-core 暴露成命令，并把引擎事件转给界面。业务逻辑都在 core 里。
mod tray;
mod updater;

mod commands;
mod notify;
use serde::Serialize;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use tauri::{Emitter, Manager};
use tidewatch_core::agent::mock_process;
use tidewatch_core::api::ApiServer;
use tidewatch_core::backup;
use tidewatch_core::db::{self, lock};
use tidewatch_core::engine::{Engine, EngineConfig};
use tidewatch_core::secrets;
use tidewatch_core::store::settings;

use commands::err;
use notify::notify;

/// 推给界面的事件名。
pub const ENGINE_EVENT: &str = "tw://engine";

pub struct AppState {
    pub engine: Arc<Engine>,
    pub data_dir: PathBuf,
    /// 本地接口：开着时是 Ok，启动失败时留着原因给设置页显示。
    pub api: Mutex<Option<Result<(ApiServer, bool), String>>>,
}

#[derive(Serialize)]
pub struct ApiStatus {
    running: bool,
    port: Option<u16>,
    remote: bool,
    error: Option<String>,
    /// 这台机器在局域网里的地址（开了远程访问时给别人用）。
    lan_urls: Vec<String>,
}

/// 按设置开 / 关 / 重启本地接口。
pub(crate) fn apply_api(state: &AppState) {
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

pub(crate) fn api_status_of(state: &AppState) -> ApiStatus {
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
            commands::system::system_info,
            commands::system::detect_agents,
            commands::settings::settings_get,
            commands::settings::settings_save,
            commands::settings::api_status,
            commands::settings::member_list,
            commands::settings::member_create,
            commands::settings::member_update,
            commands::settings::member_reset_token,
            commands::settings::member_delete,
            commands::workflows::workflow_list,
            commands::workflows::workflow_save,
            commands::workflows::workflow_delete,
            commands::workflows::ticket_stage_pass,
            commands::workflows::ticket_stage_reject,
            commands::workflows::ticket_stage_run,
            commands::workflows::ticket_workflow_set,
            commands::workflows::workflow_presets,
            commands::sync::sync_source_list,
            commands::sync::sync_source_save,
            commands::sync::sync_source_delete,
            commands::sync::sync_run,
            commands::sync::sync_feishu_import,
            commands::sync::sync_apply,
            commands::sync::sync_dismiss,
            commands::tickets::ticket_assign,
            commands::tickets::question_list,
            commands::tickets::question_answer,
            commands::tickets::question_dismiss,
            commands::projects::project_list,
            commands::projects::project_save,
            commands::projects::project_delete,
            commands::projects::project_agent_docs,
            commands::projects::provider_list,
            commands::projects::provider_save,
            commands::projects::provider_delete,
            commands::projects::provider_compat,
            commands::tickets::ticket_list,
            commands::tickets::ticket_get,
            commands::tickets::ticket_create,
            commands::tickets::ticket_update,
            commands::tickets::ticket_set_agent,
            commands::tickets::ticket_bind_projects,
            commands::tickets::ticket_save_prd,
            commands::tickets::ticket_transition,
            commands::review::review_start,
            commands::review::ticket_run_config,
            commands::review::review_skip,
            commands::review::issue_preview,
            commands::review::issue_resolve,
            commands::review::questions_export,
            commands::review::criteria_set,
            commands::review::ticket_finalize,
            commands::review::proposal_regenerate,
            commands::review::proposal_discard,
            commands::review::split_apply,
            commands::review::impact_apply,
            commands::review::development_start,
            commands::review::development_plan,
            commands::review::change_request,
            commands::settings::prompt_templates,
            commands::settings::prompt_preview,
            commands::settings::prompt_save,
            commands::tickets::ticket_draft,
            commands::tickets::ticket_analyze,
            commands::tickets::ticket_analyze_cancel,
            commands::system::read_text_file,
            commands::tickets::attachment_add,
            commands::tickets::attachment_list,
            commands::tickets::attachment_data,
            commands::tickets::attachment_describe,
            commands::tickets::import_document,
            commands::tasks::task_create,
            commands::tasks::task_update,
            commands::tasks::task_plan,
            commands::tasks::task_start,
            commands::tasks::task_accept,
            commands::tasks::task_reject,
            commands::tasks::code_review_start,
            commands::system::update_check,
            commands::system::update_install,
            commands::system::open_url,
            commands::system::backup_list,
            commands::system::backup_now,
            commands::system::export_tickets,
            commands::tasks::task_push,
            commands::tasks::task_pr_draft,
            commands::tasks::task_pr_create,
            commands::tasks::task_merge,
            commands::tasks::task_cancel,
            commands::tasks::task_compare,
            commands::tasks::task_adopt,
            commands::tasks::task_diff,
            commands::runs::run_list,
            commands::runs::run_get,
            commands::runs::run_stop,
            commands::runs::run_followup,
            commands::runs::run_can_steer,
            commands::runs::scheduler_pause,
            commands::runs::scheduler_resume,
            commands::runs::scheduler_status,
            commands::maintenance::maintenance_cleanup,
            commands::skills::skills_installed,
            commands::skills::skills_market,
            commands::skills::skills_preview,
            commands::skills::skills_install,
            commands::skills::skills_remove,
            commands::skills::skills_create,
            commands::system::read_log,
            commands::system::stats_get,
            commands::system::ui_lang_set,
            tray::tray_labels,
        ])
        .run(tauri::generate_context!())
        .expect("启动观澜失败");
}
