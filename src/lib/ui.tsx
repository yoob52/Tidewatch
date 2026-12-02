import { lang, setLang, tr, typedOnPage, type Lang } from './i18n';
// 共享常量与小组件；类名沿用 prototype-v2 的样式表。
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { parseTs } from './format';
import { Icon } from './Icon';
import type { IconName } from './icons';
import { onEngine, type EngineEvent, type Priority, type RunStatus, type TaskStatus, type TicketStatus, type TicketType } from './api';

export const STAGES: { id: TicketStatus; name: string; num: string; hint: string; mine?: boolean }[] = [
  { id: 'draft', name: tr('草稿'), num: tr('一'), hint: tr('随意编辑') },
  { id: 'ai_review', name: tr('AI 预审'), num: tr('二'), hint: tr('Agent 读 PRD') },
  { id: 'human_review', name: tr('人工审核'), num: tr('三'), hint: tr('等你处理问题'), mine: true },
  { id: 'finalized', name: tr('已定稿'), num: tr('四'), hint: tr('PRD 已锁定') },
  { id: 'developing', name: tr('开发中'), num: tr('五'), hint: tr('Agent 执行') },
  { id: 'acceptance', name: tr('验收中'), num: tr('六'), hint: tr('等你看 Diff'), mine: true },
  { id: 'done', name: tr('已完成'), num: tr('七'), hint: tr('已合并') },
];

export const STAGE_NAME: Record<TicketStatus, string> = {
  draft: tr('草稿'),
  ai_review: tr('AI 预审'),
  human_review: tr('人工审核'),
  finalized: tr('已定稿'),
  developing: tr('开发中'),
  acceptance: tr('验收中'),
  done: tr('已完成'),
  cancelled: tr('已取消'),
};

export function stageTone(s: TicketStatus): string {
  if (s === 'human_review' || s === 'acceptance') return 'cin';
  if (s === 'done') return 'moss';
  if (s === 'developing' || s === 'ai_review') return 'tide';
  return '';
}

export const TYPES: Record<TicketType, { ch: string; cls: string; name: string }> = {
  feature_backend: { ch: tr('后'), cls: 'be', name: tr('后端需求') },
  feature_frontend: { ch: tr('前'), cls: 'fe', name: tr('前端需求') },
  feature_mixed: { ch: tr('混'), cls: 'mix', name: tr('前后端混合') },
  bug: { ch: tr('虫'), cls: 'bug', name: 'Bug' },
  chore: { ch: tr('杂'), cls: 'chore', name: tr('杂项') },
};

export const PRIO: Record<Priority, string> = { urgent: tr('紧急'), high: tr('高'), medium: tr('中'), low: tr('低') };

/** `install`：命令行版的安装命令。观澜调用的是 CLI，桌面版 App（如 Codex Desktop）不会把命令放进 PATH。 */
export const AGENTS: Record<string, { name: string; g: string; short: string; install?: string }> = {
  claude_code: { name: 'Claude Code', g: 'cc', short: 'CC', install: 'npm i -g @anthropic-ai/claude-code' },
  codex: { name: 'Codex', g: 'cx', short: 'CX', install: 'npm i -g @openai/codex' },
  opencode: { name: 'OpenCode', g: 'oc', short: 'OC', install: 'npm i -g opencode-ai' },
  gemini: { name: 'Gemini CLI', g: 'gm', short: 'GM', install: 'npm i -g @google/gemini-cli' },
  aider: { name: 'Aider', g: 'ad', short: 'AD', install: 'pip install aider-chat' },
  mock: { name: tr('演示 Agent'), g: 'ds', short: tr('演') },
};

export const TASK_KIND: Record<string, { ch: string; cls: string; name: string; short: string }> = {
  backend: { ch: tr('后'), cls: 'be', name: tr('后端'), short: 'BE' },
  frontend: { ch: tr('前'), cls: 'fe', name: tr('前端'), short: 'FE' },
  bug: { ch: tr('虫'), cls: 'bug', name: 'Bug', short: 'BUG' },
  doc: { ch: tr('文'), cls: 'chore', name: tr('文档'), short: 'DOC' },
};

