//! 自定义工作流与阶段。
use super::*;
use tidewatch_core::db::{self, lock};
use tidewatch_core::store::tickets;
use tidewatch_core::store::workflows;

#[tauri::command(async)]
pub fn workflow_list(state: State) -> CmdResult<Vec<workflows::Workflow>> {
    workflows::list(&db::read(state.engine.db())).map_err(err)
}

/// `id` 为空是新建。
#[tauri::command(async)]
pub fn workflow_save(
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
pub fn workflow_delete(state: State, id: String) -> CmdResult<()> {
    workflows::delete(&lock(state.engine.db()), &id).map_err(err)
}

#[tauri::command(async)]
pub fn ticket_stage_pass(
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
pub fn ticket_stage_reject(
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
pub fn ticket_stage_run(
    state: State,
    ticket_id: String,
    stage_id: String,
) -> CmdResult<workflows::StageState> {
    state.engine.run_stage(&ticket_id, &stage_id).map_err(err)
}

/// `workflow_id` 为空重新按规则匹配。
#[tauri::command(async)]
pub fn ticket_workflow_set(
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
pub fn workflow_presets() -> Vec<workflows::WorkflowInput> {
    workflows::presets()
}
