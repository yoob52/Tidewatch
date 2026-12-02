import { useState } from 'react';
import { api, type Gate, type Priority, type ReworkTarget, type Stage, type StageKind, type Strategy, type TicketStatus, type TicketType, type WorkflowInput } from '../lib/api';
import { useConfig } from '../lib/data';
import { tr } from '../lib/i18n';
import { Icon } from '../lib/Icon';
import type { IconName } from '../lib/icons';
import { AGENTS, Field, Modal, PERMISSIONS, PRIO, Seg, TYPES, useUi } from '../lib/ui';

export const GATES: readonly Gate[] = ['before_review', 'before_finalize', 'before_develop', 'before_merge', 'before_done'];

export const GATE_NAME: Record<Gate, string> = {
  before_review: tr('预审之前'),
  before_finalize: tr('定稿之前'),
  before_develop: tr('开发之前'),
  before_merge: tr('合并之前'),
  before_done: tr('完成之前'),
};

/** 主干节点：挂点夹在两个节点之间。 */
const TRUNK: { node: string; gate: Gate | null }[] = [
  { node: tr('草稿'), gate: 'before_review' },
  { node: tr('预审 / 人工审核'), gate: 'before_finalize' },
  { node: tr('已定稿'), gate: 'before_develop' },
  { node: tr('开发中'), gate: 'before_merge' },
  { node: tr('合并 / 验收中'), gate: 'before_done' },
  { node: tr('已完成'), gate: null },
];

export const STAGE_KIND: Record<StageKind, { name: string; icon: IconName }> = {
  human: { name: tr('人工闸口'), icon: 'user' },
  agent: { name: tr('AI 环节'), icon: 'spark' },
  command: { name: tr('命令门禁'), icon: 'term' },
};

export const REWORK_NAME: Record<string, string> = { draft: tr('草稿'), human_review: tr('人工审核'), developing: tr('开发中') };

/** 工单在各状态下能打回到哪里（跟后端 rework 一致；等于当前状态就是原地重做）。 */
export const REJECT_FROM: Partial<Record<TicketStatus, ReworkTarget[]>> = {
  draft: ['draft'],
  ai_review: ['draft'],
  human_review: ['draft', 'human_review'],
  finalized: ['human_review'],
  developing: ['human_review', 'developing'],
  acceptance: ['developing'],
};

/** 挂点生效时工单可能处在的状态。 */
const GATE_STATUSES: Record<Gate, TicketStatus[]> = {
  before_review: ['draft'],
  before_finalize: ['human_review'],
  before_develop: ['finalized'],
  before_merge: ['developing', 'acceptance'],
  before_done: ['acceptance'],
};

/** 挂点上的环节在任何生效状态下都能打回到的目标。 */
function gateRejectTargets(gate: Gate): ReworkTarget[] {
  const [first, ...rest] = GATE_STATUSES[gate].map((st) => REJECT_FROM[st] ?? []);
  return (first ?? []).filter((x) => rest.every((r) => r.includes(x)));
}

const ROLE_NAME: Record<Stage['approver_role'], string> = { '': tr('任何人'), owner: tr('仅所有者'), member: tr('所有者和成员') };

export const EMPTY_STRATEGY: Strategy = {
  skip_review: null,
  auto_develop: null,
  auto_cross_review: null,
  auto_done: null,
  default_permission: null,
  default_agent: null,
};

export function blankWorkflow(): WorkflowInput {
  return {
    name: '',
    enabled: true,
    config: { ticket_types: [], project_ids: [], labels: [], priorities: [], priority: 0, gate_modes: {}, stages: [], auto_done: true, strategy: { ...EMPTY_STRATEGY } },
  };
}

function newStage(gate: Gate, kind: StageKind): Stage {
  return {
    id: '',
    name: '',
    gate,
    kind,
    hint: '',
    checklist: [],
    approver_role: '',
    reject_to: '',
    prompt: '',
    agent: null,
    model: null,
    provider_id: null,
    auto_pass: kind === 'agent',
    command: '',
    timeout_secs: 0,
  };
}

