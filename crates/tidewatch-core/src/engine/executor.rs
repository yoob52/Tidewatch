//! 执行：建 worktree、跑准备命令、运行 Agent、收尾（提交、检查、Diff）并写回结果。
use super::*;

impl Inner {
    /// 跑完一轮并把最终状态写回。任何一步出错都记为失败，不让 Run 卡在中间状态。
    pub(super) fn execute(&self, run: &Run, cancel: &AtomicBool) {
        if run.task_id.is_none() {
            return self.execute_ticket_run(run, cancel);
        }
        let task_id = run.task_id.clone().unwrap_or_default();
        let fin = match self.execute_steps(run, &task_id, cancel) {
            Ok(f) => f,
            Err(e) => Finished {
                status: if cancel.load(Ordering::SeqCst) {
                    "stopped"
                } else {
                    "failed"
                },
                error: Some(e.to_string()),
                failed_checks: vec![],
                failures_md: String::new(),
            },
        };
        // 检查没过：还有自动修复的次数就不交给人，让 Agent 接着修
        let auto_fix = if fin.status == "succeeded"
            && !self.has_followups(&run.id)
            && !fin.failed_checks.is_empty()
            && !cancel.load(Ordering::SeqCst)
        {
            let conn = lock(&self.db);
            // 会以 full_auto 运行的修复要用户确认，不自动发起
            let limit = settings::get(&conn)
                .map(|s| {
                    let confirm = tasks::get(&conn, &task_id)
                        .map_or(true, |t| needs_confirmation(&t, &s.default_permission));
                    if confirm {
                        0
                    } else {
                        s.auto_fix_attempts
                    }
                })
                .unwrap_or(0);
            let done = runs::list_for_task(&conn, &task_id)
                .map(|all| {
                    all.iter()
                        .rev()
                        .take_while(|r| r.purpose == "test_fix")
                        .count() as u32
                })
                .unwrap_or(u32::MAX);
            (done < limit).then_some(done + 1)
        } else {
            None
        };
        if let Some(e) = &fin.error {
            self.log(&run.id, "error", json!({ "message": e }));
        }
        let task_status = match fin.status {
            "succeeded" if auto_fix.is_some() => "changes_requested",
            "succeeded" => "review",
            "stopped" => "stopped",
            _ => "failed",
        };
        let mut ticket_key = String::new();
        let mut task_title = String::new();
        let mut unblocked = vec![];
        // 运行标为结束前，这轮的日志都已落库
        self.flush_events();
        let res: Result<()> = (|| {
            let mut conn = lock(&self.db);
            runs::set_fields(
                &conn,
                &run.id,
                &[
                    ("status", &fin.status),
                    ("finished_at", &crate::util::now()),
                    ("error", &fin.error),
                ],
            )?;
            set_effect(
                &conn,
                &run.id,
                if fin.status == "failed" {
                    "failed"
                } else {
                    "done"
                },
            )?;
            let task = tasks::get(&conn, &task_id)?;
            task_title = task.title.clone();
            tasks::set_status(&conn, &task_id, task_status)?;
            let ticket = tickets::get(&conn, &task.ticket_id)?;
            ticket_key = ticket.key.clone();
            add_timeline(
                &conn,
                &ticket.id,
                "run_finished",
                json!({ "task_id": task_id, "run_id": run.id, "number": run.number, "status": fin.status, "failed_checks": fin.failed_checks }),
            )?;
            unblocked = tasks::refresh_blocked(&conn, &ticket.id)?;
            let all = tasks::list_for_ticket(&conn, &ticket.id)?;
            if ticket.status == "developing"
                && workflow::all_tasks_ready_for_acceptance(all.iter().map(|t| t.status.as_str()))
            {
                tickets::transition(&mut conn, &ticket.id, "acceptance")?;
            }
            Ok(())
        })();
        if let Err(e) = res {
            eprintln!("写回运行结果失败：{e}");
        }
        self.log(&run.id, "status", json!({ "status": fin.status }));
        self.changed(
            run.ticket_id.clone(),
            run.task_id.clone(),
            Some(run.id.clone()),
        );
        let mut fixing = false;
        if let Some(attempt) = auto_fix {
            // 自动修复是同一轮的延续：Agent / Provider 没换时沿用这一轮的模型和思考程度
            let same_agent = (|| -> Result<bool> {
                let conn = lock(&self.db);
                let task = tasks::get(&conn, &task_id)?;
                let ticket = tickets::get(&conn, &task.ticket_id)?;
                let plan = plan_run(&conn, &task, &ticket, &StartOptions::default())?;
                Ok(plan.agent == run.agent && plan.provider_id == run.provider_id)
            })()
            .unwrap_or(false);
            let runtime = if same_agent {
                RunOverrides {
                    model: run.model.clone(),
                    reasoning_effort: run.reasoning_effort.clone(),
                }
            } else {
                RunOverrides::default()
            };
            let started = self.enqueue_task(
                &task_id,
                StartOptions {
                    instruction: Some(fin.failures_md.clone()),
                    auto_fix: Some(attempt),
                    runtime,
                    ..Default::default()
                },
            );
            match started {
                Ok(next) => {
                    fixing = true;
                    if let Some(t) = &run.ticket_id {
                        let _ = add_timeline(
                            &lock(&self.db),
                            t,
                            "auto_fix",
                            json!({ "task_id": task_id, "run_id": next.id, "attempt": attempt, "failed_checks": fin.failed_checks }),
                        );
                    }
                    self.log(
                        &run.id,
                        "auto_fix",
                        json!({ "attempt": attempt, "run_id": next.id, "failed_checks": fin.failed_checks }),
                    )
                }
                Err(e) => {
                    // 起不来就照常交给人验收
                    self.log(
                        &run.id,
                        "error",
                        json!({ "message": format!("没能发起自动修复：{e}") }),
                    );
                    let conn = lock(&self.db);
                    let _ = tasks::set_status(&conn, &task_id, "review");
                    if let Some(t) = &run.ticket_id {
                        unblocked = tasks::refresh_blocked(&conn, t).unwrap_or_default();
                    }
                    drop(conn);
                    self.changed(
                        run.ticket_id.clone(),
                        run.task_id.clone(),
                        Some(run.id.clone()),
                    );
                }
            }
        }
        if (task_status == "review" || (auto_fix.is_some() && !fixing))
            && !self.has_followups(&run.id)
            && {
                let conn = lock(&self.db);
                tasks::get(&conn, &task_id)
                    .and_then(|t| crate::store::tickets::get(&conn, &t.ticket_id))
                    .and_then(|t| crate::store::workflows::effective(&conn, &t))
                    .is_ok_and(|e| e.auto_cross_review)
            }
        {
            if let Err(e) = self.start_code_review(&task_id, &Default::default()) {
                self.log(
                    &run.id,
                    "error",
                    json!({ "message": format!("没能发起交叉审查：{e}") }),
                );
            }
        }
        self.auto_start(&unblocked);
        if let Some(ticket_id) = &run.ticket_id {
            self.start_deferred(ticket_id);
        }
        // 已经交回 Agent 自动修复：还没到要人看的时候，不发"等你验收"的通知
        if fixing {
            return;
        }
        self.emit(EngineEvent::RunFinished {
            run_id: run.id.clone(),
            task_id,
            ticket_key,
            task_title,
            status: fin.status.into(),
            failed_checks: fin.failed_checks,
        });
    }

