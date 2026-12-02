//! 存储清理：旧的原始运行日志、已合并 / 孤儿 worktree。
use super::*;
use tidewatch_core::engine::{CleanupOptions, CleanupReport};

/// 一键清理；`options` 为空时日志和 worktree 都清，保留天数用设置里的。
#[tauri::command(async)]
pub async fn maintenance_cleanup(
    state: State<'_>,
    options: Option<CleanupOptions>,
) -> CmdResult<CleanupReport> {
    let opts = options.unwrap_or_default();
    blocking(state, move |e| e.cleanup(&opts)).await
}
