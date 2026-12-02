//! 预审、定稿、拆分与变更。
use super::*;
use tidewatch_core::db::lock;
use tidewatch_core::engine::{
    DevelopmentTaskPlan, Finalized, RunOverrides, TicketRunConfig, TicketRunOptions,
};
use tidewatch_core::store::{reviews, runs, tasks, tickets};

/// 提交 AI 预审。
#[tauri::command(async)]
pub fn review_start(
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
pub fn ticket_run_config(state: State, id: String, purpose: String) -> CmdResult<TicketRunConfig> {
    state.engine.ticket_run_config(&id, &purpose).map_err(err)
}

/// 不跑 AI，直接进入人工审核（没有可用的 Agent，或者这份需求不需要预审）。
#[tauri::command(async)]
pub fn review_skip(state: State, id: String) -> CmdResult<tickets::Ticket> {
    let mut conn = lock(state.engine.db());
    let t = tickets::get(&conn, &id).map_err(err)?;
    if t.status == "draft" {
        tickets::transition(&mut conn, &t.id, "ai_review").map_err(err)?;
    }
    tickets::transition(&mut conn, &t.id, "human_review").map_err(err)
}

/// 采纳 / 忽略这个问题后正文会变成什么样（确认前预览，可以再改）。
#[tauri::command(async)]
pub fn issue_preview(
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
pub fn issue_resolve(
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
pub fn questions_export(state: State, id: String) -> CmdResult<String> {
    reviews::export_questions(&lock(state.engine.db()), &id).map_err(err)
}

#[tauri::command(async)]
pub fn criteria_set(state: State, id: String, criteria: Vec<String>) -> CmdResult<tickets::Ticket> {
    tickets::set_criteria(&lock(state.engine.db()), &id, criteria).map_err(err)
}

/// 定稿；`split` 为真时让 AI 给出拆分建议（变更后再次定稿且已有子任务时，改为影响分析）。
#[tauri::command(async)]
pub fn ticket_finalize(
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
pub fn proposal_regenerate(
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
pub fn proposal_discard(state: State, id: String) -> CmdResult<()> {
    state.engine.discard_proposal(&id).map_err(err)
}

#[tauri::command(async)]
pub fn split_apply(
    state: State,
    id: String,
    tasks: Vec<reviews::TaskDraft>,
) -> CmdResult<Vec<tasks::Task>> {
    state.engine.apply_split(&id, tasks).map_err(err)
}

#[tauri::command(async)]
pub fn impact_apply(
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
pub fn development_start(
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
pub fn development_plan(state: State, id: String) -> CmdResult<Vec<DevelopmentTaskPlan>> {
    state.engine.development_plan(&id).map_err(err)
}

/// 发起变更：定稿后的工单回到人工审核。
#[tauri::command]
pub async fn change_request(
    state: State<'_>,
    id: String,
    reason: String,
    stop_running: bool,
) -> CmdResult<tickets::Ticket> {
    blocking(state, move |e| e.request_change(&id, &reason, stop_running)).await
}
