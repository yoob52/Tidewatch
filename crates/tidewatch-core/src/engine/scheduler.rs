//! 调度：子任务入队、按并发上限派发排队的运行、依赖满足后自动开始。
use super::*;

pub(super) fn set_effect(conn: &rusqlite::Connection, run_id: &str, status: &str) -> Result<()> {
    conn.execute(
        "UPDATE pending_effect SET status = ?2, attempts = attempts + (?2 = 'running'), updated_at = ?3 WHERE id = ?1",
        rusqlite::params![run_id, status, crate::util::now()],
    )?;
    Ok(())
}

impl Inner {
    /// 子任务入队一轮运行。
    pub(crate) fn enqueue_task(&self, task_id: &str, opts: StartOptions) -> Result<Run> {
        let run = {
            let mut conn = lock(&self.db);
            if let Some(cid) = &opts.command_id {
                let prior: Option<String> = conn
                    .query_row(
                        "SELECT result_json FROM command_receipt WHERE command_id = ?1",
                        [cid],
                        |r| r.get(0),
                    )
                    .ok();
                if let Some(run_id) = prior {
                    return runs::get(&conn, &run_id);
                }
            }
            let task = tasks::get(&conn, task_id)?;
            let unmet = tasks::unmet_dependency(&conn, &task)?;
            if !(opts.ignore_deps && task.status == "blocked") {
                workflow::check_task_can_start(&task.status)?;
            }
            if let Some(dep) = unmet.as_ref().filter(|_| !opts.ignore_deps) {
                return Err(Error::invalid(format!(
                    "依赖的子任务「{}」还没完成（现在是「{}」），等它完成后再开始。",
                    dep.title,
                    workflow::task_status_label(&dep.status)
                )));
            }
            let ticket = tickets::get(&conn, &task.ticket_id)?;
            let plan = plan_run(&conn, &task, &ticket, &opts)?;
            if ticket.status == "finalized" {
                ticket_flow::check_no_open_proposal(&conn, &ticket.id)?;
            }
            match ticket.status.as_str() {
                "developing" => {}
                "acceptance" | "finalized" => {
                    tickets::transition(&mut conn, &ticket.id, "developing")?;
                }
                "draft" if ticket.kind == "bug" => {
                    tickets::transition(&mut conn, &ticket.id, "developing")?;
                }
                other => {
                    return Err(Error::invalid(format!(
                        "工单处于「{}」，还不能开始开发。",
                        workflow::ticket_status_label(other)
                    )))
                }
            }
            let tx = conn.transaction()?;
            let run = runs::enqueue(
                &tx,
                runs::NewRun {
                    task_id: Some(&task.id),
                    ticket_id: &ticket.id,
                    purpose: if opts.auto_fix.is_some() {
                        "test_fix"
                    } else if plan.resume.is_some()
                        || opts.instruction.is_some()
                        || task.status == "changes_requested"
                    {
                        "rework"
                    } else {
                        "dev"
                    },
                    parent_run_id: plan.resume.as_ref().map(|(r, _)| r.as_str()),
                    agent: &plan.agent,
                    provider_id: plan.provider_id.as_deref(),
                    model: plan.model.as_deref(),
                    reasoning_effort: plan.reasoning_effort.as_deref(),
                    ticket_project_dir: None,
                    permission: &plan.permission,
                    resume_session_id: plan.resume.as_ref().map(|(_, s)| s.as_str()),
                    prompt: &plan.prompt,
                },
            )?;
            tasks::set_status(&tx, &task.id, "queued")?;
            tasks::set_start_when_ready(&tx, &task.id, false)?;
            if opts.ignore_deps {
                tx.execute("UPDATE run SET ignore_deps = 1 WHERE id = ?1", [&run.id])?;
            }
            if let Some(dep) = unmet.as_ref().filter(|_| opts.ignore_deps) {
                crate::store::add_timeline(
                    &tx,
                    &ticket.id,
                    "task_force_started",
                    json!({
                        "task_id": task.id,
                        "title": task.title,
                        "run_id": run.id,
                        "unmet_dependency": { "task_id": dep.id, "title": dep.title, "status": dep.status },
                    }),
                )?;
            }
            tasks::refresh_blocked(&tx, &ticket.id)?;
            if let Some(h) = &plan.handoff {
                tx.execute(
                    "INSERT INTO context_handoff (id, task_id, target_run_id, from_run_ids_json, strategy, summary_md,
                     created_by, status, created_at)
                     VALUES (?1, ?2, ?3, ?4, 'full_summary', ?5, 'system', 'ready', ?6)",
                    rusqlite::params![
                        crate::util::new_id(),
                        task.id,
                        run.id,
                        json!([h.from_run_id]).to_string(),
                        h.summary_md,
                        crate::util::now()
                    ],
                )?;
            }
            let now = crate::util::now();
            tx.execute(
                "INSERT INTO pending_effect (id, kind, payload_json, status, attempts, created_at, updated_at)
                 VALUES (?1, 'run', ?2, 'pending', 0, ?3, ?3)",
                rusqlite::params![run.id, json!({ "run_id": run.id }).to_string(), now],
            )?;
            if let Some(cid) = &opts.command_id {
                tx.execute(
                    "INSERT INTO command_receipt (command_id, result_json, created_at) VALUES (?1, ?2, ?3)",
                    rusqlite::params![cid, run.id, now],
                )?;
            }
            add_timeline(
                &tx,
                &ticket.id,
                "run_queued",
                json!({ "task_id": task.id, "run_id": run.id, "number": run.number, "agent": run.agent }),
            )?;
            tx.commit()?;
            run
        };
        self.changed(
            run.ticket_id.clone(),
            run.task_id.clone(),
            Some(run.id.clone()),
        );
        self.wake();
        Ok(run)
    }

    pub(super) fn scheduler_status(&self) -> Result<SchedulerStatus> {
        let conn = lock(&self.db);
        let queued: u32 = conn.query_row(
            "SELECT COUNT(*) FROM run WHERE status = 'queued'",
            [],
            |r| r.get(0),
        )?;
        let paused_at = self.paused.lock().unwrap().clone();
        Ok(SchedulerStatus {
            paused: paused_at.is_some(),
            paused_at,
            running: runs::count_running(&conn)?,
            queued,
            max_concurrency: settings::get(&conn)?.max_concurrency,
        })
    }

    pub(super) fn scheduler_changed(&self) -> Result<SchedulerStatus> {
        let status = self.scheduler_status()?;
        self.emit(EngineEvent::Scheduler {
            paused: status.paused,
            paused_at: status.paused_at.clone(),
        });
        Ok(status)
    }

    pub(super) fn schedule_loop(self: Arc<Self>) {
        while !self.shutdown.load(Ordering::SeqCst) {
            self.kick_all_stages();
            if let Err(e) = self.dispatch() {
                eprintln!("调度失败：{e}");
            }
            let guard = self.wake.0.lock().unwrap();
            let (mut guard, _) = self
                .wake
                .1
                .wait_timeout_while(guard, Duration::from_millis(500), |woken| !*woken)
                .unwrap();
            *guard = false;
        }
    }

    /// 在并发上限内，把排队的 Run 逐个交给工作线程。
    pub(super) fn dispatch(self: &Arc<Self>) -> Result<()> {
        loop {
            let (run, cancel) = {
                let conn = lock(&self.db);
                if self.hold.load(Ordering::SeqCst) {
                    return Ok(());
                }
                let max = settings::get(&conn)?.max_concurrency;
                // 委派出去的运行不占并发名额：调用方正占着名额等它，否则并发上限为 1 时会互相等死。
                // 暂停调度流时也照常派发委派：正在跑的调用方在等它
                let paused = self.paused.lock().unwrap().is_some();
                let next = if paused || runs::count_running(&conn)? >= max {
                    runs::next_queued_delegate(&conn)?
                } else {
                    runs::next_queued(&conn)?
                };
                let Some(run) = next else {
                    return Ok(());
                };
                // 取消标记要在持有数据库锁时登记：stop_run 也是先拿这把锁再查标记，
                // 否则"已是 starting、标记还没登记"的空档里点停止会被漏掉。
                let cancel = Arc::new(AtomicBool::new(false));
                self.cancels
                    .lock()
                    .unwrap()
                    .insert(run.id.clone(), cancel.clone());
                runs::set_fields(
                    &conn,
                    &run.id,
                    &[("status", &"starting"), ("started_at", &crate::util::now())],
                )?;
                if let Some(t) = &run.task_id {
                    tasks::set_status(&conn, t, "running")?;
                }
                set_effect(&conn, &run.id, "running")?;
                (run, cancel)
            };
            self.changed(
                run.ticket_id.clone(),
                run.task_id.clone(),
                Some(run.id.clone()),
            );
            let me = self.clone();
            let handle = std::thread::Builder::new()
                .name(format!("tw-run-{}", run.id))
                .spawn(move || {
                    me.execute(&run, &cancel);
                    me.start_followups(&run);
                    // 调用方结束了，它委派出去还没跑完的也不用再跑
                    me.stop_delegated(&run.id);
                    me.cancels.lock().unwrap().remove(&run.id);
                    me.wake();
                })?;
            let mut workers = self.workers.lock().unwrap();
            workers.retain(|h| !h.is_finished());
            workers.push(handle);
        }
    }

    /// 刚解锁的子任务自动入队（设置里可以关）。
    pub(crate) fn auto_start(&self, task_ids: &[String]) {
        if task_ids.is_empty() {
            return;
        }
        let on = settings::get(&lock(&self.db))
            .map(|s| s.auto_start_unblocked)
            .unwrap_or(false);
        if !on {
            return;
        }
        for id in task_ids {
            let startable = (|| -> Result<bool> {
                let conn = lock(&self.db);
                let task = tasks::get(&conn, id)?;
                // full_auto 每次开始都要用户确认，不自动入队
                let confirm = needs_confirmation(&task, &settings::get(&conn)?.default_permission);
                Ok(!confirm && tickets::get(&conn, &task.ticket_id)?.status == "developing")
            })()
            .unwrap_or(false);
            if !startable {
                continue;
            }
            if let Err(e) = self.enqueue_task(id, StartOptions::default()) {
                eprintln!("自动开始子任务 {id} 失败：{e}");
            }
        }
    }

    /// "开始开发"时依赖还没满足的返工子任务：依赖满足了就入队。
    /// 这是用户点过"开始开发"的延续，不受"依赖满足后自动开始"开关影响。
    pub(crate) fn start_deferred(&self, ticket_id: &str) {
        let ready = (|| -> Result<Vec<String>> {
            let conn = lock(&self.db);
            if tickets::get(&conn, ticket_id)?.status != "developing" {
                return Ok(vec![]);
            }
            // 等的时候权限被改成 full_auto 的不再自动入队，要用户自己点开始并确认
            let default_permission = settings::get(&conn)?.default_permission;
            let mut ready = vec![];
            for id in tasks::ready_deferred(&conn, ticket_id)? {
                if !needs_confirmation(&tasks::get(&conn, &id)?, &default_permission) {
                    ready.push(id);
                }
            }
            Ok(ready)
        })()
        .unwrap_or_default();
        for id in ready {
            if let Err(e) = self.enqueue_task(&id, StartOptions::default()) {
                eprintln!("自动开始子任务 {id} 失败：{e}");
            }
        }
    }
}