/** 三态开关：继承全局 / 开 / 关。 */
function Tri({ value, onChange }: { value: boolean | null; onChange: (v: boolean | null) => void }) {
  const k = value === null ? 'inherit' : value ? 'on' : 'off';
  return (
    <Seg
      value={k}
      onChange={(v) => onChange(v === 'inherit' ? null : v === 'on')}
      options={[
        ['inherit', tr('跟随全局')],
        ['on', tr('开')],
        ['off', tr('关')],
      ]}
    />
  );
}

function StageCard({
  s,
  index,
  first,
  last,
  onChange,
  onMove,
  onRemove,
}: {
  s: Stage;
  index: number;
  first: boolean;
  last: boolean;
  onChange: (patch: Partial<Stage>) => void;
  onMove: (by: -1 | 1) => void;
  onRemove: () => void;
}) {
  const [open, setOpen] = useState(!s.name);
  const kind = STAGE_KIND[s.kind] ?? STAGE_KIND.human;
  return (
    <div className={`wf-card ${s.kind}`}>
      <div className="wf-card-head">
        <span className="wf-kind" title={kind.name}>
          <Icon name={kind.icon} size={13} />
        </span>
        <input className="input" value={s.name} onChange={(e) => onChange({ name: e.target.value })} placeholder={tr('环节名称')} aria-label={tr('环节 {0} 名称', index + 1)} />
        <span className="tag line">{kind.name}</span>
        <span className="grow" />
        <button className="btn sm ghost" disabled={first} onClick={() => onMove(-1)} aria-label={tr('上移')}>
          ↑
        </button>
        <button className="btn sm ghost" disabled={last} onClick={() => onMove(1)} aria-label={tr('下移')}>
          ↓
        </button>
        <button className="btn sm ghost" onClick={() => setOpen(!open)} aria-expanded={open} aria-label={tr('展开环节 {0}', index + 1)}>
          <Icon name={open ? 'down' : 'right'} size={13} />
        </button>
        <button className="btn sm ghost" onClick={onRemove} aria-label={tr('删除环节 {0}', index + 1)}>
          <Icon name="x" size={13} />
        </button>
      </div>
      {open && (
        <div className="wf-card-body form">
          {s.kind === 'human' && (
            <>
              <Field label={tr('检查清单')} hint={tr('一行一项，全部勾上才能通过')}>
                <textarea
                  className="input"
                  rows={3}
                  value={s.checklist.join('\n')}
                  onChange={(e) => onChange({ checklist: e.target.value.split('\n') })}
                  placeholder={tr('例如：接口与数据结构已确认')}
                />
              </Field>
              <Field label={tr('说明')} hint={tr('可选')}>
                <input className="input" value={s.hint} onChange={(e) => onChange({ hint: e.target.value })} placeholder={tr('要检查什么（可选）')} />
              </Field>
              <Field label={tr('谁能通过或打回')}>
                <Seg value={s.approver_role} onChange={(v) => onChange({ approver_role: v })} options={(['', 'member', 'owner'] as const).map((r) => [r, ROLE_NAME[r]] as const)} />
              </Field>
            </>
          )}
          {s.kind === 'agent' && (
            <>
              <Field label={tr('提示词')} hint={tr('{{ticket}} 会换成工单号；工单内容、验收标准和输出格式由观澜自动附上')}>
                <textarea className="input" rows={4} value={s.prompt} onChange={(e) => onChange({ prompt: e.target.value })} placeholder={tr('例如：审查这次改动的安全风险，列出阻塞问题。')} />
              </Field>
              <div className="row" style={{ gap: 8 }}>
                <Field label="Agent">
                  <select className="input" value={s.agent ?? ''} onChange={(e) => onChange({ agent: e.target.value || null })}>
                    <option value="">{tr('跟随默认')}</option>
                    {Object.entries(AGENTS).map(([k, a]) => (
                      <option key={k} value={k}>
                        {a.name}
                      </option>
                    ))}
                  </select>
                </Field>
                <Field label={tr('模型')} hint={tr('可选')}>
                  <input className="input mono" value={s.model ?? ''} onChange={(e) => onChange({ model: e.target.value || null })} placeholder={tr('跟随默认')} />
                </Field>
              </div>
              <label className="row">
                <input type="checkbox" checked={s.auto_pass} onChange={(e) => onChange({ auto_pass: e.target.checked })} />
                {tr('没有阻塞问题时自动通过；有阻塞问题时停下等人确认')}
              </label>
            </>
          )}
          {s.kind === 'command' && (
            <Field label={tr('命令')} hint={tr('在项目目录里执行，退出码为 0 自动通过')}>
              <input className="input mono" value={s.command} onChange={(e) => onChange({ command: e.target.value })} placeholder="npm run test:e2e" />
            </Field>
          )}
          <div className="row" style={{ gap: 8 }}>
            <Field label={tr('打回到')}>
              <select className="input" value={s.reject_to} onChange={(e) => onChange({ reject_to: e.target.value as Stage['reject_to'] })}>
                <option value="">{tr('按挂点决定')}</option>
                {[...new Set([...gateRejectTargets(s.gate), ...(s.reject_to ? [s.reject_to] : [])])].map((k) => (
                  <option key={k} value={k}>
                    {REWORK_NAME[k]}
                  </option>
                ))}
              </select>
            </Field>
            {s.kind !== 'human' && (
              <Field label={tr('超时（秒）')} hint={tr('0 为默认')}>
                <input className="input" type="number" min={0} value={s.timeout_secs} onChange={(e) => onChange({ timeout_secs: Math.max(0, Number(e.target.value) || 0) })} />
              </Field>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

/** 新建 / 编辑一个流程模板：主干时间轴 + 挂在 5 个挂点上的环节卡片。 */
export function WorkflowEditor({
  id,
  initial,
  onClose,
  onSaved,
}: {
  id: string | null;
  initial: WorkflowInput;
  onClose: () => void;
  onSaved: () => void;
}) {
  const ui = useUi();
  const { projects } = useConfig();
  const [f, setF] = useState<WorkflowInput>(() => ({
    ...initial,
    config: {
      ...blankWorkflow().config,
      ...initial.config,
      // 旧模板的环节没有 kind，后端按人工闸口处理
      stages: initial.config.stages.map((s) => ({ ...s, kind: STAGE_KIND[s.kind] ? s.kind : 'human' })),
      strategy: { ...EMPTY_STRATEGY, ...initial.config.strategy },
    },
  }));
  const [labels, setLabels] = useState(initial.config.labels.join(', '));
  const c = f.config;
  const cfg = (patch: Partial<WorkflowInput['config']>) => setF((x) => ({ ...x, config: { ...x.config, ...patch } }));
  const strat = (patch: Partial<Strategy>) => cfg({ strategy: { ...c.strategy, ...patch } });
  const stage = (i: number, patch: Partial<Stage>) => cfg({ stages: c.stages.map((s, k) => (k === i ? { ...s, ...patch } : s)) });
  const toggle = <T,>(list: T[], v: T) => (list.includes(v) ? list.filter((x) => x !== v) : [...list, v]);
  // 同一挂点内交换顺序
  const move = (i: number, by: -1 | 1) => {
    const same = c.stages.map((s, k) => [s, k] as const).filter(([s]) => s.gate === c.stages[i].gate).map(([, k]) => k);
    const j = same[same.indexOf(i) + by];
    if (j === undefined) return;
    const next = [...c.stages];
    [next[i], next[j]] = [next[j], next[i]];
    cfg({ stages: next });
  };
  const submit = async () => {
    const input: WorkflowInput = {
      ...f,
      config: {
        ...c,
        labels: labels.split(/[,，\s]+/).filter(Boolean),
        stages: c.stages.map((s) => ({ ...s, checklist: s.checklist.map((x) => x.trim()).filter(Boolean) })),
      },
    };
    const saved = await ui.attempt(api.workflowSave(id, input), tr('已保存'));
    if (saved) onSaved();
  };
  const skipsReview = c.strategy.skip_review ?? (c.ticket_types.length > 0 && c.ticket_types.every((t) => t === 'bug'));
  return (
    <Modal
      title={id ? tr('编辑「{0}」', initial.name) : tr('添加流程模板')}
      hint={tr('内置的状态和顺序不变。环节挂在主干的 5 个位置上：人工闸口由人勾选通过或打回，AI 环节和命令门禁由观澜自动执行。改模板只影响之后建的工单，已有工单按建单时的快照走。')}
      width={860}
      onClose={onClose}
      footer={
        <>
          <label className="row">
            <input type="checkbox" checked={f.enabled} onChange={(e) => setF((x) => ({ ...x, enabled: e.target.checked }))} />
            {tr('启用')}
          </label>
          <span className="grow" />
          <button className="btn" onClick={onClose}>
            {tr('取消')}
          </button>
          <button className="btn primary" disabled={!f.name.trim()} onClick={() => void submit()}>
            {tr('保存')}
          </button>
        </>
      }
    >
      <div className="form">
        <Field label={tr('名称')}>
          <input className="input" value={f.name} onChange={(e) => setF((x) => ({ ...x, name: e.target.value }))} placeholder={tr('例如：带设计评审的需求流程')} />
        </Field>

        <h4 className="wf-h">{tr('匹配规则')}</h4>
        <p className="dim">{tr('每一项不选表示不限，选了的都要满足。多个模板都匹配时选优先级大的；建单时也可以手动指定模板。')}</p>
        <Field label={tr('工单类型')}>
          <div className="row" style={{ flexWrap: 'wrap', gap: 12 }}>
            {(Object.keys(TYPES) as TicketType[]).map((t) => (
              <label key={t} className="row">
                <input type="checkbox" checked={c.ticket_types.includes(t)} onChange={() => cfg({ ticket_types: toggle(c.ticket_types, t) })} />
                {TYPES[t].name}
              </label>
            ))}
          </div>
        </Field>
        {projects.length > 0 && (
          <Field label={tr('项目')}>
            <div className="row" style={{ flexWrap: 'wrap', gap: 12 }}>
              {projects.map((p) => (
                <label key={p.id} className="row">
                  <input type="checkbox" checked={c.project_ids.includes(p.id)} onChange={() => cfg({ project_ids: toggle(c.project_ids, p.id) })} />
                  {p.name}
                </label>
              ))}
            </div>
          </Field>
        )}
        <div className="row" style={{ gap: 12, alignItems: 'flex-start' }}>
          <Field label={tr('标签')} hint={tr('带其中任一个就算匹配')}>
            <input className="input" value={labels} onChange={(e) => setLabels(e.target.value)} placeholder="urgent, security" />
          </Field>
          <Field label={tr('优先级')}>
            <div className="row" style={{ gap: 10 }}>
              {(Object.keys(PRIO) as Priority[]).map((p) => (
                <label key={p} className="row">
                  <input type="checkbox" checked={c.priorities.includes(p)} onChange={() => cfg({ priorities: toggle(c.priorities, p) })} />
                  {PRIO[p]}
                </label>
              ))}
            </div>
          </Field>
          <Field label={tr('模板优先级')} hint={tr('数字大的优先')}>
            <input className="input" type="number" style={{ width: 90 }} value={c.priority} onChange={(e) => cfg({ priority: Number(e.target.value) || 0 })} />
          </Field>
        </div>

        <h4 className="wf-h">{tr('流程')}</h4>
        <div className="wf-timeline">
          {TRUNK.map(({ node, gate }) => {
            const items = gate ? c.stages.map((s, i) => [s, i] as const).filter(([s]) => s.gate === gate) : [];
            const off = gate === 'before_finalize' && skipsReview;
            return (
              <div key={node} className="wf-step">
                <div className="wf-node">
                  <span className="wf-dot" />
                  <b>{node}</b>
                </div>
                {gate && (
                  <div className={`wf-gate ${off ? 'off' : ''}`}>
                    <div className="row" style={{ gap: 8, alignItems: 'center' }}>
                      <span className="dim">{GATE_NAME[gate]}</span>
                      {items.length > 1 && (
                        <Seg
                          value={c.gate_modes[gate] ?? 'serial'}
                          onChange={(v) => cfg({ gate_modes: { ...c.gate_modes, [gate]: v } })}
                          options={[
                            ['serial', tr('依次')],
                            ['parallel', tr('并行')],
                          ]}
                        />
                      )}
                      {off && <span className="tag amber">{tr('跳过预审时不经过这里')}</span>}
                      {gate === 'before_develop' && skipsReview && items.length > 0 && <span className="tag amber">{tr('从草稿直接开发时不经过这里')}</span>}
                    </div>
                    {items.map(([s, i], k) => (
                      <StageCard
                        key={i}
                        s={s}
                        index={i}
                        first={k === 0}
                        last={k === items.length - 1}
                        onChange={(patch) => stage(i, patch)}
                        onMove={(by) => move(i, by)}
                        onRemove={() => cfg({ stages: c.stages.filter((_, x) => x !== i) })}
                      />
                    ))}
                    <div className="row wf-add" style={{ gap: 6 }}>
                      {(Object.keys(STAGE_KIND) as StageKind[]).map((k) => (
                        <button key={k} className="btn sm ghost" onClick={() => cfg({ stages: [...c.stages, newStage(gate, k)] })}>
                          <Icon name="plus" size={12} />
                          {STAGE_KIND[k].name}
                        </button>
                      ))}
                    </div>
                  </div>
                )}
              </div>
            );
          })}
        </div>

        <h4 className="wf-h">{tr('流程策略')}</h4>
        <p className="dim">{tr('不改的跟随全局设置。')}</p>
        <div className="wf-strategy">
          <span>{tr('允许跳过预审，从草稿直接开发')}</span>
          <Tri value={c.strategy.skip_review} onChange={(v) => strat({ skip_review: v })} />
          <span>{tr('定稿后自动开始开发')}</span>
          <Tri value={c.strategy.auto_develop} onChange={(v) => strat({ auto_develop: v })} />
          <span>{tr('自动 AI 交叉审查')}</span>
          <Tri value={c.strategy.auto_cross_review} onChange={(v) => strat({ auto_cross_review: v })} />
          <span>{tr('子任务全部合并、环节都通过后自动完成')}</span>
          <Tri value={c.strategy.auto_done} onChange={(v) => strat({ auto_done: v })} />
          <span>{tr('默认权限档位')}</span>
          <select className="input" value={c.strategy.default_permission ?? ''} onChange={(e) => strat({ default_permission: e.target.value || null })}>
            <option value="">{tr('跟随全局')}</option>
            {PERMISSIONS.map((p) => (
              <option key={p} value={p}>
                {p}
              </option>
            ))}
          </select>
          <span>{tr('默认 Agent')}</span>
          <select className="input" value={c.strategy.default_agent ?? ''} onChange={(e) => strat({ default_agent: e.target.value || null })}>
            <option value="">{tr('跟随全局')}</option>
            {Object.entries(AGENTS).map(([k, a]) => (
              <option key={k} value={k}>
                {a.name}
              </option>
            ))}
          </select>
        </div>
      </div>
    </Modal>
  );
}

/** 列表里一行的摘要：匹配规则 + 各挂点的环节。 */
export function workflowSummary(input: WorkflowInput, projectName: (id: string) => string): string {
  const c = input.config;
  const rules = [
    c.ticket_types.map((t) => TYPES[t]?.name ?? t).join(tr('、')),
    c.project_ids.map(projectName).join(tr('、')),
    c.labels.map((l) => `#${l}`).join(' '),
    c.priorities.map((p) => PRIO[p]).join(tr('、')),
  ].filter(Boolean);
  const stages = GATES.map((g) => {
    const s = c.stages.filter((x) => x.gate === g);
    return s.length ? tr('{0}：{1}', GATE_NAME[g], s.map((x) => x.name).join(c.gate_modes[g] === 'parallel' ? ' + ' : ' → ')) : '';
  }).filter(Boolean);
  return [rules.length ? rules.join(' · ') : tr('所有工单'), stages.length ? stages.join('；') : tr('没有环节')].join(' · ');
}