export const TASK_STATUS: Record<TaskStatus, [string, string]> = {
  pending: [tr('待开始'), 'dim'],
  blocked: [tr('等依赖'), 'dim'],
  queued: [tr('排队'), 'dim'],
  running: [tr('运行中'), 'tide'],
  review: [tr('待验收'), 'cin'],
  changes_requested: [tr('已打回'), 'amber'],
  accepted: [tr('已通过'), 'moss'],
  merged: [tr('已合并'), 'moss'],
  failed: [tr('失败'), 'cin'],
  stopped: [tr('已停止'), 'amber'],
  cancelled: [tr('已取消'), 'dim'],
};

export const RUN_STATUS: Record<RunStatus, [string, string]> = {
  queued: [tr('排队'), ''],
  starting: [tr('启动中'), 'tide'],
  running: [tr('运行中'), 'tide'],
  finalizing: [tr('收尾中'), 'tide'],
  stopping: [tr('停止中'), 'amber'],
  succeeded: [tr('完成'), 'moss'],
  failed: [tr('失败'), 'cin'],
  stopped: [tr('已停止'), 'amber'],
  orphaned: [tr('中断'), 'amber'],
};

export const PERMISSIONS = ['read_only', 'workspace_write', 'full_auto'] as const;

/** 运行的用途。预审 / 拆分 / 影响分析是工单级的，不属于某个子任务。 */
export const PURPOSE: Record<string, string> = {
  dev: tr('开发'),
  rework: tr('返工'),
  test_fix: tr('自动修复'),
  code_review: tr('AI 交叉审查'),
  review: tr('AI 预审'),
  split: tr('拆分子任务'),
  impact: tr('变更影响分析'),
};

/** 运行在列表里显示的名字：子任务标题；工单级运行显示「用途 · 工单标题」。 */
export function runTitle(r: { task_id: string | null; purpose: string; task_title?: string | null; ticket_title?: string | null }): string {
  if (r.task_id) return r.task_title ?? r.ticket_title ?? tr('已删除的子任务');
  return `${PURPOSE[r.purpose] ?? r.purpose} · ${r.ticket_title ?? tr('已删除的工单')}`;
}

export const runActive = (s: RunStatus) => ['starting', 'running', 'finalizing', 'stopping'].includes(s);

export function Stamp({ type, lg }: { type: TicketType; lg?: boolean }) {
  const t = TYPES[type] ?? TYPES.chore;
  return (
    <span className={`stamp ${t.cls}${lg ? ' lg' : ''}`} title={t.name}>
      {t.ch}
    </span>
  );
}

export function KindStamp({ kind, lg }: { kind: string; lg?: boolean }) {
  const k = TASK_KIND[kind] ?? TASK_KIND.doc;
  return (
    <span className={`stamp ${k.cls}${lg ? ' lg' : ''}`} title={tr('{0}子任务', k.name)}>
      {k.ch}
    </span>
  );
}

export function Prio({ p }: { p: Priority }) {
  return (
    <span className={`prio ${p}`}>
      <i />
      {PRIO[p] ?? p}
    </span>
  );
}

export function AgentTag({ agent, glyphOnly }: { agent: string; glyphOnly?: boolean }) {
  const g = AGENTS[agent] ?? { name: agent, g: 'ds', short: agent.slice(0, 2).toUpperCase() };
  return (
    <span className="agent" title={g.name}>
      <span className={`glyph ${g.g}`}>{g.short}</span>
      {!glyphOnly && g.name}
    </span>
  );
}

export function Ripple() {
  return (
    <span className="ripple">
      <i />
      <i />
      <i />
      <i />
    </span>
  );
}

export function Tag({ tone = '', icon, children }: { tone?: string; icon?: IconName; children: ReactNode }) {
  return (
    <span className={`tag ${tone}`}>
      {icon && <Icon name={icon} size={11} />}
      {children}
    </span>
  );
}

export function TaskStatusTag({ status }: { status: TaskStatus }) {
  const [name, tone] = TASK_STATUS[status] ?? [status, ''];
  return (
    <span className={`tag ${tone === 'dim' ? '' : tone}`}>
      {status === 'running' && <Ripple />}
      {name}
    </span>
  );
}

export function RunStatusTag({ status }: { status: RunStatus }) {
  const [name, tone] = RUN_STATUS[status] ?? [status, ''];
  return (
    <span className={`tag ${tone}`}>
      {runActive(status) && <Ripple />}
      {name}
    </span>
  );
}

export function Empty({ icon, title, body, children }: { icon: IconName; title: string; body?: string; children?: ReactNode }) {
  return (
    <div className="empty">
      <Icon name={icon} size={28} />
      <b>{title}</b>
      {body && <p>{body}</p>}
      {children}
    </div>
  );
}

