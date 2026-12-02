//! 执行引擎：排队与并发、每个子任务一个 worktree、运行 Agent 并把事件落库、
//! 收尾（提交、检查点、Diff、项目检查命令）、停止 / 续接、验收与合并。
//!
//! 约定：持有数据库锁时不做 git / 进程这类耗时的外部操作；先把意图写库（Run 入队 +
//! `pending_effect`），再由调度线程取出执行，结果写回。
use crate::agent::{adapter, AgentEvent, AgentKind, PermissionMode, RunSpec};
use crate::db::{lock, Db};
use crate::git::{self, FileStat};
use crate::runner::{run_agent, RunOptions, RunnerEvent};
use crate::secrets::SecretStore;
use crate::store::projects::{self, Project};
use crate::store::providers;
use crate::store::runs::{self, Run, RunEventRow};
use crate::store::settings::{self, Settings};
use crate::store::tasks::{self, Task};
use crate::store::tickets::{self, Ticket};
use crate::store::workflows;
use crate::store::{add_timeline, not_found};
use crate::{workflow, Error, Result};
use serde::{Deserialize, Serialize};
use serde_json::json;
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

/// 引擎推给界面的消息。
#[derive(Debug, Clone, Serialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum EngineEvent {
    /// 运行日志新增一条。
    RunEvent { event: RunEventRow },
    /// 有数据变了，界面该刷新。
    Changed {
        ticket_id: Option<String>,
        task_id: Option<String>,
        run_id: Option<String>,
    },
    /// 一轮运行结束（用于系统通知）。
    RunFinished {
        run_id: String,
        task_id: String,
        ticket_key: String,
        task_title: String,
        status: String,
        failed_checks: Vec<String>,
    },
    /// AI 预审结束（用于系统通知）。
    ReviewFinished {
        ticket_id: String,
        ticket_key: String,
        ticket_title: String,
        issues: usize,
        blockers: usize,
        error: Option<String>,
    },
    /// AI 交叉审查结束（用于系统通知）。
    CodeReviewFinished {
        ticket_id: String,
        task_id: String,
        ticket_key: String,
        task_title: String,
        findings: usize,
        blockers: usize,
        error: Option<String>,
    },
    /// 拆分建议 / 变更影响分析出来了，等人确认。
    ProposalReady {
        ticket_id: String,
        ticket_key: String,
        ticket_title: String,
        /// split | impact
        kind: String,
        error: Option<String>,
    },
    /// 护栏提醒：Agent 长时间没输出、超出预算、执行了危险命令。
    Guard {
        run_id: String,
        ticket_key: String,
        /// stuck | budget | danger
        kind: String,
        message: String,
        /// 这一轮是否因此被停掉。
        stopped: bool,
    },
    /// Agent 提了一个要人回答的问题。
    QuestionAsked {
        question_id: String,
        ticket_id: String,
        ticket_key: String,
        body: String,
    },
    /// 调度流暂停 / 恢复了。
    Scheduler {
        paused: bool,
        paused_at: Option<String>,
    },
    /// 后端子任务产出了接口文档，等它的子任务解锁。
    ApiDocReady {
        ticket_key: String,
        task_title: String,
        path: String,
        unblocked: usize,
    },
}

/// 调度流的状态（并发舞台的"暂停流"）。
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct SchedulerStatus {
    pub paused: bool,
    /// 暂停的时间；没暂停时为空。
    pub paused_at: Option<String>,
    /// 正在跑的运行数（不含委派出去的）。
    pub running: u32,
    /// 排队中的运行数。
    pub queued: u32,
    pub max_concurrency: u32,
}

pub type Listener = Arc<dyn Fn(EngineEvent) + Send + Sync>;

pub struct EngineConfig {
    /// 应用数据目录：运行日志在 `logs/`，默认工作区在 `workspace/`。
    pub data_dir: PathBuf,
    /// 演示 Agent 的可执行文件（桌面应用传自身路径）。
    pub mock_binary: Option<PathBuf>,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default)]
