//! 存储清理：按保留天数删旧的原始运行日志，回收已合并 / 已取消子任务留下的 worktree
//! 和不再属于任何子任务的孤儿 worktree。
use super::*;
use std::collections::HashSet;
use std::time::SystemTime;

/// 刚建出来、还没来得及记到子任务上的 worktree 不算孤儿：这么新的不动。
const ORPHAN_MIN_AGE: Duration = Duration::from_secs(60 * 60);

#[derive(Debug, Clone, Deserialize)]
#[serde(default)]
pub struct CleanupOptions {
    /// 删除超过保留天数的原始运行日志（`logs/` 下的文件）。
    pub logs: bool,
    /// 回收已合并 / 已取消子任务的 worktree 和孤儿 worktree。
    pub worktrees: bool,
    /// 覆盖设置里的日志保留天数；为空用设置。
    pub retention_days: Option<u32>,
    /// 只统计会清理什么，不真删。
    pub dry_run: bool,
}

impl Default for CleanupOptions {
    fn default() -> Self {
        CleanupOptions {
            logs: true,
            worktrees: true,
            retention_days: None,
            dry_run: false,
        }
    }
}

#[derive(Debug, Clone, Default, PartialEq, Serialize)]
pub struct CleanupReport {
    pub dry_run: bool,
    /// 实际使用的日志保留天数；0 表示不按天数删日志。
    pub retention_days: u32,
    pub logs_removed: usize,
    pub log_bytes_freed: u64,
    pub worktrees_removed: Vec<String>,
    pub worktrees_skipped: Vec<SkippedWorktree>,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct SkippedWorktree {
    pub path: String,
    pub reason: String,
}

impl Engine {
    /// 一键清理。worktree 只用不带 `--force` 的 `git worktree remove`：有未提交改动的会被跳过。
    pub fn cleanup(&self, opts: &CleanupOptions) -> Result<CleanupReport> {
        let days = match opts.retention_days {
            Some(d) => d,
            None => settings::get(&lock(&self.inner.db))?.log_retention_days,
        };
        let mut report = CleanupReport {
            dry_run: opts.dry_run,
            retention_days: days,
            ..Default::default()
        };
        if opts.logs && days > 0 {
            self.inner.cleanup_logs(days, opts.dry_run, &mut report)?;
        }
        if opts.worktrees {
            let _merging = self.inner.merging.lock().unwrap_or_else(|e| e.into_inner());
            self.inner.cleanup_worktrees(opts.dry_run, &mut report)?;
        }
        Ok(report)
    }
}

impl Inner {
    /// 启动时按设置的保留天数删一次旧日志。
    pub(super) fn apply_log_retention(&self) -> Result<()> {
        let days = settings::get(&lock(&self.db))?.log_retention_days;
        if days > 0 {
            self.cleanup_logs(days, false, &mut CleanupReport::default())?;
        }
        Ok(())
    }

    fn cleanup_logs(&self, days: u32, dry_run: bool, report: &mut CleanupReport) -> Result<()> {
        let logs = self.cfg.data_dir.join("logs");
        let Ok(entries) = std::fs::read_dir(&logs) else {
            return Ok(());
        };
        let active: Vec<String> = {
            let conn = lock(&self.db);
            let mut st = conn.prepare("SELECT id, status FROM run")?;
            let rows = st
                .query_map([], |r| {
                    Ok((r.get::<_, String>(0)?, r.get::<_, Option<String>>(1)?))
                })?
                .collect::<rusqlite::Result<Vec<_>>>()?;
            rows.into_iter()
                .filter(|(_, s)| s.as_deref().is_some_and(|s| runs::ACTIVE.contains(&s)))
                .map(|(id, _)| id)
                .collect()
        };
        let cutoff = SystemTime::now()
            .checked_sub(Duration::from_secs(u64::from(days) * 24 * 60 * 60))
            .unwrap_or(SystemTime::UNIX_EPOCH);
        let mut removed = vec![];
        for entry in entries.flatten() {
            let name = entry.file_name().to_string_lossy().into_owned();
            if active.iter().any(|id| name.starts_with(id.as_str())) {
                continue;
            }
            let Ok(meta) = entry.metadata() else { continue };
            if meta.modified().map_or(true, |m| m > cutoff) {
                continue;
            }
            let path = entry.path();
            let size = if meta.is_dir() {
                dir_size(&path)
            } else {
                meta.len()
            };
            if !dry_run {
                let res = if meta.is_dir() {
                    std::fs::remove_dir_all(&path)
                } else {
                    std::fs::remove_file(&path)
                };
                if res.is_err() {
                    continue;
                }
                removed.push(path.display().to_string());
            }
            report.logs_removed += 1;
            report.log_bytes_freed += size;
        }
        if !removed.is_empty() {
            let conn = lock(&self.db);
            for p in &removed {
                conn.execute(
                    "UPDATE run SET raw_log_path = NULL WHERE raw_log_path = ?1",
                    [p],
                )?;
            }
        }
        Ok(())
    }

