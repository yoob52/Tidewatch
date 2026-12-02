//! 子任务的收尾动作：验收通过、打回、合并、取消。
use super::*;

impl Engine {
    /// 验收通过。
    pub fn accept_task(&self, task_id: &str) -> Result<Task> {
        let conn = lock(&self.inner.db);
        let task = tasks::get(&conn, task_id)?;
        if task.status != "review" {
            return Err(Error::invalid(format!(
                "子任务处于「{}」，只有待验收的可以通过。",
                workflow::task_status_label(&task.status)
            )));
        }
        if tasks::comparing(&conn, &task)? {
            return Err(Error::invalid(
                "这个子任务还在和别的 Agent 对比：先「采用这个结果」，再验收通过。",
            ));
        }
        tasks::set_status(&conn, task_id, "accepted")?;
        add_timeline(
            &conn,
            &task.ticket_id,
            "task_accepted",
            json!({ "task_id": task_id }),
        )?;
        drop(conn);
        self.inner
            .changed(Some(task.ticket_id.clone()), Some(task_id.into()), None);
        tasks::get(&lock(&self.inner.db), task_id)
    }

    /// 打回：记下意见，子任务变为"已打回"，工单回到开发中。之后用 [`Engine::start_task`] 带意见返工。
    pub fn reject_task(&self, task_id: &str, note: &str) -> Result<Task> {
        self.reject_task_with(
            task_id,
            RejectInput {
                note: note.into(),
                ..Default::default()
            },
        )
    }

    /// 打回，可以带 Diff 上的行内评论；`rerun` 时立刻入队返工（优先续接原会话）。
    pub fn reject_task_with(&self, task_id: &str, input: RejectInput) -> Result<Task> {
        let mut conn = lock(&self.inner.db);
        let task = tasks::get(&conn, task_id)?;
        if !matches!(task.status.as_str(), "review" | "accepted") {
            return Err(Error::invalid(format!(
                "子任务处于「{}」，不能打回。",
                workflow::task_status_label(&task.status)
            )));
        }
        let note = input.note.trim();
        let comments: Vec<&InlineComment> = input
            .comments
            .iter()
            .filter(|c| !c.body.trim().is_empty())
            .collect();
        if note.is_empty() && comments.is_empty() {
            return Err(Error::invalid("请写明打回的原因，Agent 返工时会看到它。"));
        }
        // Agent 看到的返工意见：总体意见 + 每条行内评论
        let mut instruction = note.to_string();
        if !comments.is_empty() {
            if !instruction.is_empty() {
                instruction.push_str("\n\n");
            }
            instruction.push_str("行内评论：");
            for c in &comments {
                let at = match c.line {
                    Some(l) => format!("{}:{l}", c.file_path),
                    None => c.file_path.clone(),
                };
                instruction.push_str(&format!("\n- `{at}`：{}", c.body.trim()));
            }
        }
        let batch = crate::util::new_id();
        let last_run: Option<String> = runs::list_for_task(&conn, task_id)?
            .last()
            .map(|r| r.id.clone());
        let tx = conn.transaction()?;
        for c in &comments {
            tx.execute(
                "INSERT INTO comment (id, ticket_id, task_id, run_id, kind, file_path, line, body_md, created_at, batch_id)
                 VALUES (?1, ?2, ?3, ?4, 'inline', ?5, ?6, ?7, ?8, ?9)",
                rusqlite::params![
                    crate::util::new_id(),
                    task.ticket_id,
                    task_id,
                    last_run,
                    c.file_path,
                    c.line,
                    c.body.trim(),
                    crate::util::now(),
                    batch
                ],
            )?;
        }
        tasks::set_status(&tx, task_id, "changes_requested")?;
        // 依赖它的子任务回到"等依赖"，返工完成前不能开始
        tasks::refresh_blocked(&tx, &task.ticket_id)?;
        add_timeline(
            &tx,
            &task.ticket_id,
            "task_rejected",
            json!({ "task_id": task_id, "note": note, "instruction": instruction, "batch_id": batch, "comments": comments.len() }),
        )?;
        tx.commit()?;
        if tickets::get(&conn, &task.ticket_id)?.status == "acceptance" {
            tickets::transition(&mut conn, &task.ticket_id, "developing")?;
        }
        drop(conn);
        self.inner
            .changed(Some(task.ticket_id.clone()), Some(task_id.into()), None);
        if input.rerun {
            self.inner.enqueue_task(task_id, StartOptions::default())?;
        }
        tasks::get(&lock(&self.inner.db), task_id)
    }

