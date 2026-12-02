//! 外部同步源。
use super::*;
use serde::Serialize;
use tidewatch_core::db::{self, lock};
use tidewatch_core::store::tickets;
use tidewatch_core::sync;

#[tauri::command(async)]
pub fn sync_source_list(state: State) -> CmdResult<Vec<sync::SyncSource>> {
    sync::list(&db::read(state.engine.db())).map_err(err)
}

/// `id` 为空是新建。`secret`：`None` 不动，空串清除。
#[tauri::command(async)]
pub fn sync_source_save(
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
pub fn sync_source_delete(state: State, id: String) -> CmdResult<()> {
    sync::delete(&lock(state.engine.db()), state.engine.secrets(), &id).map_err(err)
}

/// 联网，可能要几秒到几十秒：放到后台线程，不卡界面。
#[tauri::command(async)]
pub fn sync_run(state: State, id: String) -> CmdResult<sync::SyncReport> {
    let ws = workspace(&state, &db::read(state.engine.db()));
    sync::run(state.engine.db(), state.engine.secrets(), &ws, &id).map_err(err)
}

#[derive(Serialize)]
pub struct FeishuImported {
    ticket: tickets::Ticket,
    warnings: Vec<String>,
}

#[tauri::command(async)]
pub fn sync_feishu_import(
    state: State,
    source_id: String,
    url: String,
) -> CmdResult<FeishuImported> {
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
pub fn sync_apply(state: State, ticket_id: String) -> CmdResult<tickets::Ticket> {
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
pub fn sync_dismiss(state: State, ticket_id: String) -> CmdResult<()> {
    sync::dismiss_pending(&lock(state.engine.db()), &ticket_id).map_err(err)
}
