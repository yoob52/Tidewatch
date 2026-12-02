import { useEffect, useMemo, useRef, useState } from 'react';
import { api, effectiveGuard, type Task, type TaskInput, type TicketDetail } from '../lib/api';
import { useData } from '../lib/data';
import { tr } from '../lib/i18n';
import { Icon } from '../lib/Icon';
import { useStartTask } from '../lib/start';
import { effortLevels } from '../lib/runOptions';
import {
  AGENTS,
  Empty,
  KindStamp,
  PERMISSIONS,
  TASK_KIND,
  TaskStatusTag,
  fmtDur,
  go,
  runActive,
  runSeconds,
  useNow,
  useUi,
} from '../lib/ui';

const NODE_W = 236;
const NODE_H = 122;
const COL_GAP = 88;
const ROW_GAP = 28;
const PAD_X = 24;
const PAD_Y = 24;

function nodeTone(status: Task['status']): string {
  if (status === 'merged' || status === 'accepted' || status === 'review') return 'done';
  if (status === 'running' || status === 'queued') return 'running';
  if (status === 'failed' || status === 'changes_requested') return 'failed';
  return 'waiting';
}

function edgeTone(src: Task): 'done' | 'active' | 'idle' {
  if (src.status === 'merged' || src.status === 'accepted' || src.status === 'review') return 'done';
  if (src.status === 'running' || src.status === 'queued') return 'active';
  return 'idle';
}

