//! 暴露给界面的 Tauri 命令，按领域分文件。
pub mod maintenance;
pub mod projects;
pub mod review;
pub mod runs;
pub mod settings;
pub mod skills;
pub mod sync;
pub mod system;
pub mod tasks;
pub mod tickets;
pub mod workflows;

use crate::AppState;
use std::path::PathBuf;
use tidewatch_core::engine::Engine;

// 不带 async 的命令在主线程上跑，会卡住界面：除了只动内存的几个，命令都用 `#[tauri::command(async)]` 放到线程池。

pub type CmdResult<T> = Result<T, String>;

pub type State<'a> = tauri::State<'a, AppState>;

pub fn err(e: impl std::fmt::Display) -> String {
    e.to_string()
}

/// 会碰 git / 文件的命令放到阻塞线程池，不卡界面。
pub async fn blocking<T: Send + 'static>(
    state: State<'_>,
    f: impl FnOnce(&Engine) -> tidewatch_core::Result<T> + Send + 'static,
) -> CmdResult<T> {
    let engine = state.engine.clone();
    tauri::async_runtime::spawn_blocking(move || f(&engine).map_err(err))
        .await
        .map_err(err)?
}

pub fn workspace(state: &State, conn: &tidewatch_core::rusqlite::Connection) -> PathBuf {
    tidewatch_core::store::settings::get(conn)
        .unwrap_or_default()
        .workspace(&state.data_dir)
}
