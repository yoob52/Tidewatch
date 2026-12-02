//! 一轮运行的方案：Agent、Provider、模型、权限、续接会话与 Prompt。
use super::*;

/// 按 子任务 > 工单 > 项目 > 全局 的顺序取第一个有值的。
pub(super) fn first<'a>(
    candidates: impl IntoIterator<Item = &'a Option<String>>,
) -> Option<String> {
    candidates
        .into_iter()
        .find_map(|c| c.clone().filter(|s| !s.trim().is_empty()))
}

pub(super) fn inherited_provider<'a>(
    conn: &rusqlite::Connection,
    kind: AgentKind,
    candidates: impl IntoIterator<Item = &'a Option<String>>,
) -> Result<Option<providers::Provider>> {
    for id in candidates.into_iter().flatten() {
        if id.trim().is_empty() {
            continue;
        }
        let p = providers::get(conn, id)?;
        if p.config()?.protocol.supports(kind) {
            return Ok(Some(p));
        }
    }
    Ok(None)
}

pub(super) fn last_rejection_note(
    conn: &rusqlite::Connection,
    ticket_id: &str,
    task_id: &str,
) -> Result<Option<String>> {
    use rusqlite::OptionalExtension;
    Ok(conn
        .query_row(
            "SELECT COALESCE(json_extract(payload_json, '$.instruction'), json_extract(payload_json, '$.note'))
                 FROM timeline_event
             WHERE ticket_id = ?1 AND type = 'task_rejected'
               AND json_extract(payload_json, '$.task_id') = ?2
             ORDER BY ts DESC, rowid DESC LIMIT 1",
            [ticket_id, task_id],
            |r| r.get::<_, Option<String>>(0),
        )
        .optional()?
        .flatten())
}

pub(super) fn plan_run(
    conn: &rusqlite::Connection,
    task: &Task,
    ticket: &Ticket,
    opts: &StartOptions,
) -> Result<RunPlan> {
    let project = projects::get(conn, &task.project_id)?;
    let st = settings::get(conn)?;
    let eff = crate::store::workflows::effective(conn, ticket)?;
    let agent = first([&task.agent, &ticket.default_agent, &project.default_agent])
        .unwrap_or(eff.default_agent.clone());
    let kind = AgentKind::parse(&agent)?;
    let provider = match first([&task.provider_id]) {
        Some(id) => {
            let p = providers::get(conn, &id)?;
            // 子任务自己选的 Provider 不配：现在就报，不等排到了才失败
            crate::provider::inject(kind, &p.config()?, None)?;
            Some(p)
        }
        // 继承来的 Provider 是给上一层的 Agent 选的：给不了这个 Agent 就看下一层，都不行用本机登录态
        None => inherited_provider(
            conn,
            kind,
            [
                &ticket.default_provider_id,
                &project.default_provider_id,
                &st.default_provider_id,
            ],
        )?,
    };
    let provider_id = provider.as_ref().map(|p| p.id.clone());
    let model = first([&opts.runtime.model, &task.model])
        .or_else(|| provider.as_ref().and_then(|p| p.default_model.clone()));
    let reasoning_effort = opts.runtime.effort_or(kind, &task.reasoning_effort)?;
    let permission = first([&task.permission_profile]).unwrap_or(eff.default_permission.clone());
    PermissionMode::parse(&permission)?;

    let resume = if opts.fresh_session {
        None
    } else {
        runs::last_session(conn, &task.id, kind.as_str())?
    };
    // 被打回的子任务：没有另给指令时，把最近一次打回意见交给 Agent
    let rejection = if task.status == "changes_requested" {
        last_rejection_note(conn, &task.ticket_id, &task.id)?
    } else {
        None
    };
    let instruction = opts
        .instruction
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .or(rejection.as_deref());
    let ov = crate::prompt::load_overrides(conn)?;
    // 没有会话可续接、但这个子任务已经跑过：新会话要知道上一轮做了什么
    let handoff = if resume.is_none() {
        handoff_from_last_run(conn, task)?
    } else {
        None
    };
    let prompt = match (&opts.prompt_override, &resume, instruction) {
        (Some(p), _, _) if !p.trim().is_empty() => p.clone(),
        (_, Some(_), Some(i)) if opts.auto_fix.is_some() => {
            crate::prompt::test_fix_prompt(&ov, &project, ticket, opts.auto_fix.unwrap_or(1), i)
        }
        (_, Some(_), Some(i)) => crate::prompt::rework_prompt(&ov, &project, ticket, i),
        (_, Some(_), None) => {
            "请从上次停下的地方继续，把任务完成；最后用简短中文总结做了什么。".to_string()
        }
        (_, None, i) => {
            let prd = tickets::current_prd(conn, &ticket.id)?
                .map(|v| v.content_md)
                .unwrap_or_default();
            let api_doc = api_docs_for(conn, task)?;
            let mut p =
                crate::prompt::dev_prompt(&ov, &project, ticket, task, &prd, api_doc.as_deref());
            if let Some(h) = &handoff {
                p.push_str(&format!("\n## 上一轮的情况\n{}\n", h.summary_md));
            }
            if let Some(i) = i {
                p.push_str(&format!("\n## 补充说明\n{i}\n"));
            }
            p
        }
    };
    // 续接的会话只见过它开始时的正文。Bug 工单在开发 / 验收中还能改正文（比如换了截图），
    // 这之后改过的话把现行版本附上，否则 Agent 会照着旧的做
    let custom = opts
        .prompt_override
        .as_deref()
        .is_some_and(|p| !p.trim().is_empty());
    let prompt = match (&resume, prd_changed_since_last_run(conn, task)?) {
        (Some(_), Some(prd)) if !custom => format!(
            "{prompt}\n\n## 工单正文已更新\n上一轮之后工单正文有改动，下面是现行版本（v{}），以它为准：\n\n{}\n",
            prd.version, prd.content_md
        ),
        _ => prompt,
    };
    Ok(RunPlan {
        agent: kind.as_str().into(),
        provider_id,
        model,
        reasoning_effort,
        permission,
        resume,
        prompt,
        handoff,
    })
}

