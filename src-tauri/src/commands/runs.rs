//! 运行与调度流。
use super::*;
use serde::Serialize;
use tidewatch_core::db::{self};
use tidewatch_core::engine::SchedulerStatus;
use tidewatch_core::store::{runs, tasks, tickets};

#[derive(Serialize)]
pub struct RunRow {
    #[serde(flatten)]
    run: runs::Run,
    ticket_key: Option<String>,
    ticket_title: Option<String>,
    task_title: Option<String>,
}

pub fn run_row(conn: &db::Connection, run: runs::Run) -> RunRow {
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
pub fn run_list(state: State, limit: Option<u32>) -> CmdResult<Vec<RunRow>> {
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
pub struct RunDetail {
    run: RunRow,
    events: Vec<runs::RunEventRow>,
    reports: Vec<runs::TestReport>,
}

/// `after`：只取序号大于它的事件（增量刷新）。
#[tauri::command(async)]
pub fn run_get(state: State, id: String, after: Option<i64>) -> CmdResult<RunDetail> {
    let conn = db::read(state.engine.db());
    Ok(RunDetail {
        run: run_row(&conn, runs::get(&conn, &id).map_err(err)?),
        events: runs::events(&conn, &id, after.unwrap_or(0)).map_err(err)?,
        reports: runs::test_reports(&conn, &id).map_err(err)?,
    })
}

#[tauri::command(async)]
pub fn run_stop(state: State, id: String) -> CmdResult<()> {
    state.engine.stop_run(&id).map_err(err)
}

/// 运行中或刚结束的 Run 追加一条指令：引导 / 打断重开 / 排队。
#[tauri::command(async)]
pub fn run_followup(
    state: State,
    id: String,
    text: String,
    mode: tidewatch_core::engine::FollowupMode,
) -> CmdResult<tidewatch_core::engine::FollowupResult> {
    state.engine.send_followup(&id, &text, mode).map_err(err)
}

#[tauri::command]
pub fn run_can_steer(state: State, id: String) -> bool {
    state.engine.can_steer(&id)
}

/// 并发舞台的"暂停流"：排队的运行不再开始，已在跑的照常跑完。
#[tauri::command(async)]
pub fn scheduler_pause(state: State) -> CmdResult<SchedulerStatus> {
    state.engine.pause_scheduler().map_err(err)
}

#[tauri::command(async)]
pub fn scheduler_resume(state: State) -> CmdResult<SchedulerStatus> {
    state.engine.resume_scheduler().map_err(err)
}

#[tauri::command(async)]
pub fn scheduler_status(state: State) -> CmdResult<SchedulerStatus> {
    state.engine.scheduler_status().map_err(err)
}