    pub(super) fn execute_steps(
        &self,
        run: &Run,
        task_id: &str,
        cancel: &AtomicBool,
    ) -> Result<Finished> {
        let (task, ticket, project, st, provider, siblings) = {
            let conn = lock(&self.db);
            let task = tasks::get(&conn, task_id).map_err(|_| not_found("子任务", task_id))?;
            let ticket = tickets::get(&conn, &task.ticket_id)?;
            let project = projects::get(&conn, &task.project_id)?;
            let provider = run
                .provider_id
                .as_deref()
                .map(|id| providers::get(&conn, id))
                .transpose()?;
            let siblings = tasks::list_for_ticket(&conn, &ticket.id)?;
            let st = task.guard_settings(&settings::get(&conn)?);
            (task, ticket, project, st, provider, siblings)
        };
        let kind = AgentKind::parse(&run.agent)?;
        let repo = PathBuf::from(&project.local_path);

        // 1. worktree
        let (worktree, base) =
            self.ensure_worktree(run, &task, &ticket, &project, &st, &siblings, cancel)?;
        let start_commit = git::rev_parse(&worktree, "HEAD")?;
        git::save_checkpoint(
            &repo,
            &format!("{}/{}-start", task.id, run.id),
            &start_commit,
        )?;
        runs::set_fields(&lock(&self.db), &run.id, &[("start_commit", &start_commit)])?;

        // 2. Agent
        let logs = self.cfg.data_dir.join("logs");
        // 后端子任务：Agent 一写出接口文档就解锁等它的子任务，不用等整轮跑完
        let doc_rel = format!("docs/api/{}.md", ticket.key);
        let doc_file = worktree.join(&doc_rel);
        let mut doc_known = task.kind != "backend"
            || tasks::artifact(&lock(&self.db), &task.id, "api_doc")?.is_some();
        // 返工时 worktree 里可能留着上一版文档（需求变更后已作废）：内容变了才算新文档
        let doc_before = if doc_known {
            None
        } else {
            std::fs::read(&doc_file).ok()
        };
        let mut last_check = Instant::now();
        let mut last_size = 0u64;
        let mut watch_doc = || {
            if doc_known || last_check.elapsed() < Duration::from_millis(500) {
                return;
            }
            last_check = Instant::now();
            let size = std::fs::metadata(&doc_file).map(|m| m.len()).unwrap_or(0);
            // 连续两次大小不变才算写完
            if size > 0
                && size == last_size
                && (doc_before.is_none() || std::fs::read(&doc_file).ok() != doc_before)
            {
                doc_known = true;
                self.api_doc_ready(&task, &ticket, &doc_rel, None);
            }
            last_size = size;
        };
        let outcome = self.agent_phase(
            run,
            kind,
            &worktree,
            &project,
            &st,
            &provider,
            cancel,
            &mut watch_doc,
        )?;
        let agent_ok = outcome.succeeded();

        let message = format!("tw({}): {} · 第 {} 轮", ticket.key, task.title, run.number);
        if let Some(commit) = git::commit_all(&worktree, &message)? {
            self.log(
                &run.id,
                "commit",
                json!({ "commit": commit, "message": message }),
            );
        }
        let end_commit = git::rev_parse(&worktree, "HEAD")?;
        git::save_checkpoint(&repo, &format!("{}/{}-end", task.id, run.id), &end_commit)?;
        // 返工没成功、文档也没动过：留着的还是作废的那一版，不能当成新文档放行依赖方
        let doc_current = agent_ok || std::fs::read(&doc_file).ok() != doc_before;
        if task.kind == "backend" && doc_file.is_file() && doc_current {
            // 提交之后记下含有文档的提交：worktree 清理后还能从提交里取到
            self.api_doc_ready(&task, &ticket, &doc_rel, Some(&end_commit));
        }
        let stat = git::diff_stat(&worktree, &base, Some("HEAD"))?;
        runs::set_fields(
            &lock(&self.db),
            &run.id,
            &[
                ("end_commit", &end_commit),
                ("diff_stat_json", &serde_json::to_string(&stat)?),
            ],
        )?;

        let mut failed_checks = vec![];
        let mut failures_md = String::new();
        if agent_ok && st.auto_test {
            for (name, command) in project.commands.checks() {
                if cancel.load(Ordering::SeqCst) {
                    break;
                }
                self.log(
                    &run.id,
                    "check_started",
                    json!({ "name": name, "command": command }),
                );
                let out = logs.join(format!("{}-{name}.log", run.id));
                let res = run_shell(&command, &worktree, &out, cancel, CHECK_TIMEOUT)?;
                runs::add_test_report(
                    &lock(&self.db),
                    &run.id,
                    &task.id,
                    &command,
                    res.exit_code.map(i64::from),
                    Some(&out.display().to_string()),
                    res.duration_ms as i64,
                )?;
                let ok = res.exit_code == Some(0);
                if !ok && !res.cancelled {
                    failed_checks.push(name.to_string());
                    failures_md.push_str(&format!(
                        "### {name}：`{command}`（{}）\n```\n{}\n```\n\n",
                        match (res.timed_out, res.exit_code) {
                            (true, _) => "超时".to_string(),
                            (_, Some(c)) => format!("退出码 {c}"),
                            _ => "没有正常退出".to_string(),
                        },
                        res.tail.trim()
                    ));
                }
                self.log(
                    &run.id,
                    "check_finished",
                    json!({ "name": name, "command": command, "exit_code": res.exit_code, "duration_ms": res.duration_ms, "timed_out": res.timed_out, "tail": res.tail }),
                );
            }
        }

        let (status, error) = if outcome.stopped || cancel.load(Ordering::SeqCst) {
            ("stopped", None)
        } else if outcome.timed_out {
            (
                "failed",
                Some(format!(
                    "超过单次运行时限（{} 分钟），已停止。",
                    st.run_timeout_minutes
                )),
            )
        } else if outcome.aborted {
            (
                "failed",
                Some(
                    outcome
                        .abort_reason
                        .clone()
                        .unwrap_or_else(|| "被护栏停止。".into()),
                ),
            )
        } else if !agent_ok {
            let detail = [outcome.summary.trim(), outcome.stderr_tail.trim()]
                .into_iter()
                .find(|s| !s.is_empty())
                .unwrap_or("没有输出");
            (
                "failed",
                Some(format!(
                    "Agent 没有正常完成（退出码 {:?}）：{detail}",
                    outcome.exit_code
                )),
            )
        } else {
            ("succeeded", None)
        };
        Ok(Finished {
            status,
            error,
            failed_checks,
            failures_md,
        })
    }