    /// 把已通过的子任务合并进项目的目标分支，然后清理 worktree。
    pub fn merge_task(&self, task_id: &str) -> Result<Task> {
        let _merging = self.inner.merging.lock().unwrap_or_else(|e| e.into_inner());
        let (task, ticket, project, st) = self.load(task_id)?;
        if task.status != "accepted" {
            return Err(Error::invalid(format!(
                "子任务处于「{}」，验收通过后才能合并。",
                workflow::task_status_label(&task.status)
            )));
        }
        if crate::store::code_reviews::running_for_task(&lock(&self.inner.db), task_id)? {
            return Err(Error::invalid(
                "交叉审查还在这个子任务的 worktree 里进行，等它结束或停掉后再合并。",
            ));
        }
        if tasks::comparing(&lock(&self.inner.db), &task)? {
            return Err(Error::invalid(
                "这个子任务还在和别的 Agent 对比：先「采用这个结果」，再合并。",
            ));
        }
        workflows::check_gate(&lock(&self.inner.db), &ticket, "before_merge")?;
        let branch = task
            .branch
            .clone()
            .ok_or_else(|| Error::invalid("子任务还没有分支。"))?;
        let repo = PathBuf::from(&project.local_path);
        let current = git::current_branch(&repo)?;
        if current != project.default_branch {
            return Err(Error::invalid(format!(
                "项目目录当前在分支 {current}，而合并目标是 {}。请先在项目目录切换到 {} 再合并。",
                project.default_branch, project.default_branch
            )));
        }
        let worktree = task
            .worktree_path
            .as_ref()
            .map(PathBuf::from)
            .filter(|p| p.exists());
        if let Some(wt) = &worktree {
            // 验收期间在 worktree 里手动改的内容一并带上
            git::commit_all(wt, &format!("tw({}): 验收期间的手动修改", ticket.key))?;
        }
        let message = format!("{}: {}（{}）", ticket.key, ticket.title, task.title);
        let squash = st.merge_mode == "squash";
        let commit = git::merge(&repo, &branch, squash, &message)?;
        let mut cleanup_note = None;
        if let Some(wt) = &worktree {
            if let Err(e) = git::worktree_remove(&repo, wt, true) {
                cleanup_note = Some(format!("worktree 没能删除：{e}"));
            }
        }
        if st.delete_branch_after_merge && cleanup_note.is_none() {
            if let Err(e) = git::delete_branch(&repo, &branch, squash) {
                cleanup_note = Some(format!("分支没能删除：{e}"));
            }
        }
        {
            let mut conn = lock(&self.inner.db);
            tasks::set_merged(&conn, task_id, &commit)?;
            add_timeline(
                &conn,
                &ticket.id,
                "task_merged",
                json!({ "task_id": task_id, "commit": commit, "branch": branch, "note": cleanup_note }),
            )?;
            tasks::refresh_blocked(&conn, &ticket.id)?;
            let statuses: Vec<String> = tasks::list_for_ticket(&conn, &ticket.id)?
                .into_iter()
                .map(|t| t.status)
                .collect();
            if statuses
                .iter()
                .all(|s| matches!(s.as_str(), "merged" | "cancelled"))
            {
                let now = tickets::get(&conn, &ticket.id)?.status;
                if now == "developing" {
                    tickets::transition(&mut conn, &ticket.id, "acceptance")?;
                }
                // 自定义工作流还有环节没过、或者关掉了自动完成：停在验收，等人来
                let ticket = tickets::get(&conn, &ticket.id)?;
                if matches!(now.as_str(), "developing" | "acceptance")
                    && workflows::can_auto_done(&conn, &ticket)?
                {
                    tickets::transition(&mut conn, &ticket.id, "done")?;
                }
            }
        }
        self.inner
            .changed(Some(ticket.id), Some(task_id.into()), None);
        tasks::get(&lock(&self.inner.db), task_id)
    }

    /// 取消子任务：保留分支，删除 worktree（未提交的改动先提交到分支上）。
    pub fn cancel_task(&self, task_id: &str) -> Result<Task> {
        // 校验和改状态在同一次加锁里完成：之后再点"开始"会被拒绝，
        // 不会出现这边删 worktree、那边新一轮的 Agent 正在里面写文件的情况。
        let (task, ticket, project) = {
            let conn = lock(&self.inner.db);
            let task = tasks::get(&conn, task_id)?;
            if matches!(task.status.as_str(), "queued" | "running") {
                return Err(Error::invalid("子任务在排队或运行中，请先停止。"));
            }
            if matches!(task.status.as_str(), "merged" | "cancelled") {
                return Err(Error::invalid("子任务已经结束。"));
            }
            let ticket = tickets::get(&conn, &task.ticket_id)?;
            let project = projects::get(&conn, &task.project_id)?;
            tasks::set_status(&conn, task_id, "cancelled")?;
            (task, ticket, project)
        };
        let removed: Result<()> = (|| {
            if let Some(wt) = task
                .worktree_path
                .as_ref()
                .map(PathBuf::from)
                .filter(|p| p.exists())
            {
                git::commit_all(&wt, &format!("tw({}): 取消前的未提交改动", ticket.key))?;
                git::worktree_remove(Path::new(&project.local_path), &wt, true)?;
            }
            Ok(())
        })();
        if let Err(e) = removed {
            // worktree 没删成：子任务回到原来的状态
            tasks::set_status(&lock(&self.inner.db), task_id, &task.status)?;
            return Err(e);
        }
        {
            let conn = lock(&self.inner.db);
            conn.execute(
                "UPDATE task SET worktree_path = NULL WHERE id = ?1",
                [task_id],
            )?;
            add_timeline(
                &conn,
                &ticket.id,
                "task_cancelled",
                json!({ "task_id": task_id }),
            )?;
            tasks::refresh_blocked(&conn, &ticket.id)?;
        }
        self.inner
            .changed(Some(ticket.id), Some(task_id.into()), None);
        tasks::get(&lock(&self.inner.db), task_id)
    }
}
