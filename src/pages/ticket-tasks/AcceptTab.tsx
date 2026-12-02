import { tr } from '../../lib/i18n';
import { Fragment, useEffect, useMemo, useState } from 'react';
import { api, type CodeFinding, type InlineComment, type RunDetail, type TaskDiff } from '../../lib/api';
import { useData } from '../../lib/data';
import { useStartTask } from '../../lib/start';
import { Icon } from '../../lib/Icon';
import { AGENTS, Empty, Inline, KindStamp, TaskStatusTag, fmtCost, fmtDur, runSeconds, useUi } from '../../lib/ui';
import type { TabProps } from '../Ticket';
import { compareGroup } from './Compare';
import { parsePatch } from '../../lib/patch';

export function AcceptTab({ d, reload }: TabProps) {
  const ui = useUi();
  const data = useData();
  const start = useStartTask(reload);
  const t = d.ticket;
  const viewable = d.tasks.filter((k) => ['review', 'accepted', 'merged'].includes(k.status));
  const [sel, setSel] = useState<string | null>(null);
  const task = viewable.find((k) => k.id === sel) ?? viewable.find((k) => k.status === 'review') ?? viewable[0];
  const [diff, setDiff] = useState<TaskDiff | null>(null);
  const [diffError, setDiffError] = useState<string | null>(null);
  const [run, setRun] = useState<RunDetail | null>(null);
  const [file, setFile] = useState<string | null>(null);
  const [checked, setChecked] = useState<Record<string, boolean>>({});
  // 还没随打回发出去的行内评论，按子任务存
  const [drafts, setDrafts] = useState<Record<string, InlineComment[]>>({});
  const last = task ? d.runs.filter((r) => r.task_id === task.id).pop() : undefined;

  useEffect(() => {
    setDiff(null);
    setDiffError(null);
    setRun(null);
    if (!task) return;
    let stale = false;
    api.taskDiff(task.id).then(
      (v) => !stale && setDiff(v),
      (e) => !stale && setDiffError(String(e)),
    );
    if (last) api.runGet(last.id, Number.MAX_SAFE_INTEGER).then((v) => !stale && setRun(v), () => undefined);
    return () => {
      stale = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [task?.id, task?.status, last?.id, last?.status]);

  const files = useMemo(() => (diff ? parsePatch(diff.patch) : []), [diff]);

  if (!task)
    return (
      <div className="page">
        <div className="card">
          <Empty icon="check" title={tr('还没有可验收的改动')} body={tr('子任务跑完后，这里会出现 Diff、检查结果和 Agent 总结。')}>
            <a className="btn" href={`#/ticket/${t.key}/tasks`}>
              {tr('查看子任务')}
            </a>
          </Empty>
        </div>
      </div>
    );

  const shown = files.find((f) => f.path === file) ?? files[0];
  const criteria = task.acceptance_criteria.length ? task.acceptance_criteria : t.acceptance_criteria;
  const unchecked = criteria.filter((_, i) => !checked[`${task.id}:${i}`]).length;
  const add = diff?.files.reduce((n, f) => n + f.added, 0) ?? 0;
  const del = diff?.files.reduce((n, f) => n + f.removed, 0) ?? 0;
  const refresh = () => Promise.all([reload(), data.reload()]);

  const pass = async () => {
    if (unchecked) {
      ui.toast(tr('还有 {0} 条验收标准未确认', unchecked));
      return;
    }
    const failed = run?.reports.filter((r) => r.exit_code !== 0) ?? [];
    const body = failed.length
      ? tr('注意：{0} 没有通过。通过后还需要点「合并」才会进入主分支。', failed.map((r) => r.command).join(tr('、')))
      : tr('子任务标记为已通过。之后点「合并」才会进入主分支。');
    if (!(await ui.confirm(tr('通过这个子任务'), body, tr('通过')))) return;
    if (await ui.attempt(api.taskAccept(task.id), tr('已通过'))) await refresh();
  };

  const rivals = compareGroup(d.tasks, task).filter((x) => x.id !== task.id);
  const adopt = async () => {
    if (
      !(await ui.confirm(
        tr('采用这个结果'),
        tr('其余 {0} 个候选会取消：worktree 删掉，分支留着。依赖它们的子任务改为依赖这一个。之后照常通过、合并。', rivals.length),
        tr('采用'),
      ))
    )
      return;
    if (await ui.attempt(api.taskAdopt(task.id), tr('已采用，其余候选已取消'))) await refresh();
  };

  const comments = drafts[task.id] ?? [];
  const canComment = ['review', 'accepted'].includes(task.status);
  const addComment = async (path: string, line: number) => {
    const body = await ui.prompt(tr('行内评论'), tr('{0} 第 {1} 行。评论会在打回时一起交给 Agent。', path, line), tr('这一行要怎么改'), tr('添加'), true);
    if (body) setDrafts((x) => ({ ...x, [task.id]: [...(x[task.id] ?? []), { file_path: path, line, body }] }));
  };
  const removeComment = (c: InlineComment) => setDrafts((x) => ({ ...x, [task.id]: (x[task.id] ?? []).filter((y) => y !== c) }));

  const reject = async (initial?: string) => {
    const note = await ui.prompt(
      tr('打回子任务'),
      comments.length ? tr('会带上 {0} 条行内评论。意见交给 Agent，优先续接原会话返工。', comments.length) : tr('意见会交给 Agent，优先续接原会话返工。也可以先在 Diff 的行号旁加行内评论。'),
      comments.length ? tr('总体意见（可选）') : tr('写明需要修改的地方'),
      tr('打回并开始返工'),
      comments.length === 0,
      initial,
    );
    if (note === null) return;
    const rejected = await ui.attempt(api.taskReject(task.id, { note, comments }));
    if (!rejected) return;
    setDrafts((x) => ({ ...x, [task.id]: [] }));
    await start(rejected);
    await refresh();
  };

  // AI 交叉审查：最新的一次；之后又跑过开发就算过期
  const cr = d.code_reviews.find((c) => c.task_id === task.id);
  const crStale = !!cr && cr.status === 'done' && !!last?.end_commit && !!cr.head_commit && cr.head_commit !== last.end_commit;
  const crossReview = async (agent?: string) => {
    if (await ui.attempt(api.codeReviewStart(task.id, agent), tr('已发起交叉审查，结果出来后显示在这里'))) await refresh();
  };
  const findingsNote = (list: CodeFinding[]) =>
    list
      .map((f, i) => {
        const at = f.file ? tr('（{0}{1}）', f.file, f.line ? `:${f.line}` : '') : '';
        return `${i + 1}. ${f.title}${at}${f.detail && f.detail !== f.title ? `\n   ${f.detail}` : ''}${f.suggestion ? tr('\n   建议：{0}', f.suggestion) : ''}`;
      })
      .join('\n');

  const push = async () => {
    if (!(await ui.confirm(tr('推送分支到远程'), tr('把分支 {0} 推到项目仓库的远程。观澜不会自己推送，只有你点了才推；不会强推。', task.branch), tr('推送')))) return;
    if (await ui.attempt(api.taskPush(task.id), tr('已推送到远程'))) await refresh();
  };
  const openPr = async () => {
    const draft = await ui.attempt(api.taskPrDraft(task.id));
    if (!draft) return;
    const title = await ui.prompt(
      tr('开 Pull Request'),
      tr('用 GitHub CLI（gh pr create）给分支 {0} 开 PR；分支还没推到远程的话会先推送。正文按工单、Agent 总结和检查结果自动生成，开好后可以在 GitHub 上改。', task.branch),
      tr('PR 标题'),
      tr('推送并开 PR'),
      true,
      draft.title,
    );
    if (!title) return;
    const done = await ui.attempt(api.taskPrCreate(task.id, { ...draft, title }));
    if (done) {
      ui.toast(tr('PR 已创建：{0}', done.pr_url));
      await refresh();
    }
  };

  const merge = async () => {
    if (!(await ui.confirm(tr('合并到主分支'), tr('把这个子任务的分支合并进项目的默认分支，然后清理 worktree。不会推送到远程。'), tr('合并')))) return;
    if (await ui.attempt(api.taskMerge(task.id), tr('已合并，worktree 已清理'))) await refresh();
  };

  return (
    <div className="acc">
      <div className="acc-bar">
        <div className="seg">
          {viewable.map((k) => (
            <button key={k.id} className={k.id === task.id ? 'on' : ''} onClick={() => setSel(k.id)}>
              <span style={{ marginRight: 6, display: 'inline-grid' }}>
                <KindStamp kind={k.kind} />
              </span>
              {k.title.slice(0, 16)}
            </button>
          ))}
        </div>
        <TaskStatusTag status={task.status} />
        <span className="mono dim">
          {diff?.files.length ?? 0} {tr('个文件')} <span style={{ color: 'var(--moss)' }}>+{add}</span>{' '}
          <span style={{ color: 'var(--cinnabar)' }}>−{del}</span>
        </span>
        <span className="grow" />
        {task.status === 'review' && (
          <>
            <button className="btn danger sm" onClick={() => void reject()}>
              <Icon name="undo" size={13} />
              {tr('打回')}{comments.length ? tr('（{0} 条评论）', comments.length) : ''}
            </button>
            {rivals.length > 0 ? (
              <button className="btn primary sm" onClick={() => void adopt()} title={tr('这个子任务还在和别的 Agent 对比，采用之后才能通过')}>
                <Icon name="check" size={13} />
                {tr('采用这个结果')}
              </button>
            ) : (
              <button className="btn primary sm" onClick={() => void pass()}>
                <Icon name="check" size={13} />
                {tr('通过')}
              </button>
            )}
          </>
        )}
        {task.status === 'accepted' && (
          <>
            <button className="btn sm" onClick={() => void reject()}>
              <Icon name="undo" size={13} />
              {tr('打回')}{comments.length ? tr('（{0} 条评论）', comments.length) : ''}
            </button>
            <button className="btn primary sm" onClick={() => void merge()}>
              <Icon name="merge" size={13} />
              {tr('合并')}
            </button>
          </>
        )}
        {task.status === 'merged' && (
          <span className="tag moss">
            <Icon name="check" size={11} />
            {tr('已合并')} {task.merged_commit?.slice(0, 8)}
          </span>
        )}
      </div>
      <div className="acc-cols">
        <nav className="ftree">
          <div className="ftree-h">{tr('改动文件')}</div>
          {files.map((f) => {
            const parts = f.path.split('/');
            const stat = diff?.files.find((x) => x.path === f.path);
            return (
              <a key={f.path} className={f === shown ? 'on' : ''} title={f.path} onClick={() => setFile(f.path)}>
                <span className={`fs ${f.status}`}>{f.status}</span>
                <span className="grow ell">
                  <b>{parts.pop()}</b>
                  <small>{parts.slice(-2).join('/')}</small>
                </span>
                <span className="mono dim">
                  {stat?.added ? `+${stat.added}` : ''}
                  {stat?.removed ? ` −${stat.removed}` : ''}
                </span>
              </a>
            );
          })}
        </nav>
        <section className="diff">
          <div className="diff-h">
            <span className="mono">
              <b>{shown?.path ?? '—'}</b>
            </span>
            <span className="grow" />
            <span className="dim">{diff?.truncated ? tr('Diff 太大，只显示了前一部分') : tr('并排对比')}</span>
          </div>
          <div className="diff-b">
            {diffError ? (
              <Empty icon="alert" title={tr('读不到 Diff')} body={diffError} />
            ) : !diff ? (
              <p className="dim" style={{ padding: 16 }}>
                {tr('读取中…')}
              </p>
            ) : !shown ? (
              <Empty icon="file" title={tr('这个子任务没有改动文件')} />
            ) : (
              <table>
                <tbody>
                  {shown.rows.map(([ol, nl, kind, text], i) =>
                    kind === 'hunk' ? (
                      <tr key={i}>
                        <td className="ln" />
                        <td className="code l dim" colSpan={3}>
                          {text}
                        </td>
                      </tr>
                    ) : (
                      <Fragment key={i}>
                        <tr className={kind === 'ctx' ? '' : kind}>
                          <td className="ln">{ol ?? ''}</td>
                          <td className="code l">{kind === 'add' ? '' : text}</td>
                          <td className="ln">{nl ?? ''}</td>
                          <td className="code r">
                            {kind === 'del' ? '' : text}
                            {nl != null && canComment && (
                              <button className="addc" title={tr('添加行内评论')} aria-label={tr('在第 {0} 行添加评论', nl)} onClick={() => void addComment(shown.path, nl)}>
                                <Icon name="plus" size={11} />
                              </button>
                            )}
                          </td>
                        </tr>
                        {nl != null &&
                          comments
                            .filter((c) => c.file_path === shown.path && c.line === nl)
                            .map((c, n) => (
                              <tr key={n} className="cmt">
                                <td colSpan={2} />
                                <td colSpan={2}>
                                  <div className="cbox">
                                    <Icon name="msg" size={13} />
                                    <div className="grow">
                                      <b>{tr('你')}</b> {tr('· 第')} {c.line} {tr('行')}
                                      <p>{c.body}</p>
                                    </div>
                                    <button className="btn ghost sm" onClick={() => removeComment(c)}>
                                      {tr('删除')}
                                    </button>
                                  </div>
                                </td>
                              </tr>
                            ))}
                      </Fragment>
                    ),
                  )}
                </tbody>
              </table>
            )}
          </div>
        </section>
        <aside className="acc-side">
          <div className="sec-title">
            {tr('验收标准')}
            <small>
              {criteria.length - unchecked} / {criteria.length} {tr('已确认')}
            </small>
          </div>
          {criteria.length ? (
            <ul className="ac">
              {criteria.map((c, i) => {
                const k = `${task.id}:${i}`;
                return (
                  <li key={k} onClick={() => task.status === 'review' && setChecked((x) => ({ ...x, [k]: !x[k] }))}>
                    <span className={`check ${checked[k] || task.status !== 'review' ? 'on' : ''}`}>
                      <Icon name="check" size={11} />
                    </span>
                    {c}
                  </li>
                );
              })}
            </ul>
          ) : (
            <p className="dim">{tr('这张工单没有写验收标准。')}</p>
          )}
          <div className="sec-title" style={{ marginTop: 18 }}>
            {tr('自动检查')}
          </div>
          <div className="tests">
            {run?.reports.length ? (
              run.reports.map((r) => (
                <div key={r.id}>
                  <span className={`tag ${r.exit_code === 0 ? 'moss' : 'cin'}`}>
                    <Icon name={r.exit_code === 0 ? 'check' : 'x'} size={11} />
                    {r.exit_code === 0 ? tr('通过') : r.exit_code == null ? tr('超时') : tr('退出码 {0}', r.exit_code)}
                  </span>
                  <span className="mono ell">{r.command}</span>
                  <span className="dim">{fmtDur(r.duration_ms / 1000)}</span>
                </div>
              ))
            ) : (
              <p className="dim">{tr('这次运行没有执行检查命令（项目没有配置，或在设置里关掉了）。')}</p>
            )}
          </div>
          <div className="sec-title" style={{ marginTop: 18 }}>
            {tr('AI 交叉审查')}
            {cr && cr.status !== 'running' && <small>{AGENTS[cr.agent]?.name ?? cr.agent}{cr.model ? ` · ${cr.model}` : ''}</small>}
          </div>
          <div className="xrev">
            {!cr ? (
              <p className="dim">{tr('让另一个 Agent 只读地看一遍这份 Diff，列出它发现的问题。只供参考，不影响验收。')}</p>
            ) : cr.status === 'running' ? (
              <p className="dim">
                <Icon name="spark" size={12} /> {AGENTS[cr.agent]?.name ?? cr.agent} {tr('正在审查…')}{' '}
                <a className="lnk" href={`#/runs/${cr.run_id}`}>
                  {tr('看实时日志')}
                </a>
              </p>
            ) : cr.status === 'failed' ? (
              <p style={{ color: 'var(--cinnabar)' }}>
                {tr('审查没有完成：')}{cr.error}{' '}
                <a className="lnk" href={`#/runs/${cr.run_id}`}>
                  {tr('看日志')}
                </a>
              </p>
            ) : (
              <>
                {crStale && <p className="tag amber">{tr('审查之后又有新的改动，结果可能已经过期')}</p>}
                {cr.summary && <p className="sum">{cr.summary}</p>}
                {cr.findings.length === 0 ? (
                  <p className="tag moss">
                    <Icon name="check" size={11} />
                    {tr('没有发现问题')}
                  </p>
                ) : (
                  <ul className="xrev-list">
                    {cr.findings.map((f, i) => (
                      <li key={i} className={`s-${f.severity}`}>
                        <div>
                          <span className={`tag ${f.severity === 'blocker' ? 'cin' : f.severity === 'major' ? 'amber' : 'line'}`}>
                            {{ blocker: tr('阻塞'), major: tr('重要'), minor: tr('次要') }[f.severity]}
                          </span>{' '}
                          <b>{f.title}</b>
                        </div>
                        {f.file && (
                          <a className="lnk mono" title={tr('在 Diff 里打开这个文件')} onClick={() => setFile(f.file)}>
                            {f.file}
                            {f.line ? `:${f.line}` : ''}
                          </a>
                        )}
                        {f.detail && f.detail !== f.title && <p>{f.detail}</p>}
                        {f.suggestion && <p className="dim">{tr('建议：')}{f.suggestion}</p>}
                      </li>
                    ))}
                  </ul>
                )}
              </>
            )}
            {cr?.status !== 'running' && ['review', 'accepted'].includes(task.status) && (
              <div style={{ display: 'flex', gap: 8, marginTop: 8, flexWrap: 'wrap' }}>
                <button className="btn sm" onClick={() => void crossReview()}>
                  <Icon name="spark" size={13} />
                  {tr('让另一个 Agent 审查')}
                </button>
                {last && (
                  <button className="btn sm" onClick={() => void crossReview(last.agent)}>
                    <Icon name="spark" size={13} />
                    {tr('用 {0} 的新会话审查', AGENTS[last.agent]?.name ?? last.agent)}
                  </button>
                )}
                {cr?.status === 'done' && cr.findings.length > 0 && (
                  <button className="btn sm" onClick={() => void reject(findingsNote(cr.findings))}>
                    <Icon name="undo" size={13} />
                    {tr('带着这些问题打回')}
                  </button>
                )}
              </div>
            )}
          </div>
          {['review', 'accepted'].includes(task.status) && (
            <>
              <div className="sec-title" style={{ marginTop: 18 }}>
                {tr('远程')}
              </div>
              <div className="xrev">
                <p className="dim">
                  {task.pr_url ? (
                    <>
                      {tr('PR：')}<span className="mono">{task.pr_url}</span>
                    </>
                  ) : task.pushed_commit ? (
                    <>
                      {tr('分支已推送（')}<span className="mono">{task.pushed_commit.slice(0, 8)}</span>{tr('）')}
                      {last?.end_commit && last.end_commit !== task.pushed_commit ? tr('，之后又有新提交') : ''}
                    </>
                  ) : (
                    tr('分支只在本机。观澜不会自己推送。')
                  )}
                </p>
                <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                  <button className="btn sm" onClick={() => void push()}>
                    <Icon name="branch" size={13} />
                    {tr('推送分支')}
                  </button>
                  <button className="btn sm" onClick={() => void openPr()}>
                    <Icon name="merge" size={13} />
                    {task.pr_url ? tr('重新开 PR') : tr('开 PR')}
                  </button>
                </div>
              </div>
            </>
          )}
          <div className="sec-title" style={{ marginTop: 18 }}>
            {tr('Agent 总结')}
          </div>
          <p className="sum">{last?.summary ? <Inline text={last.summary} /> : <span className="dim">{tr('Agent 没有留下总结。')}</span>}</p>
          {last && (
            <div className="cost mono">
              <Icon name="clock" size={12} />
              <a className="lnk" href={`#/runs/${last.id}`}>
                {tr('第')} {last.number} {tr('次运行')}
              </a>{' '}
              · {fmtDur(runSeconds(last))} · {fmtCost(last.cost_usd)}
            </div>
          )}
        </aside>
      </div>
    </div>
  );
}
