// 设置：备份与导出、运行日志保留和一键清理
import { open } from '@tauri-apps/plugin-dialog';
import { useEffect, useState } from 'react';
import { api, type BackupFile, type CleanupReport, type Settings } from '../../lib/api';
import { tr } from '../../lib/i18n';
import { useUi } from '../../lib/ui';

const RETENTION_DAYS = [0, 7, 14, 30, 60, 90, 180];

export function fmtBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(0)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / 1024 / 1024).toFixed(1)} MB`;
  return `${(n / 1024 / 1024 / 1024).toFixed(2)} GB`;
}

export function cleanupText(r: CleanupReport): string {
  const head = r.dry_run ? tr('可清理：') : tr('已清理：');
  return (
    head +
    tr('{0} 个日志文件（{1}）、{2} 个 worktree', r.logs_removed, fmtBytes(r.log_bytes_freed), r.worktrees_removed.length) +
    (r.worktrees_skipped.length ? tr('；跳过 {0} 个', r.worktrees_skipped.length) : '')
  );
}

export function StorageSection({ settings, save }: { settings: Settings; save: (patch: Partial<Settings>) => Promise<void> }) {
  const ui = useUi();
  const [backups, setBackups] = useState<BackupFile[]>([]);
  const [report, setReport] = useState<CleanupReport | null>(null);
  const [cleaning, setCleaning] = useState(false);

  useEffect(() => {
    api.backupList().then(setBackups, () => undefined);
  }, []);

  const backupNow = async () => {
    const list = await ui.attempt(api.backupNow(), tr('已备份数据库'));
    if (list) setBackups(list);
  };
  const exportAll = async () => {
    const dir = await open({ directory: true, multiple: false, title: tr('选择导出到哪个目录') });
    if (typeof dir !== 'string') return;
    const done = await ui.attempt(api.exportTickets(dir));
    if (!done) return;
    ui.toast(
      tr('已导出 {0} 个工单、{1} 个附件到 {2}', done.tickets, done.attachments, done.dir) +
        (done.missing.length ? tr('；{0} 个附件的文件已经不在，没有导出', done.missing.length) : ''),
    );
  };
  const cleanup = async () => {
    setCleaning(true);
    try {
      const preview = await ui.attempt(api.maintenanceCleanup({ dry_run: true }));
      if (!preview) return;
      setReport(preview);
      if (!preview.logs_removed && !preview.worktrees_removed.length) {
        ui.toast(tr('没有需要清理的内容'));
        return;
      }
      if (!(await ui.confirm(tr('清理存储？'), cleanupText(preview), tr('清理'), true))) return;
      const done = await ui.attempt(api.maintenanceCleanup());
      if (!done) return;
      setReport(done);
      ui.toast(cleanupText(done));
    } finally {
      setCleaning(false);
    }
  };

  return (
      <div className="card">
        <div className="srow">
          <div>
            <b>{tr('数据库备份')}</b>
            <p>{tr('每天自动备份一次，保留最近 7 份。密钥存在系统凭据管理器里，不在数据库中，备份不含密钥。')}</p>
            {backups.length ? (
              <p className="mono">
                {tr('最近一份：')}{backups[0].name}{tr('（')}{(backups[0].bytes / 1024).toFixed(0)} {tr('KB），共')} {backups.length} {tr('份')}
              </p>
            ) : (
              <p>{tr('还没有备份。')}</p>
            )}
            {backups[0] && <p className="mono">{backups[0].path.slice(0, -backups[0].name.length)}</p>}
          </div>
          <div className="sctl">
            <button className="btn sm" onClick={() => void backupNow()}>
              {tr('立即备份')}
            </button>
          </div>
        </div>
        <div className="srow">
          <div>
            <b>{tr('导出工单')}</b>
            <p>{tr('把全部工单导出成 Markdown 归档：每个工单一个文件夹（工单、各版本 PRD、附件），另带一份数据库快照。')}</p>
          </div>
          <div className="sctl">
            <button className="btn sm" onClick={() => void exportAll()}>
              {tr('导出…')}
            </button>
          </div>
        </div>
          <div className="srow">
          <div>
            <b>{tr('运行日志保留')}</b>
            <p>{tr('超过天数的原始运行日志在启动时和一键清理时删除；运行记录和用量统计不受影响。')}</p>
          </div>
          <div className="sctl">
            <select
              className="input"
              value={settings.log_retention_days}
              onChange={(e) => void save({ log_retention_days: Number(e.target.value) })}
              aria-label={tr('运行日志保留')}
            >
              {RETENTION_DAYS.map((n) => (
                <option key={n} value={n}>
                  {n ? tr('{0} 天', n) : tr('一直保留')}
                </option>
              ))}
            </select>
          </div>
        </div>
        <div className="srow">
          <div>
            <b>{tr('一键清理')}</b>
            <p>{tr('删掉超过保留天数的运行日志，回收已合并 / 已取消子任务和孤儿的 worktree。有未提交改动的 worktree 会跳过。')}</p>
            {report && <p className="mono">{cleanupText(report)}</p>}
            {report?.worktrees_skipped.map((w) => (
              <p key={w.path} className="mono">
                {tr('跳过 {0}：{1}', w.path, w.reason)}
              </p>
            ))}
          </div>
          <div className="sctl">
            <button className="btn sm" disabled={cleaning} onClick={() => void cleanup()}>
              {cleaning ? tr('清理中…') : tr('清理…')}
            </button>
          </div>
        </div>
      </div>
  );
}