    /// 接口文档出现（或已提交）：记为产物，解锁只等文档的子任务。
    pub(super) fn api_doc_ready(
        &self,
        task: &Task,
        ticket: &Ticket,
        path: &str,
        commit: Option<&str>,
    ) {
        let res: Result<Option<Vec<String>>> = (|| {
            let conn = lock(&self.db);
            let first = tasks::artifact(&conn, &task.id, "api_doc")?.is_none();
            tasks::record_artifact(&conn, &task.id, "api_doc", path, commit)?;
            if !first {
                return Ok(None);
            }
            let unblocked = tasks::refresh_blocked(&conn, &ticket.id)?;
            add_timeline(
                &conn,
                &ticket.id,
                "api_doc_ready",
                json!({ "task_id": task.id, "path": path, "unblocked": unblocked }),
            )?;
            Ok(Some(unblocked))
        })();
        match res {
            Ok(Some(unblocked)) => {
                self.changed(Some(ticket.id.clone()), Some(task.id.clone()), None);
                self.emit(EngineEvent::ApiDocReady {
                    ticket_key: ticket.key.clone(),
                    task_title: task.title.clone(),
                    path: path.into(),
                    unblocked: unblocked.len(),
                });
                self.auto_start(&unblocked);
                self.start_deferred(&ticket.id);
            }
            Ok(None) => {}
            Err(e) => eprintln!("记录接口文档失败：{e}"),
        }
    }