/// 这个子任务上一轮开始之后，工单正文有没有出新版本；有就返回现行版本。
pub(super) fn prd_changed_since_last_run(
    conn: &rusqlite::Connection,
    task: &Task,
) -> Result<Option<tickets::PrdVersion>> {
    let last: Option<String> = conn.query_row(
        "SELECT MAX(started_at) FROM run WHERE task_id = ?1",
        [&task.id],
        |r| r.get(0),
    )?;
    let Some(last) = last else {
        return Ok(None);
    };
    Ok(tickets::current_prd(conn, &task.ticket_id)?.filter(|v| v.created_at > last))
}

/// 上一轮运行的摘要，给接手的新会话看。
pub(super) fn handoff_from_last_run(
    conn: &rusqlite::Connection,
    task: &Task,
) -> Result<Option<Handoff>> {
    let Some(last) = runs::list_for_task(conn, &task.id)?
        .into_iter()
        .rfind(|r| r.agent_finished_at.is_some())
    else {
        return Ok(None);
    };
    let mut md = format!(
        "这个子任务之前已经运行过（第 {} 轮，Agent：{}，结果：{}），当前 worktree 里保留着之前已提交的改动。\n请先用 `git log` 和 `git status` 了解现状，在此基础上继续，不要从头重做。\n",
        last.number, last.agent, last.status
    );
    if let Some(summary) = last.summary.as_deref().filter(|s| !s.trim().is_empty()) {
        md.push_str("\n上一轮结束时的总结：\n");
        for line in summary.trim().lines() {
            md.push_str(&format!("> {line}\n"));
        }
    }
    if !last.diff_stat.is_empty() {
        let files: Vec<&str> = last.diff_stat.iter().map(|f| f.path.as_str()).collect();
        md.push_str(&format!("\n已经改动的文件：{}\n", files.join("、")));
    }
    Ok(Some(Handoff {
        from_run_id: last.id,
        summary_md: md,
    }))
}

/// 这个子任务按现在的配置会以 full_auto 运行：每次开始都要用户确认，不能由系统自动入队。
pub(crate) fn needs_confirmation(task: &Task, default_permission: &str) -> bool {
    first([&task.permission_profile])
        .as_deref()
        .unwrap_or(default_permission)
        == "full_auto"
}

pub(super) const MAX_API_DOC_BYTES: usize = 60 * 1024;

/// 依赖的子任务产出的接口文档全文（前端子任务的 Prompt 用）。文档还在对方的 worktree 里就读文件，
/// 否则从含有它的提交里取。读的都是本地小文件，所以允许在持有数据库锁时做。
pub(super) fn api_docs_for(conn: &rusqlite::Connection, task: &Task) -> Result<Option<String>> {
    let mut out = String::new();
    for dep_id in &task.depends_on {
        let Some(a) = tasks::artifact(conn, dep_id, "api_doc")? else {
            continue;
        };
        let dep = tasks::get(conn, dep_id)?;
        let from_worktree = dep
            .worktree_path
            .as_deref()
            .and_then(|w| std::fs::read_to_string(Path::new(w).join(&a.path)).ok());
        let text = match (from_worktree, &a.commit_sha) {
            (Some(t), _) => Some(t),
            (None, Some(commit)) => {
                let repo = projects::get(conn, &dep.project_id)?.local_path;
                git::git(Path::new(&repo), &["show", &format!("{commit}:{}", a.path)]).ok()
            }
            (None, None) => None,
        };
        let Some(mut text) = text.filter(|t| !t.trim().is_empty()) else {
            continue;
        };
        if text.len() > MAX_API_DOC_BYTES {
            let mut cut = MAX_API_DOC_BYTES;
            while !text.is_char_boundary(cut) {
                cut -= 1;
            }
            text.truncate(cut);
            text.push_str("\n\n（文档太长，后面的部分省略了）\n");
        }
        out.push_str(&format!(
            "来自后端子任务「{}」（`{}`）：\n\n{}\n",
            dep.title,
            a.path,
            text.trim()
        ));
    }
    Ok(Some(out).filter(|o| !o.is_empty()))
}

/// worktree 与分支的名字：`<工单编号>-<类型>`，同一工单下同类型的第二个起加序号。
pub(super) fn workspace_name(ticket_key: &str, task: &Task, siblings: &[Task]) -> String {
    let index = siblings
        .iter()
        .filter(|t| t.kind == task.kind)
        .position(|t| t.id == task.id)
        .unwrap_or(0);
    if index == 0 {
        format!("{ticket_key}-{}", task.kind)
    } else {
        format!("{ticket_key}-{}-{}", task.kind, index + 1)
    }
}

/// 目录名里只留 ASCII 字母数字和 `-_`，避免路径问题；全被替换掉时退回 id 尾部。
pub(super) fn slug(name: &str, id: &str) -> String {
    let s: String = name
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '-' || c == '_' {
                c
            } else {
                '-'
            }
        })
        .collect();
    let s = s.trim_matches('-').to_string();
    if s.is_empty() {
        id.chars()
            .rev()
            .take(8)
            .collect::<String>()
            .chars()
            .rev()
            .collect::<String>()
            .to_lowercase()
    } else {
        s
    }
}