pub struct StartOptions {
    pub runtime: RunOverrides,
    /// 追加给 Agent 的说明（返工意见等）。
    pub instruction: Option<String>,
    /// 不续接上一轮会话，从头开始。
    pub fresh_session: bool,
    /// 用户在"预览 Prompt"里改过的全文。
    pub prompt_override: Option<String>,
    /// 幂等键：同一个键重复提交只入队一次。
    pub command_id: Option<String>,
    /// 强制提前启动：不等依赖的子任务完成（"等依赖"的子任务也能开始）。会记一条工单时间线。
    pub ignore_deps: bool,
    /// 引擎自己发起的"检查失败自动修复"：第几次。界面传不进来。
    #[serde(skip)]
    pub auto_fix: Option<u32>,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default)]
pub struct RunOverrides {
    pub model: Option<String>,
    pub reasoning_effort: Option<String>,
}

impl RunOverrides {
    fn effort(&self, agent: AgentKind) -> Result<Option<String>> {
        let value = crate::store::clean(self.reasoning_effort.clone());
        let allowed: &[&str] = match agent {
            AgentKind::ClaudeCode => &["low", "medium", "high"],
            AgentKind::Codex => &["minimal", "low", "medium", "high", "xhigh"],
            _ => &[],
        };
        if value.as_deref().is_some_and(|s| !allowed.contains(&s)) {
            return Err(Error::invalid(format!(
                "{} 不支持思考程度 {}。",
                agent.as_str(),
                value.as_deref().unwrap_or_default()
            )));
        }
        Ok(value)
    }

    /// 这次选的思考程度；没选就用子任务保存的那个（换了不支持它的 Agent 时不用）。
    fn effort_or(&self, agent: AgentKind, saved: &Option<String>) -> Result<Option<String>> {
        match self.effort(agent)? {
            Some(v) => Ok(Some(v)),
            None => Ok(RunOverrides {
                reasoning_effort: saved.clone(),
                ..Default::default()
            }
            .effort(agent)
            .ok()
            .flatten()),
        }
    }
}

#[derive(Debug, Clone, Serialize)]
pub struct TaskDiff {
    pub base: String,
    pub files: Vec<FileStat>,
    pub patch: String,
    /// 补丁太大被截断。
    pub truncated: bool,
}

/// 开 PR 时的标题和正文。
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(default)]
pub struct PrInput {
    pub title: String,
    pub body: String,
    pub draft: bool,
}

/// 一轮运行的执行方案：谁来跑、用什么模型、发什么 Prompt。
#[derive(Debug, Clone, Serialize)]
pub struct RunPlan {
    pub agent: String,
    pub provider_id: Option<String>,
    pub model: Option<String>,
    pub reasoning_effort: Option<String>,
    pub permission: String,
    /// 续接的会话：(来源 Run, 会话 id)。
    pub resume: Option<(String, String)>,
    pub prompt: String,
    /// 没法续接会话时（换了 Agent、要求新开会话、上一轮没留下会话），附在 Prompt 里的上一轮摘要。
    pub handoff: Option<Handoff>,
}

/// 新会话接手已有工作时的上下文交接。
#[derive(Debug, Clone, Serialize)]
pub struct Handoff {
    pub from_run_id: String,
    pub summary_md: String,
}

/// 打回时写在 Diff 某一行上的评论。
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(default)]
pub struct InlineComment {
    pub file_path: String,
    pub line: Option<i64>,
    pub body: String,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default)]
pub struct RejectInput {
    pub note: String,
    pub comments: Vec<InlineComment>,
    /// 打回后立刻入队返工。
    pub rerun: bool,
}

const MAX_PATCH_BYTES: usize = 2 * 1024 * 1024;
const CHECK_TIMEOUT: Duration = Duration::from_secs(30 * 60);
/// 运行日志攒够这么多条或过了这么久就在一个事务里写一批，不让每行输出都去抢写锁。
const EVENT_BATCH: usize = 32;
const EVENT_FLUSH_INTERVAL: Duration = Duration::from_millis(100);

/// 还没落库的运行日志。
#[derive(Default)]
struct PendingEvents {
    rows: Vec<RunEventRow>,
    /// 有日志还没落库的运行下一条的序号；落库后就去掉，下次从库里接着取。
    next_seq: HashMap<String, i64>,
    /// 引擎收尾时置位，日志线程写完最后一批就退出。
    closed: bool,
}