    /// 在 `worktree` 里启动 Agent 并等它结束：事件写库并推给界面，用量、费用、摘要记到 Run 上，
    /// Run 进入 finalizing。子任务运行和工单级运行（预审 / 拆分 / 影响分析）共用。
    #[allow(clippy::too_many_arguments)]
    pub(crate) fn agent_phase(
        &self,
        run: &Run,
        kind: AgentKind,
        worktree: &Path,
        project: &Project,
        st: &Settings,
        provider: &Option<providers::Provider>,
        cancel: &AtomicBool,
        on_event: &mut dyn FnMut(),
    ) -> Result<crate::runner::RunOutcome> {
        if cancel.load(Ordering::SeqCst) {
            return Err(Error::invalid("在 Agent 启动前被停止。"));
        }
        let logs = self.cfg.data_dir.join("logs");
        std::fs::create_dir_all(&logs)?;
        let raw_log = logs.join(format!("{}.jsonl", run.id));
        let isolated_session_dir = if kind == AgentKind::Aider && run.task_id.is_none() {
            Some(crate::util::canonical(&logs)?.join(format!("{}.aider", run.id)))
        } else {
            None
        };
        // PRD 里的图片：复制到 worktree 之外，Prompt 里换成路径并加图片清单
        let images = {
            let conn = lock(&self.db);
            let workspace = st.workspace(&self.cfg.data_dir);
            // Agent 之前提的问题有了回答：附在这一轮 Prompt 的末尾
            let answered = match (&run.task_id, &run.ticket_id) {
                (Some(task), Some(ticket)) => {
                    crate::store::questions::take_answers(&conn, ticket, Some(task), &run.id)?
                }
                _ => vec![],
            };
            let prompt = format!(
                "{}{}",
                run.prompt,
                crate::store::questions::answers_md(&answered)
            );
            crate::store::attachments::prepare_prompt(
                &conn,
                &workspace,
                &prompt,
                &crate::store::attachments::PrepareOptions {
                    dir: &workspace.join("tmp").join(&run.id).join("images"),
                    text_only: provider.as_ref().is_some_and(|p| p.text_only),
                    skip_superseded: run.task_id.is_some() && !st.send_superseded_images,
                    review: run.purpose == "review",
                },
            )?
        };
        if images.prompt != run.prompt {
            // 记下 Agent 实际看到的 Prompt 和图片，便于复盘
            runs::set_fields(&lock(&self.db), &run.id, &[("prompt", &images.prompt)])?;
            self.log(
                &run.id,
                "images",
                json!({
                    "files": images.files.iter().map(|f| f.display().to_string()).collect::<Vec<_>>(),
                    "missing": images.missing,
                }),
            );
        }
        let mut spec = RunSpec {
            prompt: images.prompt,
            images: images.files,
            cwd: worktree.to_path_buf(),
            model: run.model.clone(),
            reasoning_effort: run.reasoning_effort.clone(),
            permission: PermissionMode::parse(
                run.permission.as_deref().unwrap_or("workspace_write"),
            )?,
            resume_session: run.resume_session_id.clone(),
            isolated_session_dir,
            allowed_tools: project
                .commands
                .checks()
                .into_iter()
                .map(|(_, c)| format!("Bash({c})"))
                .collect(),
            binary: if kind == AgentKind::Mock {
                self.cfg.mock_binary.clone()
            } else {
                None
            },
            ..Default::default()
        };
        spec.interactive = adapter(kind).steer_message("").is_some();
        if let Some(p) = &provider {
            let secret = match &p.secret_ref {
                Some(name) => self.secrets.get(name)?,
                None => None,
            };
            let inj = crate::provider::inject(kind, &p.config()?, secret.as_deref())?;
            spec.env = inj.env;
            spec.extra_args = inj.args;
            if spec.model.is_none() {
                spec.model = inj.model;
            }
        }
        if let Some((mcp, token)) = self.mcp_for(run, kind) {
            spec.env.push((RUN_TOKEN_ENV.into(), token));
            spec.mcp = Some(mcp);
        }
        spec.env
            .extend(crate::shell::env_for(kind, &st.agent_shell)?);
        let attempt = {
            let conn = lock(&self.db);
            let reason = if run.resume_session_id.is_some() {
                "retry"
            } else {
                "initial"
            };
            runs::set_fields(
                &conn,
                &run.id,
                &[("raw_log_path", &raw_log.display().to_string())],
            )?;
            runs::start_attempt(&conn, &run.id, reason, Some(&raw_log.display().to_string()))?
        };
        let opts = RunOptions {
            raw_log: Some(raw_log),
            cancel: self
                .cancels
                .lock()
                .unwrap()
                .get(&run.id)
                .cloned()
                .unwrap_or_default(),
            timeout: (st.run_timeout_minutes > 0)
                .then(|| Duration::from_secs(st.run_timeout_minutes as u64 * 60)),
            abort: Arc::new(AtomicBool::new(false)),
            steer: spec.interactive.then(|| {
                let inbox = Arc::new(crate::runner::SteerInbox::default());
                self.steers
                    .lock()
                    .unwrap()
                    .insert(run.id.clone(), inbox.clone());
                inbox
            }),
        };
        let steer_inbox = opts.steer.clone();
        let abort = opts.abort.clone();
        // 护栏：预算、卡住、危险命令。停下时的原因留给收尾写进 Run
        let pricing = provider.as_ref().and_then(|p| p.pricing.clone());
        let mut spent = crate::agent::Usage::default();
        let mut aborted: Option<String> = None;
        let mut stuck_reported = false;
        let ticket_key = run
            .ticket_id
            .as_deref()
            .and_then(|id| tickets::get(&lock(&self.db), id).ok())
            .map(|t| t.key)
            .unwrap_or_default();
        let guard = |kind: &str, message: String, stop: bool, aborted: &mut Option<String>| {
            self.log(
                &run.id,
                "guard",
                json!({ "kind": kind, "message": message, "stopped": stop }),
            );
            self.emit(EngineEvent::Guard {
                run_id: run.id.clone(),
                ticket_key: ticket_key.clone(),
                kind: kind.into(),
                message: message.clone(),
                stopped: stop,
            });
            if stop && aborted.is_none() {
                *aborted = Some(message);
                abort.store(true, Ordering::SeqCst);
            }
        };
        let outcome = run_agent(adapter(kind).as_ref(), &spec, &opts, &mut |ev| match ev {
            RunnerEvent::Spawned { pid, command } => {
                {
                    let conn = lock(&self.db);
                    let _ = runs::set_fields(&conn, &run.id, &[("command_json", &command)]);
                    let _ = conn.execute(
                        "UPDATE run SET status = 'running' WHERE id = ?1 AND status = 'starting'",
                        [&run.id],
                    );
                }
                self.log(
                    &run.id,
                    "spawned",
                    json!({ "pid": pid, "command": command }),
                );
                self.changed(
                    run.ticket_id.clone(),
                    run.task_id.clone(),
                    Some(run.id.clone()),
                );
            }
            RunnerEvent::Idle(idle) => {
                let limit = Duration::from_secs(st.stuck_minutes as u64 * 60);
                if st.stuck_minutes > 0 && idle >= limit && !stuck_reported {
                    stuck_reported = true;
                    let stop = st.stuck_action == "stop";
                    guard(
                        "stuck",
                        format!(
                            "Agent 已经 {} 分钟没有任何输出，可能卡住了{}。",
                            st.stuck_minutes,
                            if stop { "，已停止这一轮" } else { "" }
                        ),
                        stop,
                        &mut aborted,
                    );
                }
            }
            RunnerEvent::Agent(ev) => {
                on_event();
                stuck_reported = false;
                match &ev {
                    AgentEvent::Usage { usage } => spent.add(usage),
                    AgentEvent::Finished { usage: Some(u), .. } => spent = u.clone(),
                    _ => {}
                }
                if aborted.is_none() {
                    let tokens = spent.input_tokens + spent.output_tokens;
                    let cost = spent
                        .cost_usd
                        .filter(|c| *c > 0.0)
                        .or_else(|| pricing.as_ref().map(|p| p.estimate(&spent)));
                    if st.budget_tokens_per_run > 0 && tokens > st.budget_tokens_per_run {
                        guard(
                            "budget",
                            format!(
                                "这一轮已用 {tokens} Token，超过上限 {}，已停止。",
                                st.budget_tokens_per_run
                            ),
                            true,
                            &mut aborted,
                        );
                    } else if let Some(c) =
                        cost.filter(|c| st.budget_usd_per_run > 0.0 && *c > st.budget_usd_per_run)
                    {
                        guard(
                            "budget",
                            format!(
                                "这一轮已花费约 ${c:.2}，超过上限 ${:.2}，已停止。",
                                st.budget_usd_per_run
                            ),
                            true,
                            &mut aborted,
                        );
                    }
                }
                let command = match &ev {
                    AgentEvent::ToolCall { name, input, .. } => {
                        crate::guard::command_of(name, input)
                    }
                    // 只在命令开始时报一次
                    AgentEvent::Command { command, done, .. } if !*done => Some(command.clone()),
                    _ => None,
                };
                let danger = command.as_deref().and_then(crate::guard::danger);
                if let AgentEvent::SessionStarted { session_id, .. } = &ev {
                    // 立刻记下会话 id：即使观澜中途退出，下一轮也能续接
                    let _ = runs::set_fields(
                        &lock(&self.db),
                        &run.id,
                        &[("agent_session_id", session_id)],
                    );
                }
                let mut payload = serde_json::to_value(&ev).unwrap_or_default();
                if let (Some(reason), Some(obj)) = (danger, payload.as_object_mut()) {
                    obj.insert("danger".into(), json!(reason));
                }
                let kind = payload
                    .get("type")
                    .and_then(|t| t.as_str())
                    .unwrap_or("raw")
                    .to_string();
                self.log(&run.id, &kind, payload);
                if let Some(reason) = danger {
                    let stop = st.stop_on_danger;
                    guard(
                        "danger",
                        format!(
                            "危险命令：{reason}{}\n{}",
                            if stop { "，已停止这一轮" } else { "" },
                            command.unwrap_or_default()
                        ),
                        stop,
                        &mut aborted,
                    );
                }
            }
            RunnerEvent::Stderr(line) => self.log(&run.id, "stderr", json!({ "text": line })),
            RunnerEvent::Steered(text) => self.log(&run.id, "steer", json!({ "text": text })),
        });
        if let Some(inbox) = steer_inbox {
            self.steers.lock().unwrap().remove(&run.id);
            for text in inbox.take_left() {
                self.queue_followup(&run.id, &text, "queue");
            }
        }
        // 这一轮用的图片副本不再需要；原图在 attachments/ 里
        let _ = std::fs::remove_dir_all(st.workspace(&self.cfg.data_dir).join("tmp").join(&run.id));
        let outcome = match outcome {
            Ok(o) => o,
            Err(e) => {
                let _ = runs::finish_attempt(&lock(&self.db), &attempt, "failed", None);
                return Err(e);
            }
        };

        // 3. 收尾：Agent 进程结束 ≠ Run 结束
        let mut outcome = outcome;
        if outcome.aborted {
            outcome.abort_reason = aborted;
        }
        let agent_ok = outcome.succeeded();
        let cost = match (
            outcome.usage.cost_usd,
            provider.as_ref().and_then(|p| p.pricing.clone()),
        ) {
            (Some(c), _) if c > 0.0 || provider.is_none() => Some((c, "reported")),
            (_, Some(pricing)) => Some((pricing.estimate(&outcome.usage), "estimated")),
            (Some(c), None) => Some((c, "reported")),
            (None, None) => None,
        };
        {
            let conn = lock(&self.db);
            let attempt_status = if outcome.stopped {
                "stopped"
            } else if agent_ok {
                "succeeded"
            } else {
                "failed"
            };
            runs::finish_attempt(
                &conn,
                &attempt,
                attempt_status,
                outcome.session_id.as_deref(),
            )?;
            let session = outcome.session_id.clone().or(run.resume_session_id.clone());
            runs::set_fields(
                &conn,
                &run.id,
                &[
                    ("status", &"finalizing"),
                    ("agent_finished_at", &crate::util::now()),
                    ("exit_code", &outcome.exit_code),
                    ("agent_session_id", &session),
                    ("input_tokens", &(outcome.usage.input_tokens as i64)),
                    ("output_tokens", &(outcome.usage.output_tokens as i64)),
                    ("cache_tokens", &(outcome.usage.cached_tokens as i64)),
                    ("cost_usd", &cost.map(|c| c.0)),
                    ("cost_source", &cost.map(|c| c.1)),
                    ("summary", &outcome.summary),
                ],
            )?;
        }
        self.log(&run.id, "status", json!({ "status": "finalizing" }));
        self.changed(
            run.ticket_id.clone(),
            run.task_id.clone(),
            Some(run.id.clone()),
        );
        if let Some(e) = &outcome.raw_log_error {
            self.log(
                &run.id,
                "error",
                json!({ "message": format!("原始日志没有写全：{e}") }),
            );
        }
        Ok(outcome)
    }