export function TaskDagView({
  d,
  reload,
  onOpenAdd,
  onStartAll,
}: {
  d: TicketDetail;
  reload: () => Promise<void>;
  onOpenAdd?: () => void;
  onStartAll?: () => void;
}) {
  const { projects, providers, settings } = useData();
  const ui = useUi();
  const startTask = useStartTask();
  const tasks = useMemo(() => d.tasks.filter((k) => k.status !== 'cancelled'), [d.tasks]);
  const hasRunning = useMemo(() => d.runs.some((r) => runActive(r.status)), [d.runs]);
  const now = useNow(hasRunning);

  const [selectedId, setSelectedId] = useState<string | null>(() => {
    const preferred =
      tasks.find((k) => k.status === 'running') ??
      tasks.find((k) => k.status === 'review') ??
      tasks.find((k) => k.status === 'pending' || k.status === 'blocked') ??
      tasks[0];
    return preferred?.id ?? null;
  });

  useEffect(() => {
    if (!tasks.length) {
      setSelectedId(null);
    } else if (!selectedId || !tasks.some((k) => k.id === selectedId)) {
      setSelectedId(tasks[0].id);
    }
  }, [tasks, selectedId]);

  const selected = tasks.find((k) => k.id === selectedId) ?? tasks[0] ?? null;

  const [draft, setDraft] = useState<TaskInput | null>(null);
  const [saving, setSaving] = useState(false);
  // 用户改过还没保存时，后台事件刷新 updated_at 不能覆盖表单；只有换了选中的任务或保存之后才重新取值
  const dirty = useRef(false);
  const draftFor = useRef<string | null>(null);
  const editDraft = (next: TaskInput) => {
    dirty.current = true;
    setDraft(next);
  };

  useEffect(() => {
    if (!selected) {
      setDraft(null);
      draftFor.current = null;
      dirty.current = false;
      return;
    }
    if (draftFor.current === selected.id && dirty.current) return;
    draftFor.current = selected.id;
    dirty.current = false;
    setDraft({
      ticket_id: selected.ticket_id,
      kind: selected.kind,
      project_id: selected.project_id,
      title: selected.title,
      spec_md: selected.spec_md,
      acceptance_criteria: selected.acceptance_criteria,
      agent: selected.agent,
      provider_id: selected.provider_id,
      model: selected.model,
      permission_profile: selected.permission_profile,
      depends_on: [...selected.depends_on],
      api_doc_deps: [...(selected.api_doc_deps ?? [])],
      budget_usd_override: selected.budget_usd_override ?? null,
      budget_tokens_override: selected.budget_tokens_override ?? null,
      stuck_minutes_override: selected.stuck_minutes_override ?? null,
      reasoning_effort: selected.reasoning_effort ?? null,
    });
  }, [selected?.id, selected?.updated_at]);

  const indexMap = useMemo(() => {
    const m = new Map<string, string>();
    tasks.forEach((k, i) => m.set(k.id, `T-${i + 1}`));
    return m;
  }, [tasks]);

  const layout = useMemo(() => {
    const byId = new Map(tasks.map((k) => [k.id, k]));
    const depth = new Map<string, number>();
    const visit = (id: string, stack: Set<string>): number => {
      if (depth.has(id)) return depth.get(id)!;
      if (stack.has(id)) return 0;
      stack.add(id);
      const t = byId.get(id);
      let maxDep = -1;
      if (t) {
        for (const dep of t.depends_on) {
          if (byId.has(dep)) {
            maxDep = Math.max(maxDep, visit(dep, stack));
          }
        }
      }
      stack.delete(id);
      const val = maxDep + 1;
      depth.set(id, val);
      return val;
    };
    tasks.forEach((k) => visit(k.id, new Set()));

    const cols = new Map<number, Task[]>();
    for (const k of tasks) {
      const c = depth.get(k.id) ?? 0;
      const arr = cols.get(c) ?? [];
      arr.push(k);
      cols.set(c, arr);
    }
    const maxCol = Math.max(0, ...cols.keys());
    const maxRows = Math.max(1, ...[...cols.values()].map((a) => a.length));
    const boardH = Math.max(360, PAD_Y * 2 + maxRows * NODE_H + (maxRows - 1) * ROW_GAP);
    const boardW = Math.max(640, PAD_X * 2 + (maxCol + 1) * NODE_W + maxCol * COL_GAP);

    const pos = new Map<string, { x: number; y: number }>();
    for (let c = 0; c <= maxCol; c++) {
      const colTasks = cols.get(c) ?? [];
      const colH = colTasks.length * NODE_H + Math.max(0, colTasks.length - 1) * ROW_GAP;
      const startY = Math.max(PAD_Y, Math.round((boardH - colH) / 2));
      colTasks.forEach((k, r) => {
        pos.set(k.id, {
          x: PAD_X + c * (NODE_W + COL_GAP),
          y: startY + r * (NODE_H + ROW_GAP),
        });
      });
    }

    const edges: {
      id: string;
      from: string;
      to: string;
      d: string;
      mx: number;
      my: number;
      tone: 'done' | 'active' | 'idle';
      apiDoc: boolean;
    }[] = [];

    for (const k of tasks) {
      const toPos = pos.get(k.id);
      if (!toPos) continue;
      for (const depId of k.depends_on) {
        const fromPos = pos.get(depId);
        const src = byId.get(depId);
        if (!fromPos || !src) continue;
        const x1 = fromPos.x + NODE_W;
        const y1 = fromPos.y + NODE_H / 2;
        const x2 = toPos.x;
        const y2 = toPos.y + NODE_H / 2;
        const dx = Math.max(36, Math.abs(x2 - x1) * 0.45);
        const path = `M ${x1} ${y1} C ${x1 + dx} ${y1}, ${x2 - dx} ${y2}, ${x2} ${y2}`;
        edges.push({
          id: `${depId}->${k.id}`,
          from: depId,
          to: k.id,
          d: path,
          mx: (x1 + x2) / 2,
          my: (y1 + y2) / 2,
          tone: edgeTone(src),
          apiDoc: (k.api_doc_deps ?? []).includes(depId),
        });
      }
    }

    return { pos, edges, boardW, boardH };
  }, [tasks]);

  const projectName = (id: string) => projects.find((p) => p.id === id)?.name ?? tr('已删除的项目');
  const latestRun = (taskId: string) => {
    for (let i = d.runs.length - 1; i >= 0; i--) {
      if (d.runs[i].task_id === taskId) return d.runs[i];
    }
    return undefined;
  };

  const isBusy = selected ? selected.status === 'running' || selected.status === 'queued' : false;
  const draftEffort = effortLevels(
    draft?.agent ?? d.ticket.default_agent ?? projects.find((p) => p.id === draft?.project_id)?.default_agent ?? settings.default_agent,
  );
  const saveSelected = async () => {
    if (!selected || !draft || isBusy) return;
    setSaving(true);
    const updated = await ui.attempt(api.taskUpdate(selected.id, draft), tr('已保存任务配置'));
    setSaving(false);
    if (updated) {
      dirty.current = false;
      await reload();
    }
  };

  const forceStart = async (task: Task) => {
    const run = await startTask(task, undefined, { ignore_deps: true });
    if (run) {
      await reload();
      go('#/runs');
    }
  };

  if (!tasks.length) {
    return (
      <div className="page">
        <div className="card">
          <Empty
            icon="dag"
            title={tr('还没有子任务节点')}
            body={tr('定稿后让 AI 自动拆分子任务，或手动添加一个子任务以构建依赖拓扑图。')}
          >
            {onOpenAdd && (
              <button className="btn primary" onClick={onOpenAdd}>
                <Icon name="plus" size={13} />
                {tr('添加子任务')}
              </button>
            )}
            <a className="btn" href="#/review">
              {tr('前往需求预审')}
            </a>
          </Empty>
        </div>
      </div>
    );
  }

  const prdVer = d.versions[d.versions.length - 1]?.version ?? 1;

  return (
    <div className="dag-shell">
      <div className="dag-wrap">
        <div className="sub-toolbar">
          <div className="row" style={{ gap: 8 }}>
            <b style={{ fontSize: 12.5 }}>{tr('子任务依赖拓扑 (DAG)')}</b>
            <span className="tag tide">{tasks.length} {tr('个节点')}</span>
            {tasks.some((k) => (k.api_doc_deps ?? []).length > 0) && (
              <span className="tag line">{tr('契约优先 · 前后端并行')}</span>
            )}
          </div>
          <div className="row" style={{ gap: 7 }}>
            {onOpenAdd && (
              <button className="btn sm" onClick={onOpenAdd}>
                <Icon name="plus" size={12} />
                {tr('添加子任务')}
              </button>
            )}
            {onStartAll && (
              <button className="btn primary sm" onClick={onStartAll}>
                <Icon name="play" size={12} />
                {tr('全部按依赖启动')}
              </button>
            )}
          </div>
        </div>
        <div className="dag-stage">
          <div className="dag-board" style={{ width: layout.boardW, height: layout.boardH }}>
            <svg
              className="dag-svg"
              width={layout.boardW}
              height={layout.boardH}
              viewBox={`0 0 ${layout.boardW} ${layout.boardH}`}
            >
              <defs>
                <marker id="dag-arr-done" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
                  <path d="M0 1 L10 5 L0 9 z" fill="var(--moss)" />
                </marker>
                <marker id="dag-arr-active" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
                  <path d="M0 1 L10 5 L0 9 z" fill="var(--tide)" />
                </marker>
                <marker id="dag-arr-idle" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
                  <path d="M0 1 L10 5 L0 9 z" fill="var(--ink-4)" />
                </marker>
              </defs>
              {layout.edges.map((e) => (
                <g key={e.id}>
                  <path
                    className={`dag-edge ${e.tone}`}
                    d={e.d}
                    markerEnd={`url(#dag-arr-${e.tone})`}
                  />
                  {e.apiDoc && (
                    <g transform={`translate(${e.mx}, ${e.my})`}>
                      <rect x="-24" y="-9" width="48" height="18" rx="9" fill="var(--surface)" stroke="var(--tide)" strokeWidth="1" />
                      <text x="0" y="3.5" textAnchor="middle" fontSize="9.5" fontFamily="var(--font-mono)" fill="var(--tide-ink)">
                        API
                      </text>
                    </g>
                  )}
                </g>
              ))}
            </svg>

            {tasks.map((k) => {
              const p = layout.pos.get(k.id) ?? { x: 0, y: 0 };
              const run = latestRun(k.id);
              const idx = indexMap.get(k.id) ?? 'T';
              const tone = nodeTone(k.status);
              const agentName = k.agent ? (AGENTS[k.agent]?.name ?? k.agent) : tr('默认 Agent');
              return (
                <div
                  key={k.id}
                  className={`dag-node ${tone} ${selected?.id === k.id ? 'selected' : ''}`}
                  style={{ left: p.x, top: p.y, width: NODE_W, minHeight: NODE_H }}
                  onClick={() => setSelectedId(k.id)}
                >
                  <div className="dag-node-top">
                    <span className="key">{idx}</span>
                    <TaskStatusTag status={k.status} />
                    <span className="grow" />
                    <span className="mono dim" style={{ fontSize: 10 }}>
                      {TASK_KIND[k.kind]?.name ?? k.kind}
                    </span>
                  </div>
                  <div className="dag-node-title" title={k.title}>
                    {k.title}
                  </div>
                  <div className="dag-node-meta mono ell">
                    {projectName(k.project_id)}
                    {k.branch ? ` · ${k.branch}` : ''}
                  </div>
                  <div className="dag-node-foot">
                    <span className="ell">{agentName}{k.model ? ` · ${k.model}` : ''}</span>
                    <span className="mono">
                      {run && runActive(run.status)
                        ? fmtDur(runSeconds(run, now))
                        : k.depends_on.length > 0 && k.status === 'blocked'
                          ? `${tr('依赖')} ${k.depends_on.map((id) => indexMap.get(id) ?? '?').join(', ')}`
                          : run
                            ? fmtDur(runSeconds(run, now))
                            : ''}
                    </span>
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      </div>

      {selected && draft && (
        <aside className="dag-insp">
          <div className="sub-toolbar">
            <b style={{ fontSize: 12.5 }}>
              {indexMap.get(selected.id)} · {tr('编排检查器')}
            </b>
            <TaskStatusTag status={selected.status} />
          </div>
          <div className="insp-body">
            <div className="field-grp">
              <label>{tr('子任务标题')}</label>
              <input
                className="input"
                disabled={isBusy}
                value={draft.title}
                onChange={(e) => editDraft({ ...draft, title: e.target.value })}
              />
            </div>

            <div className="form-grid" style={{ gap: 8 }}>
              <div className="field-grp">
                <label>{tr('类型')}</label>
                <input
                  className="input"
                  readOnly
                  value={TASK_KIND[selected.kind]?.name ?? selected.kind}
                  title={tr('创建后不可更改')}
                />
              </div>
              <div className="field-grp">
                <label>{tr('项目')}</label>
                <input
                  className="input"
                  readOnly
                  value={projectName(selected.project_id)}
                  title={tr('创建后不可更改')}
                />
              </div>
            </div>

            <div className="form-grid" style={{ gap: 8 }}>
              <div className="field-grp">
                <label>Agent</label>
                <select
                  className="input"
                  disabled={isBusy}
                  value={draft.agent ?? ''}
                  onChange={(e) => editDraft({ ...draft, agent: e.target.value || null })}
                >
                  <option value="">{tr('跟随默认')}</option>
                  {Object.entries(AGENTS).map(([k, v]) => (
                    <option key={k} value={k}>
                      {v.name}
                    </option>
                  ))}
                </select>
              </div>
              <div className="field-grp">
                <label>Provider</label>
                <select
                  className="input"
                  disabled={isBusy}
                  value={draft.provider_id ?? ''}
                  onChange={(e) => editDraft({ ...draft, provider_id: e.target.value || null })}
                >
                  <option value="">{tr('跟随默认')}</option>
                  {providers.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.name}
                    </option>
                  ))}
                </select>
              </div>
            </div>

            <div className="form-grid" style={{ gap: 8 }}>
              <div className="field-grp">
                <label>{tr('模型')}</label>
                <input
                  className="input mono"
                  disabled={isBusy}
                  placeholder={tr('跟随 Provider 默认')}
                  value={draft.model ?? ''}
                  onChange={(e) => editDraft({ ...draft, model: e.target.value || null })}
                />
              </div>
              <div className="field-grp">
                <label>{tr('思考程度')}</label>
                <select
                  className="input"
                  disabled={isBusy || !draftEffort.length}
                  value={draft.reasoning_effort && draftEffort.includes(draft.reasoning_effort) ? draft.reasoning_effort : ''}
                  onChange={(e) => editDraft({ ...draft, reasoning_effort: e.target.value || null })}
                >
                  <option value="">{draftEffort.length ? tr('跟随 Agent 默认') : tr('此 Agent 不支持单独设置思考程度')}</option>
                  {draftEffort.map((level) => (
                    <option key={level} value={level}>
                      {level}
                    </option>
                  ))}
                </select>
              </div>
              <div className="field-grp">
                <label>{tr('权限档位')}</label>
                <select
                  className="input"
                  disabled={isBusy}
                  value={draft.permission_profile ?? ''}
                  onChange={(e) => editDraft({ ...draft, permission_profile: e.target.value || null })}
                >
                  <option value="">{tr('跟随全局默认')}</option>
                  {PERMISSIONS.map((p) => (
                    <option key={p} value={p}>
                      {p}
                    </option>
                  ))}
                </select>
              </div>
            </div>

            <div className="form-grid" style={{ gap: 8 }}>
              <div className="field-grp">
                <label>{tr('单任务预算 ($)')}</label>
                <input
                  className="input mono"
                  type="number"
                  min={0}
                  step={0.5}
                  disabled={isBusy}
                  placeholder={settings.budget_usd_per_run > 0 ? `$${settings.budget_usd_per_run}` : tr('跟随全局')}
                  value={draft.budget_usd_override ?? ''}
                  onChange={(e) =>
                    editDraft({
                      ...draft,
                      budget_usd_override: e.target.value === '' ? null : Number(e.target.value),
                    })
                  }
                />
              </div>
              <div className="field-grp">
                <label>{tr('卡住超时 (分钟)')}</label>
                <input
                  className="input mono"
                  type="number"
                  min={0}
                  step={1}
                  disabled={isBusy}
                  placeholder={settings.stuck_minutes > 0 ? `${settings.stuck_minutes}m` : tr('跟随全局')}
                  value={draft.stuck_minutes_override ?? ''}
                  onChange={(e) =>
                    editDraft({
                      ...draft,
                      stuck_minutes_override: e.target.value === '' ? null : Number(e.target.value),
                    })
                  }
                />
              </div>
            </div>

            <div className="field-grp">
              <label>{tr('Worktree 分支')}</label>
              <input
                className="input mono"
                readOnly
                value={selected.branch ?? tr('启动后自动创建')}
              />
            </div>

            {(() => {
              const g = effectiveGuard(selected, settings);
              return (
                <div className="row dim mono" style={{ fontSize: 11, gap: 8, flexWrap: 'wrap' }}>
                  <span>
                    Guard: {g.budget_usd > 0 ? `$${g.budget_usd}` : tr('不限预算')} ·{' '}
                    {g.stuck_minutes > 0 ? `${g.stuck_minutes}m` : tr('不限超时')}
                  </span>
                </div>
              );
            })()}

            {selected.depends_on.length > 0 && (
              <div className="field-grp">
                <label>{tr('前置依赖')}</label>
                <div className="dag-dep-picks">
                  {selected.depends_on.map((depId) => {
                    const k = tasks.find((x) => x.id === depId);
                    if (!k) return null;
                    const apiOnly = (selected.api_doc_deps ?? []).includes(depId);
                    return (
                      <div key={depId} className="dag-dep-chip on">
                        <KindStamp kind={k.kind} />
                        <span className="mono">{indexMap.get(k.id)}</span>
                        <span className="ell">{k.title}</span>
                        {apiOnly && <span className="tag tide" style={{ marginLeft: 'auto' }}>API</span>}
                      </div>
                    );
                  })}
                </div>
              </div>
            )}

            <div className="field-grp">
              <label>{tr('自动注入上下文')}</label>
              <div className="card mono dag-ctx-box">
                <div>• PRD v{prdVer}{d.ticket.finalized_version_id ? tr('（已锁定）') : ''}</div>
                {selected.depends_on.length > 0 && (
                  <div>
                    • {tr('上游依赖：')}
                    {selected.depends_on.map((id) => `${indexMap.get(id) ?? '?'} ${tasks.find((k) => k.id === id)?.title ?? ''}`).join(' / ')}
                  </div>
                )}
                <div>• {tr('仓库：')}{projectName(selected.project_id)}</div>
              </div>
            </div>

            <div className="row" style={{ gap: 7, marginTop: 'auto', paddingTop: 8 }}>
              <button
                className="btn primary grow"
                onClick={() => void saveSelected()}
                disabled={saving || isBusy || !draft.title.trim()}
                title={isBusy ? tr('运行中不可修改配置') : undefined}
              >
                {saving ? tr('保存中…') : tr('保存配置')}
              </button>
              {selected.status === 'blocked' ? (
                <button className="btn" onClick={() => void forceStart(selected)}>
                  <Icon name="zap" size={12} />
                  {tr('强制提前启动')}
                </button>
              ) : selected.status === 'pending' || selected.status === 'stopped' || selected.status === 'failed' ? (
                <button
                  className="btn"
                  onClick={async () => {
                    const run = await startTask(selected);
                    if (run) {
                      await reload();
                      go('#/runs');
                    }
                  }}
                >
                  <Icon name="play" size={12} />
                  {tr('启动')}
                </button>
              ) : selected.status === 'review' || selected.status === 'accepted' ? (
                <button className="btn" onClick={() => go('#/accept')}>
                  {tr('去验收 →')}
                </button>
              ) : (
                <button className="btn" onClick={() => go('#/runs')}>
                  {tr('并发舞台 →')}
                </button>
              )}
            </div>
          </div>
        </aside>
      )}
    </div>
  );
}