struct Inner {
    db: Db,
    secrets: Box<dyn SecretStore>,
    cfg: EngineConfig,
    listener: Listener,
    cancels: Mutex<HashMap<String, Arc<AtomicBool>>>,
    /// 运行中 Agent 的追加指令收件箱（只有支持流式输入的 Agent 才有）。
    steers: Mutex<HashMap<String, Arc<crate::runner::SteerInbox>>>,
    /// 排到这轮结束后、以续接会话方式开始下一轮的追加指令。
    /// run_id → (排队的追加指令, 是否为打断重开)
    followups: Mutex<HashMap<String, (Vec<String>, bool)>>,
    /// 合并会动项目主检出的索引和 HEAD，同一时间只做一个。
    merging: Mutex<()>,
    /// 本地接口开着时的地址和签发运行令牌用的密钥。
    api: Mutex<Option<ApiEndpoint>>,
    wake: (Mutex<bool>, Condvar),
    shutdown: AtomicBool,
    /// 为真时不派发新的运行、不开始新的 AI 分析（安装更新期间）。
    hold: AtomicBool,
    /// 用户暂停了调度流：排队的运行留在队列里，暂停时间（RFC 3339）。只在内存里，重启后恢复派发。
    paused: Mutex<Option<String>>,
    workers: Mutex<Vec<JoinHandle<()>>>,
    events: Mutex<PendingEvents>,
    events_cv: Condvar,
    /// 同一时间只有一处在落库，推给界面的日志才按顺序。
    flushing: Mutex<()>,
}

/// [`Engine::hold`] 的守卫：丢弃时恢复派发。
pub struct Hold(Arc<Inner>);

impl Drop for Hold {
    fn drop(&mut self) {
        self.0.hold.store(false, Ordering::SeqCst);
        self.0.wake();
    }
}

pub struct Engine {
    inner: Arc<Inner>,
    scheduler: Mutex<Option<JoinHandle<()>>>,
    event_writer: Mutex<Option<JoinHandle<()>>>,
    /// 数据目录的独占锁，引擎存在期间一直持有。
    _instance_lock: std::fs::File,
}

impl Engine {
    /// 启动引擎：先把上次没跑完的运行标为孤儿，再开调度线程。
    ///
    /// 一个数据目录同一时间只能有一个引擎：第二个实例会把第一个实例正在跑的运行当成孤儿收掉，
    /// 之后两个 Agent 就可能在同一个 worktree 里同时改文件。所以先拿独占锁，拿不到就不启动。
    pub fn start(
        db: Db,
        secrets: Box<dyn SecretStore>,
        cfg: EngineConfig,
        listener: Listener,
    ) -> Result<Engine> {
        let instance_lock = lock_data_dir(&cfg.data_dir)?;
        runs::recover_orphans(&mut lock(&db))?;
        workflows::recover_running(&lock(&db))?;
        ticket_flow::recover(&mut lock(&db))?;
        let inner = Arc::new(Inner {
            db,
            secrets,
            cfg,
            listener,
            cancels: Mutex::new(HashMap::new()),
            steers: Mutex::new(HashMap::new()),
            followups: Mutex::new(HashMap::new()),
            merging: Mutex::new(()),
            api: Mutex::new(None),
            wake: (Mutex::new(false), Condvar::new()),
            shutdown: AtomicBool::new(false),
            hold: AtomicBool::new(false),
            paused: Mutex::new(None),
            workers: Mutex::new(Vec::new()),
            events: Mutex::new(PendingEvents::default()),
            events_cv: Condvar::new(),
            flushing: Mutex::new(()),
        });
        let writer = inner.clone();
        let event_writer = std::thread::Builder::new()
            .name("tw-events".into())
            .spawn(move || writer.event_loop())?;
        let retention = inner.clone();
        std::thread::Builder::new()
            .name("tw-log-retention".into())
            .spawn(move || {
                let _ = retention.apply_log_retention();
            })?;
        let sched = inner.clone();
        let handle = std::thread::Builder::new()
            .name("tw-scheduler".into())
            .spawn(move || sched.schedule_loop())?;
        Ok(Engine {
            inner,
            scheduler: Mutex::new(Some(handle)),
            event_writer: Mutex::new(Some(event_writer)),
            _instance_lock: instance_lock,
        })
    }

    pub fn db(&self) -> &Db {
        &self.inner.db
    }

