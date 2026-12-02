// Agent 能力矩阵：各家命令行 Agent 在观澜里支持到哪一步，跟 crates/tidewatch-core/src/agent/ 里的适配器保持一致
import type { AgentKind, Detection } from '../../lib/api';
import { tr } from '../../lib/i18n';
import { Icon } from '../../lib/Icon';
import { AGENTS } from '../../lib/ui';

type Level = 'yes' | 'partial' | 'no';

export interface Capability {
  id: string;
  name: string;
  hint: string;
}

export const CAPABILITIES: Capability[] = [
  { id: 'events', name: tr('结构化事件'), hint: tr('输出 JSON 事件流，能看到工具调用、改了哪些文件') },
  { id: 'resume', name: tr('续接会话'), hint: tr('中断或追问后接着上一轮的会话继续') },
  { id: 'steer', name: tr('运行中引导'), hint: tr('运行时追加指令，不用停下重开') },
  { id: 'images', name: tr('参考图'), hint: tr('PRD 里的截图能作为图片发给 Agent') },
  { id: 'permission', name: tr('权限档位'), hint: tr('只读 / 可改 worktree / 全自动三档都能对应到 Agent 自己的沙箱') },
  { id: 'mcp', name: 'MCP', hint: tr('能接入观澜的 MCP 工具（读工单、回答问题）') },
  { id: 'cost', name: tr('花费上报'), hint: tr('运行结束时报告美元花费；没有的只按 Token 统计') },
  { id: 'effort', name: tr('推理强度'), hint: tr('可以按子任务设置推理强度') },
];

const MATRIX: Partial<Record<AgentKind, Record<string, Level>>> = {
  claude_code: { events: 'yes', resume: 'yes', steer: 'yes', images: 'yes', permission: 'yes', mcp: 'yes', cost: 'yes', effort: 'yes' },
  codex: { events: 'yes', resume: 'yes', steer: 'yes', images: 'yes', permission: 'yes', mcp: 'yes', cost: 'no', effort: 'yes' },
  opencode: { events: 'yes', resume: 'yes', steer: 'no', images: 'yes', permission: 'partial', mcp: 'yes', cost: 'yes', effort: 'no' },
  gemini: { events: 'yes', resume: 'yes', steer: 'no', images: 'partial', permission: 'yes', mcp: 'no', cost: 'no', effort: 'no' },
  aider: { events: 'no', resume: 'partial', steer: 'no', images: 'yes', permission: 'partial', mcp: 'no', cost: 'yes', effort: 'no' },
};

const LEVEL: Record<Level, { icon: 'check' | 'alert' | 'x'; tone: string; name: string }> = {
  yes: { icon: 'check', tone: 'moss', name: tr('支持') },
  partial: { icon: 'alert', tone: 'amber', name: tr('部分支持') },
  no: { icon: 'x', tone: '', name: tr('不支持') },
};

export function capability(agent: string, cap: string): Level {
  return MATRIX[agent as AgentKind]?.[cap] ?? 'no';
}

export function AgentMatrix({ agents }: { agents: Detection[] | null }) {
  const kinds = Object.keys(MATRIX) as AgentKind[];
  const installed = new Set((agents ?? []).filter((a) => a.installed).map((a) => a.kind));
  return (
    <div className="card" style={{ marginTop: 12, overflowX: 'auto' }}>
      <table className="tbl cap-matrix">
        <thead>
          <tr>
            <th>{tr('能力')}</th>
            {kinds.map((k) => (
              <th key={k} className={installed.has(k) ? '' : 'dim'}>
                {AGENTS[k]?.name ?? k}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {CAPABILITIES.map((c) => (
            <tr key={c.id}>
              <td title={c.hint}>
                <b>{c.name}</b>
                <p>{c.hint}</p>
              </td>
              {kinds.map((k) => {
                const l = LEVEL[capability(k, c.id)];
                return (
                  <td key={k} className={installed.has(k) ? '' : 'dim'} title={l.name} aria-label={l.name}>
                    <span className={`tag ${l.tone}`}>
                      <Icon name={l.icon} size={11} />
                    </span>
                  </td>
                );
              })}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