    /// 取得子任务的 worktree；第一次运行时创建分支与 worktree，并执行项目的准备命令。
    /// 返回 (worktree 路径, 起点提交)。
    #[allow(clippy::too_many_arguments)]
    pub(super) fn ensure_worktree(
        &self,
        run: &Run,
        task: &Task,
        ticket: &Ticket,
        project: &Project,
        st: &Settings,
        siblings: &[Task],
        cancel: &AtomicBool,
    ) -> Result<(PathBuf, String)> {
        let repo = PathBuf::from(&project.local_path);
        if let (Some(path), Some(base)) = (&task.worktree_path, &task.base_commit) {
            let path = PathBuf::from(path);
            if path.exists() {
                return Ok((path, base.clone()));
            }
        }
        let name = workspace_name(&ticket.key, task, siblings);
        let branch = task.branch.clone().unwrap_or_else(|| format!("tw/{name}"));
        let path = st
            .workspace(&self.cfg.data_dir)
            .join("worktrees")
            .join(slug(&project.name, &project.id))
            .join(&name);
        let base = match &task.base_commit {
            Some(b) => b.clone(),
            None => git::rev_parse(&repo, &project.default_branch)?,
        };
        // 目录被手动删掉过的话，先让 git 忘掉旧登记
        let _ = git::git(&repo, &["worktree", "prune"]);
        git::worktree_add(&repo, &path, &branch, &base)?;
        let path = crate::util::canonical(&path)?;
        tasks::set_workspace(
            &lock(&self.db),
            &task.id,
            &branch,
            &path.display().to_string(),
            &base,
        )?;
        self.log(
            &run.id,
            "worktree",
            json!({ "path": path.display().to_string(), "branch": branch, "base": base }),
        );
        if let Some(setup) = &project.commands.setup {
            if let Err(e) = self.run_setup(run, setup, &path, cancel) {
                // 准备没做完的 worktree 不留：重试时重新创建并再跑一遍准备命令。
                // 此时 Agent 还没运行过，目录里没有要保留的改动。
                let _ = git::worktree_remove(&repo, &path, true);
                let _ = lock(&self.db).execute(
                    "UPDATE task SET worktree_path = NULL WHERE id = ?1",
                    [&task.id],
                );
                return Err(e);
            }
        }
        Ok((path, base))
    }

