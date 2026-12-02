import { tr } from '../../lib/i18n';

import { useEffect, useState } from 'react';
import { api, type ApiStatus, type Member, type Settings } from '../../lib/api';
import { Icon } from '../../lib/Icon';
import { Modal, Switch, useUi } from '../../lib/ui';

export const ROLE_HINT: Record<Member['role'], string> = {
  owner: tr('全部操作，含合并和以 full_auto 开始'),
  member: tr('建单、评论、开始 / 停止、验收、回答问题'),
  viewer: tr('只读'),
};

/** 本地 HTTP / MCP 接口的开关，以及能带令牌访问它的成员。 */
export function ApiSection({ settings, save }: { settings: Settings; save: (patch: Partial<Settings>) => Promise<void> }) {
  const ui = useUi();
  const [status, setStatus] = useState<ApiStatus | null>(null);
  const [members, setMembers] = useState<Member[]>([]);
  const [port, setPort] = useState(String(settings.api_port));
  const [name, setName] = useState('');
  const [role, setRole] = useState<Member['role']>('member');
  const [shown, setShown] = useState<{ name: string; token: string } | null>(null);

  const refresh = () => {
    api.apiStatus().then(setStatus, () => undefined);
    api.memberList().then(setMembers, () => undefined);
  };
  useEffect(refresh, [settings.api_enabled, settings.api_port, settings.api_remote]);
  useEffect(() => setPort(String(settings.api_port)), [settings.api_port]);

  const base = status?.running ? `http://127.0.0.1:${status.port}` : null;
  const savePort = () => {
    const n = Number(port);
    if (n === settings.api_port) return;
    if (!Number.isInteger(n) || n < 1024 || n > 65535) {
      ui.toast(tr('端口要在 1024 到 65535 之间'));
      setPort(String(settings.api_port));
      return;
    }
    void save({ api_port: n });
  };
  const setRemote = async (on: boolean) => {
    if (
      on &&
      !(await ui.confirm(
        tr('允许局域网里的其他设备访问？'),
        tr('打开后接口监听这台机器的所有网卡：同一网络里的人只要有成员令牌，就能读工单、开始运行。接口是明文 HTTP，令牌在网络上不加密，只在你信任的网络里打开。'),
        tr('打开'),
      ))
    )
      return;
    await save({ api_remote: on });
  };
  const create = async () => {
    const made = await ui.attempt(api.memberCreate(name, role));
    if (!made) return;
    setName('');
    setShown({ name: made.member.name, token: made.token });
    refresh();
  };
  const update = async (m: Member) => {
    await ui.attempt(api.memberUpdate(m));
    refresh();
  };
  const reset = async (m: Member) => {
    if (!(await ui.confirm(tr('重置「{0}」的令牌？', m.name), tr('旧令牌立刻失效，正在用它的脚本和网页要换成新的。'), tr('重置')))) return;
    const made = await ui.attempt(api.memberResetToken(m.id));
    if (made) setShown({ name: m.name, token: made.token });
    refresh();
  };
  const remove = async (m: Member) => {
    if (!(await ui.confirm(tr('删除成员「{0}」？', m.name), tr('它的令牌立刻失效；指派给它的工单变成未指派。'), tr('删除')))) return;
    await ui.attempt(api.memberDelete(m.id));
    refresh();
  };

  return (
    <div className="card">
      <div className="srow">
        <div>
          <b>{tr('本地接口（HTTP / MCP）')}</b>
          <p>
            {tr('打开后，脚本可以经 REST 读写工单；运行中的 Claude Code、Codex、OpenCode 会自动接上观澜的 MCP 服务，可以读当前工单、把只读任务委派给另一个 Agent、把拿不准的问题挂给你。默认关闭。')}
          </p>
          {settings.api_enabled && status?.running && (
            <p className="mono">
              {base}/api/v1 · {base}{tr('/mcp · 看板页')} {base}/
            </p>
          )}
          {settings.api_enabled && status?.error && <p style={{ color: 'var(--cinnabar)' }}>{status.error}</p>}
        </div>
        <div className="sctl">
          <Switch on={settings.api_enabled} onChange={(v) => void save({ api_enabled: v })} label={tr('本地接口')} />
        </div>
      </div>
      <div className="srow">
        <div>
          <b>{tr('端口')}</b>
          <p>{tr('改端口后，已经在跑的 Agent 仍然连着旧地址，要到下一轮才用新的。')}</p>
        </div>
        <div className="sctl">
          <input className="input mono" style={{ width: 90 }} value={port} onChange={(e) => setPort(e.target.value)} onBlur={savePort} inputMode="numeric" aria-label={tr('接口端口')} />
        </div>
      </div>
      <div className="srow">
        <div>
          <b>{tr('允许局域网访问')}</b>
          <p>{tr('关着时只有这台机器能连。打开后同一网络里的人可以带成员令牌访问接口和看板页；明文 HTTP，不要在不信任的网络里打开。')}</p>
          {status?.remote && status.lan_urls.length > 0 && <p className="mono">{status.lan_urls.join(' · ')}</p>}
        </div>
        <div className="sctl">
          <Switch on={settings.api_remote} onChange={(v) => void setRemote(v)} label={tr('允许局域网访问')} />
        </div>
      </div>
      {settings.api_remote && (
        <div className="srow">
          <div className="callout cin" style={{ flex: 1 }}>
            <Icon name="alert" size={15} />
            <div>
              <b>{tr('局域网模式是明文 HTTP')}</b>
              <p>{tr('接口监听所有网卡，成员令牌和工单内容在网络上不加密。只在你信任的网络里打开；需要跨网络访问时，在前面放一个 HTTPS 反向代理（比如 Caddy、Nginx），让它转发到 127.0.0.1:{0}，再把这里关掉。', settings.api_port)}</p>
            </div>
          </div>
        </div>
      )}
      {members.map((m) => (
        <div className="srow" key={m.id}>
          <div>
            <b>{m.name}</b>
            <p>
              {ROLE_HINT[m.role]}
              {m.token_hint && <span className="mono"> {tr('· 令牌 …')}{m.token_hint}</span>}
              {m.last_seen_at ? tr(' · 最近访问 {0}', m.last_seen_at.slice(0, 16).replace('T', ' ')) : tr(' · 还没用过')}
            </p>
          </div>
          <div className="sctl" style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
            {m.disabled && <span className="tag amber">{tr('已停用')}</span>}
            <select className="input" style={{ width: 100 }} value={m.role} onChange={(e) => void update({ ...m, role: e.target.value as Member['role'] })} aria-label={tr('{0} 的角色', m.name)}>
              <option value="owner">owner</option>
              <option value="member">member</option>
              <option value="viewer">viewer</option>
            </select>
            <button className="btn sm" onClick={() => void update({ ...m, disabled: !m.disabled })}>
              {m.disabled ? tr('启用') : tr('停用')}
            </button>
            <button className="btn sm" onClick={() => void reset(m)}>
              {tr('重置令牌')}
            </button>
            <button className="btn sm ghost" onClick={() => void remove(m)} aria-label={tr('删除 {0}', m.name)}>
              <Icon name="x" size={13} />
            </button>
          </div>
        </div>
      ))}
      <div className="srow">
        <div>
          <b>{tr('添加成员')}</b>
          <p>{tr('每个成员一个令牌，用于 REST、MCP 和看板页。令牌只显示一次，数据库里只存它的摘要。运行中的 Agent 用的是每一轮单独签发的临时令牌，不需要在这里建成员。')}</p>
        </div>
        <div className="sctl" style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
          <input className="input" style={{ width: 130 }} value={name} onChange={(e) => setName(e.target.value)} placeholder={tr('名字')} aria-label={tr('成员名')} />
          <select className="input" style={{ width: 100 }} value={role} onChange={(e) => setRole(e.target.value as Member['role'])} aria-label={tr('角色')}>
            <option value="owner">owner</option>
            <option value="member">member</option>
            <option value="viewer">viewer</option>
          </select>
          <button className="btn sm" disabled={!name.trim()} onClick={() => void create()}>
            {tr('添加')}
          </button>
        </div>
      </div>
      {shown && (
        <Modal
          title={tr('「{0}」的令牌', shown.name)}
          hint={tr('只显示这一次。关掉之后看不到了，丢了只能重置。')}
          width={620}
          onClose={() => setShown(null)}
          footer={
            <>
              <span className="grow" />
              <button
                className="btn"
                onClick={() => {
                  void navigator.clipboard.writeText(shown.token).then(() => ui.toast(tr('已复制')));
                }}
              >
                {tr('复制')}
              </button>
              <button className="btn primary" onClick={() => setShown(null)}>
                {tr('我已保存')}
              </button>
            </>
          }
        >
          <pre className="plain boxed mono" style={{ whiteSpace: 'pre-wrap', wordBreak: 'break-all', margin: 0 }} aria-label={tr('令牌')}>
            {shown.token}
          </pre>
          <p className="dim" style={{ marginTop: 8 }}>
            {tr('用法：请求头带上')} <span className="mono">Authorization: Bearer {tr('<令牌>')}</span>{tr('。')}
          </p>
        </Modal>
      )}
    </div>
  );
}