    fn cleanup_worktrees(&self, dry_run: bool, report: &mut CleanupReport) -> Result<()> {
        let (root, projects, rows) = {
            let conn = lock(&self.db);
            let root = settings::get(&conn)?
                .workspace(&self.cfg.data_dir)
                .join("worktrees");
            let mut st = conn.prepare(
                "SELECT id, status, worktree_path, project_id FROM task WHERE worktree_path IS NOT NULL",
            )?;
            let rows = st
                .query_map([], |r| {
                    Ok((
                        r.get::<_, String>(0)?,
                        r.get::<_, String>(1)?,
                        r.get::<_, String>(2)?,
                        r.get::<_, String>(3)?,
                    ))
                })?
                .collect::<rusqlite::Result<Vec<_>>>()?;
            (root, projects::list(&conn)?, rows)
        };
        let repo_of = |project_id: &str| {
            projects
                .iter()
                .find(|p| p.id == project_id)
                .map(|p| PathBuf::from(&p.local_path))
        };
        let mut referenced = HashSet::new();
        for (task_id, status, path, project_id) in &rows {
            let finished = matches!(status.as_str(), "merged" | "cancelled");
            let p = PathBuf::from(path);
            referenced.insert(crate::util::canonical(&p).unwrap_or_else(|_| p.clone()));
            if !finished {
                continue;
            }
            if p.exists() {
                let Some(repo) = repo_of(project_id) else {
                    report.worktrees_skipped.push(SkippedWorktree {
                        path: path.clone(),
                        reason: "所属项目已经删除".into(),
                    });
                    continue;
                };
                if let Err(reason) = remove_clean_worktree(&repo, &p, dry_run) {
                    report.worktrees_skipped.push(SkippedWorktree {
                        path: path.clone(),
                        reason,
                    });
                    continue;
                }
                report.worktrees_removed.push(path.clone());
            }
            if !dry_run {
                lock(&self.db).execute(
                    "UPDATE task SET worktree_path = NULL WHERE id = ?1 AND status IN ('merged', 'cancelled')",
                    [task_id],
                )?;
            }
        }
        let Ok(root) = crate::util::canonical(&root) else {
            return Ok(());
        };
        for project in &projects {
            let repo = PathBuf::from(&project.local_path);
            if !repo.exists() {
                continue;
            }
            if !dry_run {
                let _ = git::git(&repo, &["worktree", "prune"]);
            }
            let Ok(list) = git::worktree_list(&repo) else {
                continue;
            };
            for w in list.into_iter().skip(1) {
                let Ok(p) = crate::util::canonical(&w.path) else {
                    continue;
                };
                if !p.starts_with(&root) || referenced.contains(&p) {
                    continue;
                }
                let display = p.display().to_string();
                let young = std::fs::metadata(&p)
                    .and_then(|m| m.modified())
                    .map_or(true, |m| m.elapsed().map_or(true, |a| a < ORPHAN_MIN_AGE));
                if young {
                    report.worktrees_skipped.push(SkippedWorktree {
                        path: display,
                        reason: "刚创建不久，可能正在使用".into(),
                    });
                    continue;
                }
                match remove_clean_worktree(&repo, &p, dry_run) {
                    Ok(()) => report.worktrees_removed.push(display),
                    Err(reason) => report.worktrees_skipped.push(SkippedWorktree {
                        path: display,
                        reason,
                    }),
                }
            }
        }
        Ok(())
    }
}

/// 只删干净的 worktree；有未提交改动或 git 拒绝时返回原因。
fn remove_clean_worktree(
    repo: &Path,
    path: &Path,
    dry_run: bool,
) -> std::result::Result<(), String> {
    match git::is_dirty(path) {
        Ok(false) => {}
        Ok(true) => return Err("有未提交的改动".into()),
        Err(e) => return Err(e.to_string()),
    }
    if dry_run {
        return Ok(());
    }
    git::worktree_remove(repo, path, false).map_err(|e| e.to_string())
}

fn dir_size(path: &Path) -> u64 {
    std::fs::read_dir(path)
        .map(|it| {
            it.flatten()
                .map(|e| match e.metadata() {
                    Ok(m) if m.is_dir() => dir_size(&e.path()),
                    Ok(m) => m.len(),
                    Err(_) => 0,
                })
                .sum()
        })
        .unwrap_or(0)
}
