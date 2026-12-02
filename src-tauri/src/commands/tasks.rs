//! 子任务：开始、验收、打回、推送、合并、对比。
use super::*;
use tidewatch_core::db::lock;
use tidewatch_core::engine::{
    CodeReviewOptions, PrInput, RejectInput, RunPlan, StartOptions, TaskDiff,
};
use tidewatch_core::store::{runs, tasks};

#[tauri::command(async)]
pub fn task_create(state: State, input: tasks::TaskInput) -> CmdResult<tasks::Task> {
    tasks::create(&mut lock(state.engine.db()), input).map_err(err)
}

#[tauri::command(async)]
pub fn task_update(state: State, id: String, input: tasks::TaskInput) -> CmdResult<tasks::Task> {
    tasks::update(&lock(state.engine.db()), &id, input).map_err(err)
}

#[tauri::command(async)]
pub fn task_plan(state: State, id: String, options: StartOptions) -> CmdResult<RunPlan> {
    state.engine.plan(&id, &options).map_err(err)
}

#[tauri::command(async)]
pub fn task_start(state: State, id: String, options: StartOptions) -> CmdResult<runs::Run> {
    state.engine.start_task(&id, options).map_err(err)
}

#[tauri::command(async)]
pub fn task_accept(state: State, id: String) -> CmdResult<tasks::Task> {
    state.engine.accept_task(&id).map_err(err)
}

/// 打回，可以带 Diff 上的行内评论；`input.rerun` 时立刻入队返工。
#[tauri::command(async)]
pub fn task_reject(state: State, id: String, input: RejectInput) -> CmdResult<tasks::Task> {
    state.engine.reject_task_with(&id, input).map_err(err)
}

/// AI 交叉审查：开一个新会话只读审查这个子任务的 Diff。
#[tauri::command(async)]
pub fn code_review_start(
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

/// 把子任务的分支推到远程。只有用户点了才会调用。
#[tauri::command]
pub async fn task_push(state: State<'_>, id: String) -> CmdResult<tasks::Task> {
    blocking(state, move |e| e.push_task(&id)).await
}

/// 开 PR 对话框里预填的标题和正文。
#[tauri::command(async)]
pub fn task_pr_draft(state: State, id: String) -> CmdResult<PrInput> {
    state.engine.pr_draft(&id).map_err(err)
}

/// 推送分支并用 `gh pr create` 开 PR。
#[tauri::command]
pub async fn task_pr_create(
    state: State<'_>,
    id: String,
    input: PrInput,
) -> CmdResult<tasks::Task> {
    blocking(state, move |e| e.create_pr(&id, input)).await
}

#[tauri::command]
pub async fn task_merge(state: State<'_>, id: String) -> CmdResult<tasks::Task> {
    blocking(state, move |e| e.merge_task(&id)).await
}

#[tauri::command]
pub async fn task_cancel(state: State<'_>, id: String) -> CmdResult<tasks::Task> {
    blocking(state, move |e| e.cancel_task(&id)).await
}

/// 多 Agent 同题对比：给这个子任务另建几个候选，一起入队。
#[tauri::command]
pub async fn task_compare(
    state: State<'_>,
    id: String,
    options: Vec<tasks::CompareOption>,
) -> CmdResult<Vec<tasks::Task>> {
    blocking(state, move |e| e.compare_task(&id, options)).await
}

/// 采用这个候选的结果，同组其余的取消。
#[tauri::command]
pub async fn task_adopt(state: State<'_>, id: String) -> CmdResult<tasks::Task> {
    blocking(state, move |e| e.adopt_candidate(&id)).await
}

#[tauri::command]
pub async fn task_diff(state: State<'_>, id: String) -> CmdResult<TaskDiff> {
    blocking(state, move |e| e.task_diff(&id)).await
}
