import { tr } from '../../lib/i18n';

import { useEffect, useState } from 'react';
import { api, type TemplateInfo } from '../../lib/api';
import { Icon } from '../../lib/Icon';
import { Modal, useUi } from '../../lib/ui';

/** 编辑一个 Prompt 模板：左边改，右边看用示例数据填出来的效果。 */
export function TemplateEditor({ tpl, onClose, onSaved }: { tpl: TemplateInfo; onClose: () => void; onSaved: (list: TemplateInfo[]) => void }) {
  const ui = useUi();
  const [text, setText] = useState(tpl.content);
  const [preview, setPreview] = useState<{ text: string; unknown_variables: string[] } | null>(null);

  // 停止输入 300ms 后刷新预览
  useEffect(() => {
    let stale = false;
    const timer = setTimeout(() => {
      api.promptPreview(tpl.name, text).then(
        (p) => !stale && setPreview(p),
        () => undefined,
      );
    }, 300);
    return () => {
      stale = true;
      clearTimeout(timer);
    };
  }, [tpl.name, text]);

  const save = async (content: string | null) => {
    const unknown = content === null ? [] : (preview?.unknown_variables ?? []);
    if (
      unknown.length &&
      !(await ui.confirm(tr('模板里有不认识的变量'), tr('{0} 不会被替换，会原样发给 Agent。仍然保存吗？', unknown.map((v) => `{{${v}}}`).join(tr('、'))), tr('仍然保存')))
    )
      return;
    const list = await ui.attempt(api.promptSave(tpl.name, content), content === null ? tr('已恢复默认模板') : tr('模板已保存，下一次运行生效'));
    if (list) onSaved(list);
  };

  return (
    <Modal
      title={tr('Prompt 模板 · {0}', tpl.title)}
      hint={tpl.description}
      width={1040}
      onClose={onClose}
      footer={
        <>
          <button className="btn ghost" disabled={text === tpl.default} onClick={() => setText(tpl.default)} title={tr('把编辑框里的内容换回内置模板（还要点保存）')}>
            {tr('填回默认内容')}
          </button>
          {tpl.customized && (
            <button className="btn" onClick={() => void save(null)}>
              {tr('恢复默认并保存')}
            </button>
          )}
          <span className="grow" />
          <button className="btn" onClick={onClose}>
            {tr('取消')}
          </button>
          <button className="btn primary" disabled={!text.trim() || text === tpl.content} onClick={() => void save(text)}>
            {tr('保存')}
          </button>
        </>
      }
    >
      <div className="row" style={{ flexWrap: 'wrap', marginBottom: 8 }}>
        <span className="dim">{tr('可用变量（点击追加到末尾）：')}</span>
        {tpl.variables.map((v) => (
          <button key={v} className="tag line mono" onClick={() => setText((x) => `${x}{{${v}}}`)}>
            {`{{${v}}}`}
          </button>
        ))}
      </div>
      <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 12 }}>
        <textarea className="textarea mono" style={{ minHeight: 420 }} value={text} onChange={(e) => setText(e.target.value)} aria-label={tr('模板内容')} />
        <div>
          <pre className="plain boxed" style={{ minHeight: 420, maxHeight: 520, overflow: 'auto', margin: 0, whiteSpace: 'pre-wrap' }} aria-label={tr('预览')}>
            {preview?.text ?? tr('生成预览中…')}
          </pre>
        </div>
      </div>
      <p className="dim" style={{ marginTop: 8 }}>
        {tr('右边是用示例数据填出来的效果。')}
        {['review', 'split', 'impact'].includes(tpl.name) && tr('末尾的输出格式由系统固定追加，不在模板里，改模板不会让结果解析失败。')}
        {preview && preview.unknown_variables.length > 0 && (
          <span style={{ color: 'var(--cinnabar)' }}> {tr('不认识的变量：')}{preview.unknown_variables.map((v) => `{{${v}}}`).join(tr('、'))}</span>
        )}
      </p>
    </Modal>
  );
}

export function PromptTemplates() {
  const [list, setList] = useState<TemplateInfo[] | null>(null);
  const [editing, setEditing] = useState<TemplateInfo | null>(null);
  useEffect(() => {
    api.promptTemplates().then(setList, () => setList([]));
  }, []);
  return (
    <div className="card">
      {list === null && (
        <div className="srow">
          <div>
            <p>{tr('读取中…')}</p>
          </div>
        </div>
      )}
      {(list ?? []).map((tpl) => (
        <div className="srow" key={tpl.name}>
          <div>
            <b>{tpl.title}</b>
            <p>{tpl.description}</p>
          </div>
          <div className="sctl">
            {tpl.customized && <span className="tag tide">{tr('已自定义')}</span>}
            <button className="btn sm" onClick={() => setEditing(tpl)}>
              <Icon name="edit" size={13} />
              {tr('编辑')}
            </button>
          </div>
        </div>
      ))}
      {editing && (
        <TemplateEditor
          key={editing.name}
          tpl={editing}
          onClose={() => setEditing(null)}
          onSaved={(l) => {
            setList(l);
            setEditing(null);
          }}
        />
      )}
    </div>
  );
}