export function Seg<T extends string>({
  value,
  options,
  onChange,
  className = '',
}: {
  value: T;
  options: readonly (readonly [T, ReactNode])[];
  onChange: (v: T) => void;
  className?: string;
}) {
  return (
    <div className={`seg ${className}`}>
      {options.map(([k, label]) => (
        <button key={k} type="button" className={value === k ? 'on' : ''} onClick={() => onChange(k)}>
          {label}
        </button>
      ))}
    </div>
  );
}

export function Switch({ on, onChange, label }: { on: boolean; onChange: (v: boolean) => void; label?: string }) {
  return (
    <span
      className={`switch ${on ? 'on' : ''}`}
      role="switch"
      aria-checked={on}
      aria-label={label}
      tabIndex={0}
      onClick={() => onChange(!on)}
      onKeyDown={(e) => {
        if (e.key === ' ' || e.key === 'Enter') {
          e.preventDefault();
          onChange(!on);
        }
      }}
    />
  );
}

export function Field({ label, hint, children }: { label: string; hint?: ReactNode; children: ReactNode }) {
  return (
    <div className="field">
      <label>
        {label}
        {hint && <small> {hint}</small>}
      </label>
      {children}
    </div>
  );
}

// ---- 格式化（纯函数在 format.ts） ----

export { fmtDur, fmtTok, fmtCost, parseTs, runSeconds, localDay } from './format';





export function fmtAgo(ts: string | null | undefined, now = Date.now()): string {
  const t = parseTs(ts);
  if (t == null) return '—';
  const s = Math.max(0, (now - t) / 1000);
  if (s < 60) return tr('刚刚');
  if (s < 3600) return tr('{0} 分钟前', Math.floor(s / 60));
  if (s < 86400) return tr('{0} 小时前', Math.floor(s / 3600));
  if (s < 86400 * 7) return tr('{0} 天前', Math.floor(s / 86400));
  const d = new Date(t);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}


// ---- Markdown 渲染在 markdown.tsx ----

export { Inline, Md } from './markdown';

// ---- 提示、确认框、输入框 ----

interface Dialog {
  title: string;
  body?: ReactNode;
  ok: string;
  danger?: boolean;
  prompt?: { placeholder: string; required?: boolean; initial?: string };
  resolve: (v: string | null) => void;
}

interface UiApi {
  toast: (msg: string) => void;
  /** 出错时提示并返回 undefined。 */
  attempt: <T>(p: Promise<T>, okMsg?: string) => Promise<T | undefined>;
  confirm: (title: string, body: ReactNode, ok: string, danger?: boolean) => Promise<boolean>;
  prompt: (title: string, body: ReactNode, placeholder: string, ok?: string, required?: boolean, initial?: string) => Promise<string | null>;
  choose: <T>(render: (finish: (value: T | null) => void) => ReactNode) => Promise<T | null>;
}

const UiContext = createContext<UiApi | null>(null);

/** 切换界面语言；这一页上有没保存的输入时先确认，因为切换要重新加载。 */
export async function switchLang(ui: UiApi, next: Lang) {
  if (next === lang) return;
  if (typedOnPage() && !(await ui.confirm(tr('切换语言会重新加载页面'), tr('这一页上还没保存的输入会丢失。'), tr('仍然切换')))) return;
  setLang(next);
}

export function useUi(): UiApi {
  const ui = useContext(UiContext);
  if (!ui) throw new Error(tr('UiProvider 未挂载'));
  return ui;
}