    pub(super) fn run_setup(
        &self,
        run: &Run,
        setup: &str,
        path: &Path,
        cancel: &AtomicBool,
    ) -> Result<()> {
        self.log(
            &run.id,
            "check_started",
            json!({ "name": "setup", "command": setup }),
        );
        let out = self
            .cfg
            .data_dir
            .join("logs")
            .join(format!("{}-setup.log", run.id));
        let res = run_shell(setup, path, &out, cancel, CHECK_TIMEOUT)?;
        self.log(
            &run.id,
            "check_finished",
            json!({ "name": "setup", "command": setup, "exit_code": res.exit_code, "duration_ms": res.duration_ms, "timed_out": res.timed_out, "tail": res.tail }),
        );
        if res.exit_code != Some(0) {
            return Err(Error::invalid(format!(
                "准备命令失败（退出码 {:?}）：{setup}\n{}",
                res.exit_code, res.tail
            )));
        }
        Ok(())
    }
}

pub struct ShellResult {
    pub exit_code: Option<i32>,
    pub duration_ms: u64,
    pub timed_out: bool,
    pub cancelled: bool,
    /// 输出的最后一段，方便直接看到失败原因。
    pub tail: String,
}

/// 在 `cwd` 里用系统 shell 执行一条命令，输出（stdout + stderr）写到 `log`。
/// 只继承系统变量：启动观澜的 shell 里的其它变量（各种密钥）不传给项目脚本。
pub fn run_shell(
    command: &str,
    cwd: &Path,
    log: &Path,
    cancel: &AtomicBool,
    timeout: Duration,
) -> Result<ShellResult> {
    use std::io::{Read, Write};
    if let Some(dir) = log.parent() {
        std::fs::create_dir_all(dir)?;
    }
    #[cfg(windows)]
    let mut cmd = {
        use std::os::windows::process::CommandExt;
        let mut c = std::process::Command::new("cmd");
        c.arg("/S").arg("/C").raw_arg(format!("\"{command}\""));
        c
    };
    #[cfg(not(windows))]
    let mut cmd = {
        let mut c = std::process::Command::new("sh");
        c.arg("-c").arg(command);
        c
    };
    cmd.current_dir(cwd).env_clear();
    for (k, v) in std::env::vars_os() {
        if k.to_str().is_some_and(crate::runner::is_system_env) {
            cmd.env(k, v);
        }
    }
    let started = Instant::now();
    let mut tree = crate::process::spawn(cmd)?;
    drop(tree.take_stdin());
    let file = Arc::new(Mutex::new(std::fs::File::create(log)?));
    let mut readers = vec![];
    let streams: [Option<Box<dyn Read + Send>>; 2] = [
        tree.take_stdout()
            .map(|s| Box::new(s) as Box<dyn Read + Send>),
        tree.take_stderr()
            .map(|s| Box::new(s) as Box<dyn Read + Send>),
    ];
    for mut stream in streams.into_iter().flatten() {
        let file = file.clone();
        readers.push(std::thread::spawn(move || {
            let mut buf = [0u8; 8192];
            while let Ok(n) = stream.read(&mut buf) {
                if n == 0 {
                    break;
                }
                let _ = file.lock().unwrap().write_all(&buf[..n]);
            }
        }));
    }
    let mut timed_out = false;
    let mut cancelled = false;
    let status = loop {
        if let Some(s) = tree.try_wait()? {
            break Some(s);
        }
        if cancel.load(Ordering::SeqCst) {
            cancelled = true;
        } else if started.elapsed() > timeout {
            timed_out = true;
        }
        if cancelled || timed_out {
            tree.kill_tree(Duration::from_millis(500))?;
            break None;
        }
        std::thread::sleep(Duration::from_millis(30));
    };
    // 命令留下的后台进程还占着管道，不结束它们读线程退不出来
    tree.kill_leftovers();
    for r in readers {
        let _ = r.join();
    }
    drop(file);
    let bytes = std::fs::read(log).unwrap_or_default();
    let text = String::from_utf8_lossy(&bytes[bytes.len().saturating_sub(2000)..]).to_string();
    Ok(ShellResult {
        exit_code: status.and_then(|s| s.code()),
        duration_ms: started.elapsed().as_millis() as u64,
        timed_out,
        cancelled,
        tail: text,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn shell_captures_output_and_exit_code() {
        let dir = tempfile::tempdir().unwrap();
        let log = dir.path().join("out.log");
        let cancel = AtomicBool::new(false);
        let ok = run_shell(
            "echo hello",
            dir.path(),
            &log,
            &cancel,
            Duration::from_secs(20),
        )
        .unwrap();
        assert_eq!(ok.exit_code, Some(0));
        assert!(ok.tail.contains("hello"));
        let bad = run_shell("exit 3", dir.path(), &log, &cancel, Duration::from_secs(20)).unwrap();
        assert_eq!(bad.exit_code, Some(3));
    }

    #[test]
    fn shell_does_not_inherit_unrelated_variables() {
        std::env::set_var("TW_TEST_SHELL_SECRET", "leaked-value");
        let dir = tempfile::tempdir().unwrap();
        let log = dir.path().join("out.log");
        let command = if cfg!(windows) {
            "echo [%TW_TEST_SHELL_SECRET%] && where cmd"
        } else {
            "echo \"[$TW_TEST_SHELL_SECRET]\" && command -v sh"
        };
        let res = run_shell(
            command,
            dir.path(),
            &log,
            &AtomicBool::new(false),
            Duration::from_secs(20),
        )
        .unwrap();
        assert_eq!(
            res.exit_code,
            Some(0),
            "PATH 还在，系统命令找得到：{}",
            res.tail
        );
        assert!(!res.tail.contains("leaked-value"), "{}", res.tail);
    }

    #[test]
    fn shell_stops_on_cancel_and_timeout() {
        let dir = tempfile::tempdir().unwrap();
        let log = dir.path().join("out.log");
        let sleep = if cfg!(windows) {
            "ping -n 30 127.0.0.1"
        } else {
            "sleep 30"
        };
        let t = run_shell(
            sleep,
            dir.path(),
            &log,
            &AtomicBool::new(false),
            Duration::from_millis(200),
        )
        .unwrap();
        assert!(t.timed_out && t.exit_code.is_none());
        assert!(t.duration_ms < 10_000);
        let c = run_shell(
            sleep,
            dir.path(),
            &log,
            &AtomicBool::new(true),
            Duration::from_secs(60),
        )
        .unwrap();
        assert!(c.cancelled);
    }
}