    pub fn secrets(&self) -> &dyn SecretStore {
        self.inner.secrets.as_ref()
    }

    /// 这轮运行会怎么跑（不入队），供"预览 Prompt"。
    pub fn plan(&self, task_id: &str, opts: &StartOptions) -> Result<RunPlan> {
        let conn = lock(&self.inner.db);
        let task = tasks::get(&conn, task_id)?;
        let ticket = tickets::get(&conn, &task.ticket_id)?;
        plan_run(&conn, &task, &ticket, opts)
    }

    /// 让子任务开始一轮运行（入队）。停止 / 失败 / 打回后再次调用即续接上一轮会话。
    pub fn start_task(&self, task_id: &str, opts: StartOptions) -> Result<Run> {
        self.inner.enqueue_task(task_id, opts)
    }

    /// 停止一轮运行：排队中的直接撤掉，运行中的结束整棵进程树后照常收尾。
    pub fn stop_run(&self, run_id: &str) -> Result<()> {
        let run = {
            let conn = lock(&self.inner.db);
            let run = runs::get(&conn, run_id)?;
            match run.status.as_str() {
                "queued" => {
                    runs::set_fields(
                        &conn,
                        run_id,
                        &[("status", &"stopped"), ("finished_at", &crate::util::now())],
                    )?;
                    if let Some(t) = &run.task_id {
                        tasks::set_status(&conn, t, "stopped")?;
                    }
                    set_effect(&conn, run_id, "done")?;
                    if run.task_id.is_none() {
                        drop(conn);
                        self.inner
                            .conclude_ticket_run(&run, Err("在开始前被停止。"), None);
                    }
                }
                "starting" | "running" | "finalizing" | "stopping" => {
                    if let Some(flag) = self.inner.cancels.lock().unwrap().get(run_id) {
                        flag.store(true, Ordering::SeqCst);
                    }
                    conn.execute(
                        "UPDATE run SET status = 'stopping' WHERE id = ?1 AND status IN ('starting', 'running')",
                        [run_id],
                    )?;
                }
                _ => return Err(Error::invalid("这轮运行已经结束。")),
            }
            run
        };
        self.inner.stop_delegated(run_id);
        self.inner.changed(run.ticket_id, run.task_id, Some(run.id));
        Ok(())
    }

    fn load(&self, task_id: &str) -> Result<(Task, Ticket, Project, Settings)> {
        let conn = lock(&self.inner.db);
        let task = tasks::get(&conn, task_id)?;
        let ticket = tickets::get(&conn, &task.ticket_id)?;
        let project = projects::get(&conn, &task.project_id)?;
        Ok((task, ticket, project, settings::get(&conn)?))
    }

    /// 暂停派发：安装更新前调用，免得下载期间又有运行开始、随后被退出的进程留成孤儿。
    /// 有运行或 AI 分析在进行时拒绝。排队中的运行留在队列里；守卫丢弃后恢复派发。
    pub fn hold(&self) -> Result<Hold> {
        let conn = lock(&self.inner.db);
        let busy: i64 = conn.query_row(
            "SELECT COUNT(*) FROM run WHERE status IN ('starting', 'running', 'finalizing', 'stopping')",
            [],
            |r| r.get(0),
        )?;
        if busy > 0 {
            return Err(Error::invalid(format!(
                "还有 {busy} 个运行在进行。请等它们结束或先停止，再安装更新。"
            )));
        }
        // 和 dispatch、smart_analyze 一样在这两把锁里改标记，它们就不会在检查之后又开始
        let cancels = self.inner.cancels.lock().unwrap();
        if !cancels.is_empty() {
            return Err(Error::invalid(
                "还有 Agent 调用（运行或 AI 分析）没有结束。请等它结束或先取消，再安装更新。",
            ));
        }
        if self.inner.hold.swap(true, Ordering::SeqCst) {
            return Err(Error::invalid("更新已经在进行中。"));
        }
        Ok(Hold(self.inner.clone()))
    }

    /// 暂停调度流：排队中的运行不再开始（委派出去的除外），已在跑的照常跑完；
    /// 依赖满足后自动入队的子任务也只入队、等恢复后再开始。重复调用不改最初的暂停时间。
    pub fn pause_scheduler(&self) -> Result<SchedulerStatus> {
        {
            let mut p = self.inner.paused.lock().unwrap();
            if p.is_none() {
                *p = Some(crate::util::now());
            }
        }
        self.inner.scheduler_changed()
    }

