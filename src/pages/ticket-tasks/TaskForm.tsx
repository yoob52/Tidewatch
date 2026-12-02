import { tr } from '../../lib/i18n';
import { useState } from 'react';
import { api, type TaskInput } from '../../lib/api';
import { useData } from '../../lib/data';
import { effortLevels } from '../../lib/runOptions';

import { AGENTS, Field, KindStamp, PERMISSIONS, TASK_KIND, useUi } from '../../lib/ui';
import type { TabProps } from '../Ticket';

export function TaskForm({ d, onDone }: { d: TabProps['d']; onDone: (created: boolean) => void }) {
  const { projects, providers, settings } = useData();
  const ui = useUi();
  const t = d.ticket;
  const bound = projects.filter((p) => t.projects.some((x) => x.project_id === p.id));
  const choices = bound.length ? bound : projects;
  const [f, setF] = useState<TaskInput>({
    ticket_id: t.id,
    kind: t.type === 'bug' ? 'bug' : t.type === 'feature_frontend' ? 'frontend' : 'backend',
    project_id: choices[0]?.id ?? '',
    title: t.title,
    spec_md: d.versions[d.versions.length - 1]?.content_md ?? '',
    acceptance_criteria: t.acceptance_criteria,
    agent: null,
    provider_id: null,
    model: null,
    permission_profile: null,
    reasoning_effort: null,
    depends_on: [],
    api_doc_deps: [],
  });
  const set = (patch: Partial<TaskInput>) => setF((x) => ({ ...x, ...patch }));
  const effort = effortLevels(f.agent ?? t.default_agent ?? projects.find((p) => p.id === f.project_id)?.default_agent ?? settings.default_agent);
  const deps = d.tasks.filter((k) => k.status !== 'cancelled');

  const submit = async () => {
    if (await ui.attempt(api.taskCreate(f), tr('已创建子任务'))) onDone(true);
  };

  return (
    <section className="task card" style={{ padding: 16 }}>
      <div className="form">
        <div className="form-grid">
          <Field label={tr('类型')}>
            <div className="pick">
              {Object.entries(TASK_KIND).map(([k, v]) => (
                <button key={k} className={f.kind === k ? 'on' : ''} onClick={() => set({ kind: k as TaskInput['kind'] })}>
                  <KindStamp kind={k} />
                  {v.name}
                </button>
              ))}
            </div>
          </Field>
          <Field label={tr('项目')}>
            <select className="input" value={f.project_id} onChange={(e) => set({ project_id: e.target.value })}>
              {choices.length === 0 && <option value="">{tr('还没有注册项目')}</option>}
              {choices.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
            </select>
          </Field>
        </div>
        <Field label={tr('标题')}>
          <input className="input" value={f.title} onChange={(e) => set({ title: e.target.value })} />
        </Field>
        <Field label={tr('任务说明')} hint={tr('会拼进给 Agent 的 Prompt；默认是当前 PRD')}>
          <textarea className="textarea mono" rows={8} value={f.spec_md} onChange={(e) => set({ spec_md: e.target.value })} />
        </Field>
        <Field label={tr('验收标准')} hint={tr('每行一条')}>
          <textarea
            className="textarea"
            rows={3}
            value={f.acceptance_criteria.join('\n')}
            onChange={(e) => set({ acceptance_criteria: e.target.value.split('\n') })}
          />
        </Field>
        <div className="form-grid">
          <Field label="Agent" hint={tr('不选则用工单 / 项目 / 全局默认')}>
            <select className="input" value={f.agent ?? ''} onChange={(e) => set({ agent: e.target.value || null })}>
              <option value="">{tr('跟随默认')}</option>
              {Object.entries(AGENTS).map(([k, v]) => (
                <option key={k} value={k}>
                  {v.name}
                </option>
              ))}
            </select>
          </Field>
          <Field label="Provider">
            <select className="input" value={f.provider_id ?? ''} onChange={(e) => set({ provider_id: e.target.value || null })}>
              <option value="">{tr('跟随默认')}</option>
              {providers.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
            </select>
          </Field>
          <Field label={tr('模型')} hint={tr('可选')}>
            <input className="input mono" value={f.model ?? ''} onChange={(e) => set({ model: e.target.value || null })} placeholder={tr('跟随 Provider 默认')} />
          </Field>
          <Field label={tr('思考程度')} hint={tr('可选')}>
            <select className="input" disabled={!effort.length} value={f.reasoning_effort && effort.includes(f.reasoning_effort) ? f.reasoning_effort : ''}
              onChange={(e) => set({ reasoning_effort: e.target.value || null })}>
              <option value="">{effort.length ? tr('跟随 Agent 默认') : tr('此 Agent 不支持单独设置思考程度')}</option>
              {effort.map((level) => (
                <option key={level} value={level}>
                  {level}
                </option>
              ))}
            </select>
          </Field>
          <Field label={tr('权限档位')}>
            <select className="input" value={f.permission_profile ?? ''} onChange={(e) => set({ permission_profile: e.target.value || null })}>
              <option value="">{tr('跟随全局默认')}</option>
              {PERMISSIONS.map((p) => (
                <option key={p} value={p}>
                  {p}
                </option>
              ))}
            </select>
          </Field>
        </div>
        {deps.length > 0 && (
          <Field label={tr('依赖')} hint={tr('被依赖的子任务跑完后才能开始')}>
            <div className="pick">
              {deps.map((k) => (
                <button
                  key={k.id}
                  className={f.depends_on.includes(k.id) ? 'on' : ''}
                  onClick={() => {
                    const depends_on = f.depends_on.includes(k.id) ? f.depends_on.filter((x) => x !== k.id) : [...f.depends_on, k.id];
                    set({ depends_on, api_doc_deps: (f.api_doc_deps ?? []).filter((x) => depends_on.includes(x)) });
                  }}
                >
                  <KindStamp kind={k.kind} />
                  {k.title}
                </button>
              ))}
            </div>
            {f.depends_on.some((id) => deps.find((k) => k.id === id)?.kind === 'backend') && (
              <label className="row" style={{ marginTop: 8, cursor: 'pointer' }}>
                <input
                  type="checkbox"
                  checked={(f.api_doc_deps ?? []).length > 0}
                  onChange={(e) =>
                    set({ api_doc_deps: e.target.checked ? f.depends_on.filter((id) => deps.find((k) => k.id === id)?.kind === 'backend') : [] })
                  }
                />
                {tr('后端写出接口文档就可以开始，不用等它做完')}
              </label>
            )}
          </Field>
        )}
        <div className="row">
          <span className="grow" />
          <button className="btn" onClick={() => onDone(false)}>
            {tr('取消')}
          </button>
          <button className="btn primary" disabled={!f.project_id || !f.title.trim()} onClick={() => void submit()}>
            {tr('创建子任务')}
          </button>
        </div>
      </div>
    </section>
  );
}
