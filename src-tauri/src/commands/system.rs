//! 系统：版本信息、Agent 检测、更新、备份、统计、读文件。
use super::*;
use crate::notify::NOTIFY_EN;
use crate::updater;
use serde::Serialize;
use tidewatch_core::agent::{adapter, AgentKind, Detection};
use tidewatch_core::backup;
use tidewatch_core::db::{self, lock};
use tidewatch_core::git;
use tidewatch_core::store::{settings, stats};
use tidewatch_core::update;

#[derive(Serialize)]
pub struct SystemInfo {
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
pub fn system_info(state: State) -> CmdResult<SystemInfo> {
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
pub async fn detect_agents() -> CmdResult<Vec<Detection>> {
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

/// 读取用户在文件对话框里选中的 Markdown / 文本文件。
#[tauri::command(async)]
pub fn read_text_file(path: String) -> CmdResult<String> {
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

#[derive(Serialize)]
pub struct UpdateStatus {
    #[serde(flatten)]
    info: update::UpdateInfo,
    /// 这个版本不能在应用内安装的原因；能装时为空。
    install_blocked: Option<String>,
}

/// 联网看有没有新版本。应用启动时或用户手动点「检查更新」时调用。
#[tauri::command]
pub async fn update_check(app: tauri::AppHandle) -> CmdResult<UpdateStatus> {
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
pub async fn update_install(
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
pub fn open_url(app: tauri::AppHandle, url: String) -> CmdResult<()> {
    use tauri_plugin_opener::OpenerExt;
    if !url.starts_with("https://") {
        return Err("只能打开 https 地址。".into());
    }
    app.opener().open_url(url, None::<&str>).map_err(err)
}

#[tauri::command(async)]
pub fn backup_list(state: State) -> Vec<backup::BackupFile> {
    backup::list(&state.data_dir)
}

/// 立刻备份一份数据库。
#[tauri::command]
pub async fn backup_now(state: State<'_>) -> CmdResult<Vec<backup::BackupFile>> {
    let dir = state.data_dir.clone();
    blocking(state, move |e| {
        backup::now(&lock(e.db()), &dir)?;
        Ok(backup::list(&dir))
    })
    .await
}

/// 把全部工单导出成 Markdown 归档（带附件和一份数据库快照），放到用户选的目录下。
#[tauri::command]
pub async fn export_tickets(state: State<'_>, dest: String) -> CmdResult<backup::Exported> {
    let data_dir = state.data_dir.clone();
    blocking(state, move |e| {
        let conn = lock(e.db());
        let ws = settings::get(&conn)?.workspace(&data_dir);
        backup::export(&conn, &ws, std::path::Path::new(&dest))
    })
    .await
}

/// 读取检查命令的输出日志；只允许读数据目录下 `logs/` 里的文件。
#[tauri::command(async)]
pub fn read_log(state: State, path: String) -> CmdResult<String> {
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
pub fn stats_get(state: State) -> CmdResult<stats::Stats> {
    stats::compute(&db::read(state.engine.db())).map_err(err)
}

/// 界面语言：系统通知跟着界面走。
#[tauri::command]
pub fn ui_lang_set(lang: String) {
    NOTIFY_EN.store(lang == "en", std::sync::atomic::Ordering::Relaxed);
}
