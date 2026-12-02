import { tr } from '../../lib/i18n';
import { useState } from 'react';
import { api, type Proposal, type TaskDraft, type TaskImpact } from '../../lib/api';
import { useData } from '../../lib/data';
import { useConfirmTicketRun } from '../../lib/start';
import { useChooseTicketRun } from '../../lib/runOptions';
import { Icon } from '../../lib/Icon';
import { AGENTS, Field, KindStamp, Ripple, Seg, TASK_KIND, TaskStatusTag, useUi } from '../../lib/ui';
import type { TabProps } from '../Ticket';

export const DRAFT_KINDS = ['backend', 'frontend', 'bug', 'doc'];

/** 把 AI 给的建议整理成可以编辑的草稿；字段缺了或类型不对的用空值补上。 */
export function toDrafts(raw: unknown, projects: { id: string; name: string }[]): TaskDraft[] {
  if (!Array.isArray(raw)) return [];
  return raw.map((x, i) => {
    const o = (x ?? {}) as Record<string, unknown>;
    const str = (k: string) => (typeof o[k] === 'string' ? (o[k] as string) : '');
    const list = (k: string) => (Array.isArray(o[k]) ? (o[k] as unknown[]).filter((v): v is string => typeof v === 'string') : []);
    const wanted = str('project').trim().toLowerCase();
    const project = projects.find((p) => p.id === str('project')) ?? projects.find((p) => p.name.toLowerCase() === wanted);
    return {
      ref: str('ref') || `T${i + 1}`,
      kind: DRAFT_KINDS.includes(str('kind')) ? str('kind') : 'backend',
      project: project?.id ?? '',
      title: str('title'),
      spec: str('spec'),
      acceptance_criteria: list('acceptance_criteria'),
      depends_on: list('depends_on'),
      dependency_kind: str('dependency_kind') || null,
      agent: str('agent') || null,
    };
  });
}

export function DraftList({ drafts, setDrafts, choices }: { drafts: TaskDraft[]; setDrafts: (d: TaskDraft[]) => void; choices: { id: string; name: string }[] }) {
  const [open, setOpen] = useState<string | null>(null);
  const patch = (ref: string, p: Partial<TaskDraft>) => setDrafts(drafts.map((x) => (x.ref === ref ? { ...x, ...p } : x)));
  const remove = (ref: string) =>
    setDrafts(drafts.filter((x) => x.ref !== ref).map((x) => ({ ...x, depends_on: x.depends_on.filter((r) => r !== ref) })));
  return (
    <div className="splits">
      {drafts.map((s) => {
        const deps = s.depends_on.map((r) => drafts.find((x) => x.ref === r)?.title || r);
        return (
          <div key={s.ref}>
            {deps.length > 0 && (
              <div className="dep-line">
                <span>
                  <Icon name="link" size={12} />
                  {s.dependency_kind === 'api_doc' ? tr('等「{0}」写出接口文档后解锁，不必等它全部实现', deps.join(tr('、'))) : tr('等「{0}」完成后解锁', deps.join(tr('、')))}
                </span>
              </div>
            )}
            <div className="sp-item">
              <KindStamp kind={s.kind} lg />
              <div className="grow">
                <input className="input" value={s.title} placeholder={tr('子任务标题')} onChange={(e) => patch(s.ref, { title: e.target.value })} aria-label={tr('子任务标题')} />
                <div className="row" style={{ marginTop: 8, flexWrap: 'wrap' }}>
                  <select className="input" style={{ width: 'auto' }} value={s.kind} onChange={(e) => patch(s.ref, { kind: e.target.value })} aria-label={tr('类型')}>
                    {DRAFT_KINDS.map((k) => (
                      <option key={k} value={k}>
                        {TASK_KIND[k]?.name ?? k}
                      </option>
                    ))}
                  </select>
                  <select className="input" style={{ width: 'auto' }} value={s.project} onChange={(e) => patch(s.ref, { project: e.target.value })} aria-label={tr('项目')}>
                    <option value="">{tr('选择项目')}</option>
                    {choices.map((p) => (
                      <option key={p.id} value={p.id}>
                        {p.name}
                      </option>
                    ))}
                  </select>
                  <select className="input" style={{ width: 'auto' }} value={s.agent ?? ''} onChange={(e) => patch(s.ref, { agent: e.target.value || null })} aria-label="Agent">
                    <option value="">{tr('Agent 跟随默认')}</option>
                    {Object.entries(AGENTS).map(([k, v]) => (
                      <option key={k} value={k}>
                        {v.name}
                      </option>
                    ))}
                  </select>
                  <span className="tag">{s.acceptance_criteria.filter((c) => c.trim()).length} {tr('条验收标准')}</span>
                  <button className="btn ghost sm" onClick={() => setOpen(open === s.ref ? null : s.ref)}>
                    {open === s.ref ? tr('收起') : tr('改说明和验收标准')}
                  </button>
                </div>
                {open === s.ref && (
                  <div className="form" style={{ marginTop: 10 }}>
                    <Field label={tr('任务说明')} hint={tr('会拼进给 Agent 的 Prompt')}>
                      <textarea className="textarea mono" rows={5} value={s.spec} onChange={(e) => patch(s.ref, { spec: e.target.value })} />
                    </Field>
                    <Field label={tr('验收标准')} hint={tr('每行一条')}>
                      <textarea
                        className="textarea"
                        rows={3}
                        value={s.acceptance_criteria.join('\n')}
                        onChange={(e) => patch(s.ref, { acceptance_criteria: e.target.value.split('\n') })}
                      />
                    </Field>
                  </div>
                )}
              </div>
              <button className="iconbtn" title={tr('去掉这个子任务')} aria-label={tr('去掉这个子任务')} onClick={() => remove(s.ref)}>
                <Icon name="x" />
              </button>
            </div>
          </div>
        );
      })}
    </div>
  );
}

