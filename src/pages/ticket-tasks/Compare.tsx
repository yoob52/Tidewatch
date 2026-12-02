import { tr } from '../../lib/i18n';
import { useEffect, useState } from 'react';
import { api, type CompareOption, type Run, type Task } from '../../lib/api';
import { useData } from '../../lib/data';
import { Icon } from '../../lib/Icon';
import { AGENTS, AgentTag, Modal, TaskStatusTag, fmtCost, fmtDur, runActive, runSeconds, useUi } from '../../lib/ui';

/** 同题对比里还没取消的子任务（含自己）；不在对比里时只有自己。 */
export function compareGroup(tasks: Task[], k: Task): Task[] {
  const root = k.compare_of ?? k.id;
  return tasks.filter((x) => (x.id === root || x.compare_of === root) && x.status !== 'cancelled');
}

/** 发起多 Agent 对比：另选 1 到 3 个 Agent，和这个子任务各做一遍。 */
export function CompareModal({ task, onClose, onDone }: { task: Task; onClose: () => void; onDone: () => void }) {
  const { providers } = useData();
  const ui = useUi();
  const blank: CompareOption = { agent: Object.keys(AGENTS).find((a) => a !== task.agent && a !== 'mock') ?? 'codex', provider_id: null, model: null };
  const [picks, setPicks] = useState<CompareOption[]>([blank]);
  const patch = (i: number, p: Partial<CompareOption>) => setPicks((x) => x.map((o, k) => (k === i ? { ...o, ...p } : o)));
  const submit = async () => {
    const group = await ui.attempt(api.taskCompare(task.id, picks), tr('已入队，{0} 个 Agent 各做一遍', picks.length + 1));
    if (group) onDone();
  };
  return (
    <Modal
      title={tr('多 Agent 对比')}
      hint={tr('「{0}」原样交给下面的 Agent 各做一遍：说明、验收标准、权限相同，各在自己的 worktree 和分支里，互不影响。跑完后比较结果，采用一个，其余的取消。费用按 Agent 个数成倍增加。', task.title)}
      width={680}
      onClose={onClose}
      footer={
        <>
          <span className="grow" />
          <button className="btn" onClick={onClose}>
            {tr('取消')}
          </button>
          <button className="btn primary" onClick={() => void submit()}>
            {tr('开始对比')}
          </button>
        </>
      }
    >
      <div className="form">
        {picks.map((o, i) => (
          <div key={i} className="row" style={{ gap: 6, marginBottom: 6, alignItems: 'center' }}>
            <select className="input" style={{ width: 150 }} value={o.agent} onChange={(e) => patch(i, { agent: e.target.value })} aria-label={tr('候选 {0} 的 Agent', i + 1)}>
              {Object.entries(AGENTS).map(([k, v]) => (
                <option key={k} value={k}>
                  {v.name}
                </option>
              ))}
            </select>
            <select className="input" style={{ flex: 1 }} value={o.provider_id ?? ''} onChange={(e) => patch(i, { provider_id: e.target.value || null })} aria-label={tr('候选 {0} 的 Provider', i + 1)}>
              <option value="">{tr('Provider 跟随默认')}</option>
              {providers.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
            </select>
            <input className="input mono" style={{ width: 170 }} value={o.model ?? ''} onChange={(e) => patch(i, { model: e.target.value || null })} placeholder={tr('模型（默认）')} aria-label={tr('候选 {0} 的模型', i + 1)} />
            <button className="btn sm ghost" disabled={picks.length === 1} onClick={() => setPicks((x) => x.filter((_, k) => k !== i))} aria-label={tr('去掉候选 {0}', i + 1)}>
              <Icon name="x" size={13} />
            </button>
          </div>
        ))}
        {picks.length < 3 && (
          <button className="btn sm" onClick={() => setPicks((x) => [...x, blank])}>
            {tr('再加一个')}
          </button>
        )}
      </div>
    </Modal>
  );
}

/** 一轮运行的自动检查结果：几条通过、几条没通过。 */
export function CheckCell({ runId }: { runId: string }) {
  const [text, setText] = useState('…');
  useEffect(() => {
    let stale = false;
    api.runGet(runId).then(
      (r) => {
        if (stale) return;
        const failed = r.reports.filter((x) => x.exit_code !== 0).length;
        setText(!r.reports.length ? tr('没有检查') : failed ? tr('{0} 条没通过', failed) : tr('全部通过'));
      },
      () => !stale && setText('—'),
    );
    return () => {
      stale = true;
    };
  }, [runId]);
  return <span>{text}</span>;
}

/** 对比中的一组：各个 Agent 的结果并排，选一个采用。 */
export function ComparePanel({ group, runs, adopt }: { group: Task[]; runs: Run[]; adopt: (k: Task) => void }) {
  const { providers } = useData();
  return (
    <div className="card" style={{ marginBottom: 12 }}>
      <div className="srow">
        <div>
          <b>{tr('多 Agent 对比：')}{group[0].title.replace(/（对比 · .*）$/, '')}</b>
          <p>{tr('各在自己的 worktree 里做同一个子任务。到「验收」页看每个的 Diff，采用一个之后其余的取消（分支留着）；没采用之前不能通过、不能合并。')}</p>
        </div>
      </div>
      <table className="tbl">
        <thead>
          <tr>
            <th>Agent</th>
            <th>{tr('Provider · 模型')}</th>
            <th>{tr('状态')}</th>
            <th>{tr('改动')}</th>
            <th>{tr('检查')}</th>
            <th>{tr('耗时 · 费用')}</th>
            <th />
          </tr>
        </thead>
        <tbody>
          {group.map((k) => {
            const mine = runs.filter((r) => r.task_id === k.id);
            const last = mine[mine.length - 1];
            const agent = k.agent ?? last?.agent;
            const provider = providers.find((p) => p.id === (k.provider_id ?? last?.provider_id));
            return (
              <tr key={k.id}>
                <td>{agent ? <AgentTag agent={agent} /> : <span className="dim">{tr('跟随默认')}</span>}</td>
                <td>
                  {provider?.name ?? tr('跟随默认')} · <span className="mono">{k.model ?? last?.model ?? tr('默认模型')}</span>
                </td>
                <td>
                  <TaskStatusTag status={k.status} />
                </td>
                <td className="mono">
                  {last && last.diff_stat.length > 0
                    ? tr('{0} 个文件 +{1} −{2}', last.diff_stat.length, last.diff_stat.reduce((a, x) => a + x.added, 0), last.diff_stat.reduce((a, x) => a + x.removed, 0))
                    : '—'}
                </td>
                <td>{last && !runActive(last.status) && last.status !== 'queued' ? <CheckCell key={`${last.id}:${last.status}`} runId={last.id} /> : '—'}</td>
                <td className="mono">{mine.length ? `${fmtDur(mine.reduce((a, r) => a + runSeconds(r), 0))} · ${fmtCost(mine.reduce((a, r) => a + (r.cost_usd ?? 0), 0))}` : '—'}</td>
                <td style={{ textAlign: 'right' }}>
                  {['review', 'accepted'].includes(k.status) && (
                    <button className="btn sm primary" onClick={() => adopt(k)}>
                      {tr('采用这个结果')}
                    </button>
                  )}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}