export function UiProvider({ children }: { children: ReactNode }) {
  const [toasts, setToasts] = useState<{ id: number; msg: string }[]>([]);
  const [dialog, setDialog] = useState<Dialog | null>(null);
  const [text, setText] = useState('');
  const [choice, setChoice] = useState<ReactNode>(null);
  const seq = useRef(0);

  const toast = useCallback((msg: string) => {
    const id = ++seq.current;
    setToasts((t) => [...t.slice(-1), { id, msg }]);
    setTimeout(() => setToasts((t) => t.filter((x) => x.id !== id)), 4200);
  }, []);

  const api = useMemo<UiApi>(
    () => ({
      toast,
      attempt: async (p, okMsg) => {
        try {
          const v = await p;
          if (okMsg) toast(okMsg);
          return v;
        } catch (e) {
          toast(String(e));
          return undefined;
        }
      },
      confirm: (title, body, ok, danger) =>
        new Promise((resolve) => setDialog({ title, body, ok, danger, resolve: (v) => resolve(v !== null) })),
      prompt: (title, body, placeholder, ok = tr('确定'), required = false, initial = '') =>
        new Promise((resolve) => {
          setText(initial);
          setDialog({ title, body, ok, prompt: { placeholder, required }, resolve });
        }),
      choose: (render) =>
        new Promise((resolve) => setChoice(render((value) => {
          setChoice(null);
          resolve(value);
        }))),
    }),
    [toast],
  );

  const close = (v: string | null) => {
    dialog?.resolve(v);
    setDialog(null);
  };

  useEffect(() => {
    if (!dialog) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') close(null);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  });

  return (
    <UiContext.Provider value={api}>
      {children}
      {choice}
      <div id="overlay" onMouseDown={(e) => e.target === e.currentTarget && close(null)}>
        {dialog && (
          <div className="pop" style={{ width: dialog.prompt ? 480 : 440 }} role="dialog" aria-modal="true" aria-label={dialog.title}>
            <div className="pop-h">
              <h2>{dialog.title}</h2>
              {dialog.body && <p>{dialog.body}</p>}
            </div>
            <div className="pop-b">
              {dialog.prompt && (
                <textarea
                  className="textarea"
                  rows={4}
                  autoFocus
                  placeholder={dialog.prompt.placeholder}
                  value={text}
                  onChange={(e) => setText(e.target.value)}
                />
              )}
            </div>
            <div className="pop-f">
              <button className="btn" onClick={() => close(null)}>
                {tr('取消')}
              </button>
              <button
                className={`btn ${dialog.danger ? 'danger' : 'primary'}`}
                autoFocus={!dialog.prompt}
                disabled={!!dialog.prompt?.required && !text.trim()}
                onClick={() => close(dialog.prompt ? text.trim() : '')}
              >
                {dialog.ok}
              </button>
            </div>
          </div>
        )}
      </div>
      <div id="toasts">
        {toasts.map((t) => (
          <div key={t.id} className="toast">
            {t.msg}
          </div>
        ))}
      </div>
    </UiContext.Provider>
  );
}

/** 自定义内容的弹层（定稿、手动修改正文等）。点遮罩或按 Esc 关闭。 */
export function Modal({
  title,
  hint,
  width = 640,
  onClose,
  children,
  footer,
}: {
  title: string;
  hint?: ReactNode;
  width?: number;
  onClose: () => void;
  children: ReactNode;
  footer: ReactNode;
}) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  });
  return (
    <div className="modal-bg" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="pop" style={{ width }} role="dialog" aria-modal="true" aria-label={title}>
        <div className="pop-h">
          <h2>{title}</h2>
          {hint && <p>{hint}</p>}
        </div>
        <div className="pop-b">{children}</div>
        <div className="pop-f">{footer}</div>
      </div>
    </div>
  );
}

// ---- 数据加载 ----

/** 加载数据，并在引擎说「有变化」时重新加载。`deps` 变化时也重载。 */
export function useLoad<T>(load: () => Promise<T>, deps: unknown[] = [], refreshOn: (ev: EngineEvent) => boolean = (ev) => ev.type === 'changed') {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<string | null>(null);
  const loadRef = useRef(load);
  loadRef.current = load;
  const refreshRef = useRef(refreshOn);
  refreshRef.current = refreshOn;
  const gen = useRef(0);

  const reload = useCallback(() => {
    const mine = ++gen.current;
    return loadRef.current().then(
      (v) => {
        if (mine === gen.current) {
          setData(v);
          setError(null);
        }
      },
      (e) => {
        if (mine === gen.current) setError(String(e));
      },
    );
  }, []);

  useEffect(() => {
    void reload();
    let timer: ReturnType<typeof setTimeout> | null = null;
    const off = onEngine((ev) => {
      if (!refreshRef.current(ev) || timer) return;
      // 一次运行会连发很多「有变化」，合并成每 150ms 至多刷新一次
      timer = setTimeout(() => {
        timer = null;
        void reload();
      }, 150);
    });
    return () => {
      off();
      if (timer) clearTimeout(timer);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, deps);

  return { data, error, reload, setData };
}

/** 每秒跳一次，给「运行中」的计时用。 */
export function useNow(active: boolean): number {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    if (!active) return;
    setNow(Date.now());
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [active]);
  return now;
}

export function go(hash: string) {
  window.location.hash = hash;
}