/** 定稿后 AI 给出的拆分建议 / 变更影响分析：生成中、失败、等确认三种状态。 */
export function ProposalPanel({ d, p, refresh }: { d: TabProps['d']; p: Proposal; refresh: () => Promise<unknown> }) {
  const ui = useUi();
  const confirmRun = useConfirmTicketRun();
  const chooseRun = useChooseTicketRun();
  const { projects } = useData();
  const t = d.ticket;
  const bound = projects.filter((x) => t.projects.some((b) => b.project_id === x.id));
  const choices = bound.length ? bound : projects;
  const what = p.kind === 'impact' ? tr('变更影响分析') : tr('拆分建议');
  const run = d.runs.find((r) => r.id === p.run_id);
  const [drafts, setDrafts] = useState<TaskDraft[]>(() => toDrafts(p.kind === 'impact' ? p.content?.new_tasks : p.content?.tasks, projects));
  const [impacts, setImpacts] = useState<TaskImpact[]>(() =>
    d.tasks
      .filter((k) => k.status !== 'cancelled')
      .map((k) => {
        const raw = (Array.isArray(p.content?.tasks) ? p.content.tasks : []) as Record<string, unknown>[];
        const hit = raw.find((x) => x && x.task_id === k.id);
        return {
          task_id: k.id,
          impact: hit?.impact === 'rework' ? 'rework' : 'none',
          instruction: typeof hit?.instruction === 'string' ? hit.instruction : '',
        };
      }),
  );
  const [busy, setBusy] = useState(false);

  const act = async (job: Promise<unknown>, ok: string) => {
    setBusy(true);
    const res = await ui.attempt(job, ok);
    setBusy(false);
    if (res !== undefined) await refresh();
  };
  const regenerate = async () => {
    const options = await chooseRun(t.id, p.kind, tr('重新生成'));
    if (options && await confirmRun()) await act(api.proposalRegenerate(t.id, options), tr('已重新提交，AI 正在生成{0}', what));
  };
  const discard = async () => {
    const body =
      p.kind === 'impact' ? tr('已有的子任务保持原样，不追加任何工作。确定这次变更不影响它们吗？') : tr('之后可以自己添加子任务，或再让 AI 拆一次。');
    if (await ui.confirm(tr('放弃这份{0}', what), body, tr('放弃'), true)) await act(api.proposalDiscard(p.id), tr('已放弃'));
  };

  if (p.status === 'running')
    return (
      <section className="task card" style={{ padding: 16 }}>
        <div className="row">
          <span className="live">
            <Ripple />
          </span>
          <b className="grow">{p.kind === 'impact' ? tr('AI 正在分析这次变更对已有子任务的影响…') : tr('AI 正在拆分子任务…')}</b>
          {run && (
            <>
              <a className="btn sm" href={`#/runs/${run.id}`}>
                <Icon name="term" size={13} />
                {tr('看实时日志')}
              </a>
              <button className="btn danger sm" disabled={busy} onClick={() => void act(api.runStop(run.id), tr('已停止'))}>
                <Icon name="stop" size={13} />
                {tr('停止')}
              </button>
            </>
          )}
        </div>
        <p className="dim" style={{ marginTop: 6 }}>
          {tr('只读模式，不改项目文件。出来之后在这里确认或修改，确认前不会创建子任务，也不能开始开发。')}
        </p>
      </section>
    );

  if (p.status === 'failed')
    return (
      <div className="callout cin">
        <Icon name="alert" size={15} />
        <div className="grow">
          <b>{what}{tr('没有生成出来：')}</b>
          {p.error}{' '}
          {run && (
            <a className="lnk" href={`#/runs/${run.id}`}>
              {tr('看那次运行 →')}
            </a>
          )}
          <div className="row" style={{ marginTop: 8 }}>
            <button className="btn sm" disabled={busy} onClick={() => void regenerate()}>
              <Icon name="resume" size={13} />
              {tr('重新生成')}
            </button>
            <button className="btn ghost sm" disabled={busy} onClick={() => void discard()}>
              {p.kind === 'impact' ? tr('不分析了，子任务保持原样') : tr('不用 AI 拆，自己添加')}
            </button>
          </div>
        </div>
      </div>
    );

  const badDraft = drafts.find((x) => !x.title.trim() || !x.project);
  const clean = (list: TaskDraft[]) => list.map((x) => ({ ...x, acceptance_criteria: x.acceptance_criteria.filter((c) => c.trim()) }));

  if (p.kind === 'split')
    return (
      <section className="task card" style={{ padding: 16 }}>
        <div className="sec-title">
          <Icon name="spark" size={15} />
          {tr('AI 拆分建议')}<small>{tr('可以改标题、类型、项目、Agent，或去掉不要的')}</small>
        </div>
        {drafts.length ? <DraftList drafts={drafts} setDrafts={setDrafts} choices={choices} /> : <p className="dim">{tr('建议里没有子任务了。可以重新生成，或放弃后自己添加。')}</p>}
        <div className="row" style={{ marginTop: 14 }}>
          <button className="btn ghost sm" disabled={busy} onClick={() => void discard()}>
            {tr('放弃建议，自己添加')}
          </button>
          <button className="btn sm" disabled={busy} onClick={() => void regenerate()}>
            <Icon name="resume" size={13} />
            {tr('重新生成')}
          </button>
          <span className="grow" />
          <button
            className="btn primary"
            disabled={busy || !drafts.length || !!badDraft}
            title={badDraft ? tr('每个子任务都要有标题和项目') : undefined}
            onClick={() => void act(api.splitApply(t.id, clean(drafts)), tr('已创建 {0} 个子任务', drafts.length))}
          >
            <Icon name="check" size={13} />
            {tr('确认拆分，创建')} {drafts.length} {tr('个子任务')}
          </button>
        </div>
      </section>
    );

  const reworkMissing = impacts.find((i) => i.impact === 'rework' && !i.instruction.trim());
  return (
    <section className="task card" style={{ padding: 16 }}>
      <div className="sec-title">
        <Icon name="spark" size={15} />
        {tr('变更影响分析')}<small>{t.change_reason}</small>
      </div>
      {p.content?.summary && <p style={{ marginBottom: 10 }}>{p.content.summary}</p>}
      <div className="splits">
        {impacts.map((i) => {
          const k = d.tasks.find((x) => x.id === i.task_id);
          if (!k) return null;
          const set = (patch: Partial<TaskImpact>) => setImpacts(impacts.map((x) => (x.task_id === i.task_id ? { ...x, ...patch } : x)));
          return (
            <div key={i.task_id} className="sp-item">
              <KindStamp kind={k.kind} lg />
              <div className="grow">
                <div className="row">
                  <b className="grow ell">{k.title}</b>
                  <TaskStatusTag status={k.status} />
                  <Seg
                    value={i.impact}
                    onChange={(v) => set({ impact: v })}
                    options={[
                      ['none', tr('不受影响')],
                      ['rework', tr('要追加工作')],
                    ]}
                  />
                </div>
                {i.impact === 'rework' && (
                  <>
                    <textarea
                      className="textarea"
                      rows={3}
                      style={{ marginTop: 8 }}
                      placeholder={tr('要追加做什么（会交给 Agent）')}
                      value={i.instruction}
                      onChange={(e) => set({ instruction: e.target.value })}
                      aria-label={tr('追加的工作')}
                    />
                    <small className="dim">
                      {['pending', 'blocked'].includes(k.status)
                        ? tr('还没开始：补进任务说明，首轮就按新需求做。')
                        : k.status === 'merged'
                          ? tr('已经合并：会另开一个子任务做增量。')
                          : tr('已经做过：标为「已打回」，在原来的 worktree 里增量返工。')}
                    </small>
                  </>
                )}
              </div>
            </div>
          );
        })}
      </div>
      {drafts.length > 0 && (
        <>
          <div className="sec-title" style={{ marginTop: 16 }}>
            {tr('需要新增的子任务')}
          </div>
          <DraftList drafts={drafts} setDrafts={setDrafts} choices={choices} />
        </>
      )}
      <div className="row" style={{ marginTop: 14 }}>
        <button className="btn ghost sm" disabled={busy} onClick={() => void discard()}>
          {tr('这次变更不影响子任务')}
        </button>
        <button className="btn sm" disabled={busy} onClick={() => void regenerate()}>
          <Icon name="resume" size={13} />
          {tr('重新分析')}
        </button>
        <span className="grow" />
        <button
          className="btn primary"
          disabled={busy || !!reworkMissing || !!badDraft}
          title={reworkMissing ? tr('标了要追加工作的子任务，要写明做什么') : badDraft ? tr('新增的子任务都要有标题和项目') : undefined}
          onClick={() => void act(api.impactApply(t.id, impacts, clean(drafts)), tr('已确认，受影响的子任务等待返工'))}
        >
          <Icon name="check" size={13} />
          {tr('确认影响分析')}
        </button>
      </div>
    </section>
  );
}
