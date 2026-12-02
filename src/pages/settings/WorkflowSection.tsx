import { tr } from '../../lib/i18n';

import { useEffect, useState } from 'react';
import { WorkflowEditor, blankWorkflow, workflowSummary } from '../../components/WorkflowEditor';
import { api, type Workflow, type WorkflowInput } from '../../lib/api';
import { useConfig, useData } from '../../lib/data';
import { Icon } from '../../lib/Icon';
import { useUi } from '../../lib/ui';

/** 自定义工作流：流程模板按项目 / 类型 / 标签匹配工单，在主干上挂自己的环节。 */
export function WorkflowSection() {
  const ui = useUi();
  const { reload } = useData();
  const { projects } = useConfig();
  const [list, setList] = useState<Workflow[]>([]);
  const [presets, setPresets] = useState<WorkflowInput[]>([]);
  const [editing, setEditing] = useState<{ id: string | null; initial: WorkflowInput } | null>(null);
  const refresh = () => {
    void api.workflowList().then(setList, () => undefined);
    // 看板上的「待：环节」跟着变
    void reload();
  };
  useEffect(() => {
    void api.workflowList().then(setList, () => undefined);
    void api.workflowPresets().then(setPresets, () => undefined);
  }, []);
  const projectName = (id: string) => projects.find((p) => p.id === id)?.name ?? tr('已删除');
  const toggle = async (w: Workflow) => {
    await ui.attempt(api.workflowSave(w.id, { name: w.name, config: w.config, enabled: !w.enabled }));
    refresh();
  };
  const remove = async (w: Workflow) => {
    if (!(await ui.confirm(tr('删除流程模板「{0}」？', w.name), tr('已经建好的工单按自己的快照继续走，环节记录和时间线都留着；之后的新工单不再匹配它。'), tr('删除'), true))) return;
    await ui.attempt(api.workflowDelete(w.id));
    refresh();
  };
  return (
    <div className="card">
      {list.length === 0 && (
        <div className="srow">
          <div>
            <b>{tr('现在用的是内置流程')}</b>
            <p>{tr('可以按项目、工单类型、标签或优先级套用流程模板：在预审、定稿、开发、合并、完成之前加人工闸口、AI 审查或命令门禁，并覆盖自动开发等策略。')}</p>
          </div>
        </div>
      )}
      {list.map((w) => (
        <div className="srow" key={w.id}>
          <div>
            <b>{w.name}</b>
            <p>{workflowSummary(w, projectName)}</p>
          </div>
          <div className="sctl" style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
            {!w.enabled && <span className="tag amber">{tr('已停用')}</span>}
            <button className="btn sm" onClick={() => setEditing({ id: w.id, initial: { name: w.name, config: w.config, enabled: w.enabled } })}>
              {tr('编辑')}
            </button>
            <button className="btn sm ghost" onClick={() => setEditing({ id: null, initial: { name: tr('{0}（副本）', w.name), config: w.config, enabled: false } })}>
              {tr('复制')}
            </button>
            <button className="btn sm" onClick={() => void toggle(w)}>
              {w.enabled ? tr('停用') : tr('启用')}
            </button>
            <button className="btn sm ghost" onClick={() => void remove(w)} aria-label={tr('删除 {0}', w.name)}>
              <Icon name="x" size={13} />
            </button>
          </div>
        </div>
      ))}
      <div className="srow">
        <div>
          <b>{tr('添加流程模板')}</b>
          <p>{tr('改模板只影响之后建的工单；已有工单按建单时的快照走，可以在工单页手动换模板。')}</p>
        </div>
        <div className="sctl" style={{ display: 'flex', gap: 8, flexWrap: 'wrap', justifyContent: 'flex-end' }}>
          {presets.map((p) => (
            <button key={p.name} className="btn sm ghost" onClick={() => setEditing({ id: null, initial: p })} title={workflowSummary(p, projectName)}>
              {tr('从「{0}」开始', p.name)}
            </button>
          ))}
          <button className="btn sm" onClick={() => setEditing({ id: null, initial: blankWorkflow() })}>
            {tr('空白模板…')}
          </button>
        </div>
      </div>
      {editing && (
        <WorkflowEditor
          id={editing.id}
          initial={editing.initial}
          onClose={() => setEditing(null)}
          onSaved={() => {
            setEditing(null);
            refresh();
          }}
        />
      )}
    </div>
  );
}