    /// 恢复调度流，立刻按并发上限派发排队的运行。
    pub fn resume_scheduler(&self) -> Result<SchedulerStatus> {
        *self.inner.paused.lock().unwrap() = None;
        self.inner.wake();
        self.inner.scheduler_changed()
    }

    pub fn scheduler_status(&self) -> Result<SchedulerStatus> {
        self.inner.scheduler_status()
    }

    /// 把还在缓冲里的运行日志立刻落库（进程马上要退出时用）。
    pub fn flush_logs(&self) {
        self.inner.flush_events();
    }

    /// 停掉所有运行并等线程退出。
    pub fn shutdown(&self) {
        self.inner.shutdown.store(true, Ordering::SeqCst);
        for flag in self.inner.cancels.lock().unwrap().values() {
            flag.store(true, Ordering::SeqCst);
        }
        self.inner.wake();
        if let Some(h) = self.scheduler.lock().unwrap().take() {
            let _ = h.join();
        }
        let workers: Vec<_> = std::mem::take(&mut *self.inner.workers.lock().unwrap());
        for h in workers {
            let _ = h.join();
        }
        // 运行线程都停了再收日志线程，最后一批日志不会丢
        self.inner.events.lock().unwrap().closed = true;
        self.inner.events_cv.notify_all();
        if let Some(h) = self.event_writer.lock().unwrap().take() {
            let _ = h.join();
        }
        self.inner.flush_events();
    }
}

impl Drop for Engine {
    fn drop(&mut self) {
        self.shutdown();
    }
}

mod events;
mod executor;
mod lifecycle;
mod maintenance;
mod plan;
mod pr;
mod scheduler;
pub use executor::{run_shell, ShellResult};
pub use maintenance::{CleanupOptions, CleanupReport, SkippedWorktree};
use plan::*;
use scheduler::*;

mod ticket_flow;
pub use ticket_flow::{
    CodeReviewOptions, DevelopmentTaskPlan, Finalized, TicketRunConfig, TicketRunOptions,
};

mod api_flow;

mod compare_flow;

mod followup_flow;

mod smart_flow;
pub use api_flow::{ApiEndpoint, DelegateInput, RUN_TOKEN_ENV};
pub use followup_flow::{FollowupMode, FollowupResult};
pub use smart_flow::{apply_analysis, SmartAnalysis};

struct Finished {
    status: &'static str,
    error: Option<String>,
    failed_checks: Vec<String>,
    /// 没过的检查的说明（命令、退出码、输出末尾），自动修复时交给 Agent。
    failures_md: String,
}

impl Inner {
    fn emit(&self, ev: EngineEvent) {
        (self.listener)(ev);
    }

    fn changed(&self, ticket_id: Option<String>, task_id: Option<String>, run_id: Option<String>) {
        self.emit(EngineEvent::Changed {
            ticket_id,
            task_id,
            run_id,
        });
    }

    fn wake(&self) {
        *self.wake.0.lock().unwrap() = true;
        self.wake.1.notify_all();
    }
}

/// 对数据目录加独占锁（锁文件 `engine.lock`）。进程退出或引擎销毁时由系统释放。
fn lock_data_dir(data_dir: &Path) -> Result<std::fs::File> {
    std::fs::create_dir_all(data_dir)?;
    let file = std::fs::OpenOptions::new()
        .create(true)
        .truncate(false)
        .write(true)
        .open(data_dir.join("engine.lock"))?;
    match file.try_lock() {
        Ok(()) => Ok(file),
        Err(std::fs::TryLockError::WouldBlock) => Err(Error::invalid(format!(
            "观澜已经在运行：数据目录 {} 正被另一个实例使用。请切换到已打开的窗口，或先退出它。",
            data_dir.display()
        ))),
        Err(std::fs::TryLockError::Error(e)) => Err(e.into()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn slugs_are_path_safe() {
        assert_eq!(slug("shop-api", "01ABC"), "shop-api");
        assert_eq!(slug("商城 api", "01ABC"), "api");
        assert_eq!(slug("商城", "01HZX3ABCDEFGH"), "abcdefgh");
    }
}
