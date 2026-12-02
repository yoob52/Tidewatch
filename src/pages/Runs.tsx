import { tr } from '../lib/i18n';
// 运行面板：单栏（左列表 + 右时间线）或四格并行；每轮运行都能直接追加指令
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useVirtualizer } from '@tanstack/react-virtual';
import { api, effectiveGuard, onEngine, type FollowupMode, type RunDetail, type RunEvent, type RunRow, type Task } from '../lib/api';
import { useActiveTicket } from '../lib/activeTicket';
import { useData } from '../lib/data';
import { useStartTask } from '../lib/start';
import { Icon } from '../lib/Icon';
import {
  AGENTS,
  AgentTag,
  Empty,
  Inline,
  Ripple,
  RunStatusTag,
  TaskStatusTag,
  fmtCost,
  fmtDur,
  fmtTok,
  go,
  parseTs,
  runActive,
  runSeconds,
  useNow,
  useUi,
  runTitle,
} from '../lib/ui';

const str = (v: unknown) => (typeof v === 'string' ? v : v == null ? '' : JSON.stringify(v));

function LogItem({ e, start, raw }: { e: RunEvent; start: number | null; raw: boolean }) {
  const p = e.payload;
  const at = parseTs(e.ts);
  const time = <time>{start != null && at != null ? fmtDur((at - start) / 1000) : ''}</time>;
  const sys = (text: string, bad = false) => (
    <div className="logi sys" style={bad ? { color: 'var(--cinnabar)' } : undefined}>
      {time}
      <div>
        <Icon name={bad ? 'alert' : 'info'} size={12} />
        {text}
      </div>
    </div>
  );
  const tool = (name: string, arg: string, body: string, bad?: boolean, tag?: string) => (
    <div className="logi">
      {time}
      {body ? (
        <details className="toolc" open={bad}>
          <summary>
            <Icon name="right" size={12} />
            <b>{name}</b>
            <span className="arg mono">{arg}</span>
            {tag && <span className={`tag ${bad ? 'cin' : 'moss'}`}>{tag}</span>}
          </summary>
          <pre className="term">{body}</pre>
        </details>
      ) : (
        <div className="toolc flat">
          <Icon name="file" size={12} />
          <b>{name}</b>
          <span className="arg mono">{arg}</span>
          {tag && <span className={`tag ${bad ? 'cin' : 'moss'}`}>{tag}</span>}
        </div>
      )}
    </div>
  );
  if (raw) return tool(e.type, '', JSON.stringify(p, null, 2));
  switch (e.type) {
    case 'worktree':
      return sys(tr('worktree {0} · 分支 {1}', str(p.path), str(p.branch)));
    case 'spawned':
      return tool(tr('启动 Agent'), `pid ${str(p.pid)}`, str(p.command));
    case 'session_started':
      return sys(tr('会话 {0} · 模型 {1}', str(p.session_id).slice(0, 8), str(p.model) || tr('默认')));
    case 'text':
      return (
        <div className="logi msg">
          {time}
          <div className="bubble">
            <Inline text={str(p.text)} />
          </div>
        </div>
      );
    case 'steer':
      return (
        <div className="logi msg me">
          {time}
          <div className="bubble">
            <small>{tr('追加指令')}</small>
            <Inline text={str(p.text)} />
          </div>
        </div>
      );
    case 'followup':
      return sys(p.mode === 'restart' ? tr('追加指令（打断后重开）：{0}', str(p.text)) : tr('追加指令已排队，这一轮结束后接着做：{0}', str(p.text)));
    case 'followup_dropped':
      return sys(tr('运行已手动停止，排队的追加指令没有执行：{0}', str(p.text)));
    case 'thinking':
      return tool(tr('思考'), '', str(p.text));
    case 'tool_call':
      return tool(str(p.name) || tr('工具'), str(p.input).slice(0, 120), JSON.stringify(p.input, null, 2), !!p.danger, p.danger ? tr('危险：{0}', str(p.danger)) : undefined);
    case 'guard':
      return sys(str(p.message), true);
    case 'tool_result':
      return tool(tr('工具结果'), '', str(p.output), p.is_error === true, p.is_error === true ? tr('出错') : undefined);
    case 'command':
      if (p.done !== true) return tool(tr('运行'), str(p.command), p.danger ? str(p.command) : '', !!p.danger, p.danger ? tr('危险：{0}', str(p.danger)) : undefined);
      return tool(tr('运行'), str(p.command), str(p.output), p.exit_code !== 0 && p.exit_code != null, p.exit_code == null ? undefined : tr('退出码 {0}', str(p.exit_code)));
    case 'file_change':
      return tool({ add: tr('新建'), delete: tr('删除') }[str(p.kind)] ?? tr('修改'), str(p.path), '');
    case 'usage':
      return null;
    case 'finished':
      return p.summary ? (
        <div className="logi msg">
          {time}
          <div className="bubble">
            <Inline text={str(p.summary)} />
          </div>
        </div>
      ) : null;
    case 'error':
      return sys(str(p.message), true);
    case 'stderr':
      return tool('stderr', '', str(p.text), true);
    case 'commit':
      return sys(tr('已提交 {0}：{1}', str(p.commit).slice(0, 8), str(p.message)));
    case 'check_started':
      return sys(tr('开始检查 {0}：{1}', str(p.name), str(p.command)));
    case 'check_finished':
      return tool(
        tr('检查 {0}', str(p.name)),
        str(p.command),
        str(p.tail),
        p.exit_code !== 0,
        p.timed_out === true ? tr('超时') : tr('退出码 {0}', str(p.exit_code)),
      );
    case 'status':
      return sys(
        { finalizing: tr('Agent 已结束，正在提交并运行检查'), succeeded: tr('运行完成'), failed: tr('运行失败'), stopped: tr('已停止'), orphaned: tr('观澜退出时这次运行被中断') }[
          str(p.status)
        ] ?? str(p.status),
        p.status === 'failed',
      );
    default:
      return tool(e.type, '', str(p.line ?? p));
  }
}

function RunItem({ r, on, now }: { r: RunRow; on: boolean; now: number }) {
  const active = runActive(r.status);
  return (
    <a className={`ri ${on ? 'on' : ''}`} href={`#/runs/${r.id}`}>
      <div className="row">
        <AgentTag agent={r.agent} glyphOnly />
        <span className="key">{r.ticket_key ?? '—'}</span>
        <span className="tag line">{tr('第')} {r.number} {tr('次')}</span>
        <span className="grow" />
        <span className={`mono ${active ? 't-live' : 'dim'}`}>{r.status === 'queued' ? tr('排队') : fmtDur(runSeconds(r, now))}</span>
      </div>
      <b className="ell">{runTitle(r)}</b>
      <div className="row sub">
        {active ? <Ripple /> : <span className={`dot st-${r.status === 'succeeded' ? 'done' : r.status}`} />}
        <span className="grow ell">{r.error ?? (r.task_id ? r.summary : null) ?? ''}</span>
        <span className="mono">{fmtTok(r.input_tokens + r.cache_tokens + r.output_tokens)}</span>
      </div>
    </a>
  );
}

const MODES: { id: FollowupMode; label: string; hint: string }[] = [
  { id: 'queue', label: tr('排队'), hint: tr('等这一轮结束，再续接会话、带着这条指令开始下一轮。') },
  { id: 'steer', label: tr('立即发送'), hint: tr('直接送进运行中的会话，Agent 在当前这一轮里接着处理。') },
  { id: 'restart', label: tr('打断重开'), hint: tr('停掉这一轮，再续接会话、带着这条指令重新开始。') },
];

const OUTCOMES: Record<string, string> = {
  steered: tr('已送达运行中的 Agent'),
  queued: tr('已排队，这一轮结束后接着做'),
  restarting: tr('正在停止，结束后带着指令重新开始'),
  started: tr('已开始新的一轮'),
};

/** 追加指令输入框：运行中可以引导 / 打断重开 / 排队；已结束时续接会话开始新的一轮。 */
function Composer({ r, compact, onStarted }: { r: RunRow; compact?: boolean; onStarted: (id: string) => void }) {
  const ui = useUi();
  const { reload } = useData();
  const startTask = useStartTask();
  const live = runActive(r.status) || r.status === 'queued';
  const [text, setText] = useState('');
  const [mode, setMode] = useState<FollowupMode>('queue');
  const [canSteer, setCanSteer] = useState(false);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!live) return setCanSteer(false);
    let stale = false;
    const check = () => api.runCanSteer(r.id).then((v) => !stale && setCanSteer(v), () => {});
    void check();
    const t = window.setInterval(check, 3000);
    return () => {
      stale = true;
      window.clearInterval(t);
    };
  }, [r.id, live]);

  const effective: FollowupMode = mode === 'steer' && !canSteer ? 'queue' : mode;
  const hint = !live
    ? tr('以续接原会话 + 新指令的方式开始一次新的运行。')
    : mode === 'steer' && !canSteer
      ? tr('这轮运行此刻不能直接引导，将排到这一轮之后。')
      : MODES.find((m) => m.id === effective)?.hint;

  const send = async () => {
    const v = text.trim();
    if (!v || busy || !r.task_id) return;
    setBusy(true);
    try {
      if (!live) {
        // 和子任务页走同一个入口：full_auto 每次都要重新确认
        const run = await startTask({ id: r.task_id }, v);
        if (run) {
          setText('');
          onStarted(run.id);
        }
        return;
      }
      if (effective !== 'steer') {
        const plan = await ui.attempt(api.taskPlan(r.task_id, { instruction: v }));
        if (!plan) return;
        if (
          plan.permission === 'full_auto' &&
          !(await ui.confirm(tr('以 full_auto 运行'), tr('Agent 将不经确认执行任意命令。建议只在可丢弃的 worktree 中使用。'), tr('我了解风险，开始'), true))
        )
          return;
      }
      const res = await ui.attempt(api.runFollowup(r.id, v, effective));
      if (!res) return;
      setText('');
      ui.toast(OUTCOMES[res.outcome] ?? res.outcome);
      if (res.outcome === 'started' && res.run_id) onStarted(res.run_id);
      void reload();
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className={`composer ${compact ? 'compact' : ''}`}>
      <div className="cm-top">
        {live && (
          <div className="seg">
            {MODES.map((m) => (
              <button key={m.id} className={effective === m.id ? 'on' : ''} disabled={m.id === 'steer' && !canSteer} title={m.hint} onClick={() => setMode(m.id)}>
                {m.label}
              </button>
            ))}
          </div>
        )}
        <span className="dim ell">{hint}</span>
      </div>
      <div className="cm-row">
        <textarea
          rows={compact ? 1 : 2}
          value={text}
          placeholder={live ? tr('给 Agent 追加指令（Ctrl/⌘ + Enter 发送）') : tr('例如：把即将过期的角标改成橙色')}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
              e.preventDefault();
              void send();
            }
          }}
        />
        <button className="btn primary" disabled={!text.trim() || busy} onClick={() => void send()}>
          <Icon name="send" size={14} />
          {tr('发送')}
        </button>
      </div>
    </div>
  );
}

/** 一轮运行的头部、时间线、追加指令和状态条；四格模式下用紧凑版。 */
function RunView({ runId, compact, picker, onOpen, onSingle }: { runId: string; compact?: boolean; picker?: ReactNode; onOpen?: (id: string) => void; onSingle?: () => void }) {
  const { runs, providers, reload } = useData();
  const ui = useUi();
  const startTask = useStartTask();
  const [detail, setDetail] = useState<RunDetail | null>(null);
  // 列表只装最近的运行；链接指向更早的一轮时，用单独取回的那一轮，不拿别的运行顶替
  const current: RunRow | undefined = runs.find((r) => r.id === runId) ?? (detail?.run.id === runId ? detail.run : undefined);
  const [raw, setRaw] = useState(false);
  const logRef = useRef<HTMLDivElement>(null);
  const stick = useRef(true);
  const now = useNow(!!current && runActive(current.status));
  const open = (id: string) => (onOpen ? onOpen(id) : (window.location.hash = `#/runs/${id}`));

  // 先取全量，再把引擎推来的事件按序号接上；序号不连续就重新取一次
  useEffect(() => {
    setDetail(null);
    stick.current = true;
    let stale = false;
    const fetchAll = () =>
      api.runGet(runId).then(
        (d) => !stale && setDetail(d),
        (e) => !stale && ui.toast(String(e)),
      );
    void fetchAll();
    const off = onEngine((ev) => {
      if (ev.type === 'run_event' && ev.event.run_id === runId) {
        setDetail((d) => {
          if (!d) return d;
          const lastSeq = d.events.length ? d.events[d.events.length - 1].seq : 0;
          if (ev.event.seq <= lastSeq) return d;
          if (ev.event.seq !== lastSeq + 1) {
            void fetchAll();
            return d;
          }
          return { ...d, events: [...d.events, ev.event] };
        });
      } else if (ev.type === 'run_finished' && ev.run_id === runId) {
        void fetchAll();
      }
    });
    return () => {
      stale = true;
      off();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [runId]);

  // Agent 的最后一句话通常就是总结，不重复显示；用一遍扫描记下出现过的文本，避免逐条回头比对
  const events = useMemo(() => {
    const all = detail?.events ?? [];
    if (raw) return all;
    const texts = new Set<unknown>();
    const out: RunEvent[] = [];
    for (const e of all) {
      if (e.type === 'text') texts.add(e.payload.text);
      else if (e.type === 'finished' && texts.has(e.payload.summary)) continue;
      out.push(e);
    }
    return out;
  }, [detail?.events, raw]);

  const r = current && { ...current, ...(detail && detail.run.id === current.id ? { prompt: detail.run.prompt } : {}) };
  const active = !!r && runActive(r.status);
  // 时间线按行虚拟滚动：开头的 Prompt / 排队提示、事件、结尾的错误 / 工作中提示都是一行
  const head: ('prompt' | 'queued')[] = [];
  if (r?.prompt) head.push('prompt');
  if (r?.status === 'queued') head.push('queued');
  const tail: ('error' | 'typing')[] = [];
  if (r?.error && !active) tail.push('error');
  if (active) tail.push('typing');
  const rowCount = head.length + events.length + tail.length;
  const rowKey = (i: number): string | number =>
    i < head.length ? head[i] : i < head.length + events.length ? events[i - head.length].seq : tail[i - head.length - events.length];
  const virt = useVirtualizer({
    count: rowCount,
    getScrollElement: () => logRef.current,
    estimateSize: () => 32,
    overscan: 12,
    getItemKey: rowKey,
    paddingStart: compact ? 10 : 16,
    paddingEnd: compact ? 6 : 12,
  });

  useEffect(() => {
    if (stick.current && rowCount > 0) virt.scrollToIndex(rowCount - 1, { align: 'end' });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rowCount, raw]);

  if (!current || !r)
    return (
      <section className={`rmain ${compact ? 'compact' : ''}`}>
        {picker && <header className="rhead">{picker}</header>}
        <Empty icon="runs" title={tr('正在读取这轮运行')} body={tr('如果一直没有出现，这轮运行可能已经随工单删除。')} />
      </section>
    );

  const start = parseTs(r.started_at ?? r.queued_at);

  const stop = async () => {
    if (r.status !== 'queued' && !(await ui.confirm(tr('停止运行'), tr('会结束 Agent 的整个进程树。已做的改动留在 worktree 里，之后可以恢复原会话继续。'), tr('停止'), true))) return;
    if ((await ui.attempt(api.runStop(r.id), r.status === 'queued' ? tr('已移出队列') : tr('正在停止…'))) !== undefined) void reload();
  };
  const resume = async () => {
    if (!r.task_id) return;
    const run = await startTask({ id: r.task_id });
    if (run) open(run.id);
  };

  return (
    <section className={`rmain ${compact ? 'compact' : ''}`}>
      <header className="rhead">
        <div className="grow">
          <div className="row">
            {picker}
            {r.ticket_key && (
              <a className="key lnk" href={`#/ticket/${r.ticket_key}/tasks`}>
                {r.ticket_key}
              </a>
            )}
            {compact && <AgentTag agent={r.agent} glyphOnly />}
            <span className="tag line">{tr('第')} {r.number} {tr('次')}</span>
            <RunStatusTag status={r.status} />
            {!compact && r.permission && (
              <span className="tag line">
                <Icon name="shield" size={11} />
                {r.permission}
              </span>
            )}
            {!compact && r.resume_session_id && <span className="dim">{tr('续接会话')} {r.resume_session_id.slice(0, 8)}</span>}
          </div>
          <h2 className="ell">{runTitle(r)}</h2>
        </div>
        {active || r.status === 'queued' ? (
          <button className={`btn ${active ? 'danger' : ''} ${compact ? 'sm' : ''}`} disabled={r.status === 'stopping'} onClick={() => void stop()} title={tr('停止')}>
            <Icon name="stop" size={14} />
            {!compact && (r.status === 'queued' ? tr('取消排队') : tr('停止'))}
          </button>
        ) : !r.task_id ? (
          // 预审、拆分、智能创建这类工单级运行没有会话可续接，只能回工单重新发起
          r.ticket_key &&
          ['stopped', 'failed', 'orphaned'].includes(r.status) && (
            <a className="btn" href={`#/ticket/${r.ticket_key}`}>
              <Icon name="resume" size={14} />
              {!compact && tr('回工单重新发起')}
            </a>
          )
        ) : (
          ['stopped', 'failed', 'orphaned'].includes(r.status) && (
            <button className={`btn ${compact ? 'sm' : ''}`} onClick={() => void resume()} title={tr('恢复')}>
              <Icon name="resume" size={14} />
              {!compact && tr('恢复')}
            </button>
          )
        )}
        {compact ? (
          <a className="btn ghost sm" href={`#/runs/${r.id}`} title={tr('在单栏中打开')} onClick={onSingle}>
            <Icon name="ext" size={13} />
          </a>
        ) : (
          <button className={`btn ghost ${raw ? 'on' : ''}`} onClick={() => setRaw(!raw)}>
            <Icon name="code" size={14} />
            {raw ? tr('时间线') : tr('原始事件')}
          </button>
        )}
      </header>
      <div
        className="rlog"
        ref={logRef}
        style={{ paddingTop: 0, paddingBottom: 0 }}
        onScroll={(e) => {
          const el = e.currentTarget;
          stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
        }}
      >
        <div style={{ height: virt.getTotalSize(), position: 'relative', width: '100%', flexShrink: 0 }}>
          {virt.getVirtualItems().map((v) => {
            const i = v.index;
            const kind = i < head.length ? head[i] : i < head.length + events.length ? null : tail[i - head.length - events.length];
            let row: ReactNode;
            if (kind === 'prompt')
              row = (
                <div className="logi">
                  <time>00:00</time>
                  <details className="toolc">
                    <summary>
                      <Icon name="right" size={12} />
                      <b>Prompt</b>
                      <span className="arg">{(r.prompt ?? '').split('\n')[0].slice(0, 80)}</span>
                    </summary>
                    <pre className="plain">{r.prompt}</pre>
                  </details>
                </div>
              );
            else if (kind === 'queued')
              row = (
                <div className="logi msg">
                  <time />
                  <div className="bubble">{tr('等待空闲的并发名额。')}</div>
                </div>
              );
            else if (kind === 'error')
              row = (
                <div className="logi sys" style={{ color: 'var(--cinnabar)' }}>
                  <time />
                  <div>
                    <Icon name="alert" size={12} />
                    {r.error}
                  </div>
                </div>
              );
            else if (kind === 'typing')
              row = (
                <div className="logi typing">
                  <time />
                  <div>
                    <Ripple />
                    <span>{r.status === 'finalizing' ? tr('提交并运行检查') : r.status === 'stopping' ? tr('正在停止') : tr('Agent 工作中')}</span>
                  </div>
                </div>
              );
            else {
              const e = events[i - head.length];
              row = <LogItem e={e} start={start} raw={raw} />;
            }
            return (
              <div
                key={v.key}
                data-index={i}
                ref={virt.measureElement}
                className="rlog-row"
                style={{ position: 'absolute', top: 0, left: 0, width: '100%', transform: `translateY(${v.start}px)` }}
              >
                {row}
              </div>
            );
          })}
        </div>
      </div>
      {r.task_id && <Composer key={r.id} r={r} compact={compact} onStarted={open} />}
      <footer className="rfoot mono">
        <span>
          <AgentTag agent={r.agent} />
        </span>
        <span>
          <i>{tr('模型')}</i>
          {r.model ?? tr('默认')}
        </span>
        {!compact && (
          <span>
            <i>Provider</i>
            {providers.find((p) => p.id === r.provider_id)?.name ?? tr('本机登录态')}
          </span>
        )}
        {!compact && (
          <span title={r.agent_session_id ?? undefined}>
            <i>session</i>
            {r.agent_session_id ? `${r.agent_session_id.slice(0, 8)}…` : '—'}
          </span>
        )}
        <span className="grow" />
        <span>
          <i>{tr('耗时')}</i>
          <b>{fmtDur(runSeconds(r, now))}</b>
        </span>
        <span>
          <i>{tr('输入')}</i>
          <b>{fmtTok(r.input_tokens)}</b>
        </span>
        {!compact && r.cache_tokens > 0 && (
          <span title={tr('从缓存读取的输入，不计入「输入」')}>
            <i>{tr('缓存读取')}</i>
            <b>{fmtTok(r.cache_tokens)}</b>
          </span>
        )}
        <span>
          <i>{tr('输出')}</i>
          <b>{fmtTok(r.output_tokens)}</b>
        </span>
        <span title={r.cost_source === 'estimated' ? tr('按 Provider 价格估算') : r.cost_source === 'reported' ? tr('Agent 自报') : undefined}>
          <i>{tr('费用')}{r.cost_source === 'estimated' ? tr('（估）') : ''}</i>
          <b>{fmtCost(r.cost_usd)}</b>
        </span>
      </footer>
    </section>
  );
}

type Layout = 'stage' | 'grid' | 'single';
const LAYOUT_KEY = 'tw-runs-layout';
const PANES_KEY = 'tw-runs-panes';

function readPanes(): (string | null)[] {
  try {
    const v: unknown = JSON.parse(localStorage.getItem(PANES_KEY) ?? '[]');
    return Array.isArray(v) ? v.slice(0, 4).map((x) => (typeof x === 'string' ? x : null)) : [];
  } catch {
    return [];
  }
}

function LayoutSwitch({ layout, set }: { layout: Layout; set: (l: Layout) => void }) {
  return (
    <div className="seg">
      <button className={layout === 'stage' ? 'on' : ''} title={tr('按当前工单展示四格并发舞台')} onClick={() => set('stage')}>
        <Icon name="zap" size={13} />
        {tr('工单舞台')}
      </button>
      <button className={layout === 'grid' ? 'on' : ''} title={tr('四格并行')} onClick={() => set('grid')}>
        <Icon name="grid" size={13} />
        {tr('全量四格')}
      </button>
      <button className={layout === 'single' ? 'on' : ''} title={tr('单栏')} onClick={() => set('single')}>
        <Icon name="pane" size={13} />
        {tr('单栏')}
      </button>
    </div>
  );
}

const STAGE_WEIGHT: Record<Task['status'], number> = {
  running: 7,
  queued: 6,
  review: 5,
  changes_requested: 4,
  blocked: 3,
  pending: 2,
  failed: 2,
  stopped: 1,
  accepted: 1,
  merged: 0,
  cancelled: -1,
};

/** 当前工单并发舞台：按子任务组织运行槽位、已完成待验收槽位与依赖等待槽位。 */
function TicketStageGrid({ switcher, onSingle }: { switcher: ReactNode; onSingle: () => void }) {
  const { activeTicket, detail, detailLoading, reloadDetail } = useActiveTicket();
  const { projects, settings, reload } = useData();
  const ui = useUi();
  const startTask = useStartTask();
  const [stageMode, setStageMode] = useState<'grid' | 'focus'>('grid');
  const [focusedPane, setFocusedPane] = useState(0);
  const [paused, setPaused] = useState(false);

  useEffect(() => {
    let stale = false;
    api.schedulerStatus().then(
      (s) => !stale && setPaused(s.paused),
      () => undefined,
    );
    const off = onEngine((ev) => {
      if (ev.type === 'scheduler') setPaused(ev.paused);
    });
    return () => {
      stale = true;
      off();
    };
  }, []);

  const togglePause = async () => {
    const next = !paused;
    const res = await ui.attempt(
      next ? api.schedulerPause() : api.schedulerResume(),
      next ? tr('已暂停自动推流调度') : tr('已恢复自动推流调度'),
    );
    if (res) setPaused(res.paused);
  };

  const forceStart = async (task: Task) => {
    const run = await startTask(task, undefined, { ignore_deps: true });
    if (run) await Promise.all([reloadDetail(), reload()]);
  };

  if (!activeTicket) {
    return (
      <div className="page flush runs grid4">
        <div className="g4-bar">
          {switcher}
          <b>{tr('并发舞台')}</b>
        </div>
        <div className="page">
          <div className="card">
            <Empty icon="zap" title={tr('未选中工单')} body={tr('请在顶部选择一个工单，或切换到「全量四格 / 单栏」查看全部运行记录。')}>
              <a className="btn primary" href="#/overview">
                {tr('返回决策总览')}
              </a>
            </Empty>
          </div>
        </div>
      </div>
    );
  }

  const tasks = (detail?.tasks ?? []).filter((k) => k.status !== 'cancelled');
  const indexMap = new Map(tasks.map((k, i) => [k.id, `T-${i + 1}`]));
  const ordered = [...tasks].sort((a, b) => (STAGE_WEIGHT[b.status] ?? 0) - (STAGE_WEIGHT[a.status] ?? 0));
  const slots: (Task | null)[] = [0, 1, 2, 3].map((i) => ordered[i] ?? null);
  const runsByTask = new Map<string, string>();
  for (const r of detail?.runs ?? []) {
    if (r.task_id) runsByTask.set(r.task_id, r.id);
  }
  const runningCount = tasks.filter((k) => k.status === 'running' || k.status === 'queued').length;
  const reviewCount = tasks.filter((k) => k.status === 'review').length;
  const waitingCount = tasks.filter((k) => k.status === 'blocked' || k.status === 'pending').length;
  const projectName = (id: string) => projects.find((p) => p.id === id)?.name ?? '';

  return (
    <div className="page flush runs grid4">
      <div className="g4-bar">
        {switcher}
        <span className="key">{activeTicket.key}</span>
        <b className="ell" style={{ maxWidth: 220 }}>{activeTicket.title}</b>
        <span className="tag tide">{runningCount} {tr('运行中')}</span>
        {reviewCount > 0 && <span className="tag moss">{reviewCount} {tr('待验收')}</span>}
        {waitingCount > 0 && <span className="tag line">{waitingCount} {tr('等待依赖')}</span>}
        <span className="grow" />
        <button className={`btn sm ${paused ? 'primary' : ''}`} onClick={() => void togglePause()}>
          <Icon name={paused ? 'play' : 'pause'} size={12} />
          {paused ? tr('恢复推流') : tr('暂停推流')}
        </button>
        <div className="seg">
          <button className={stageMode === 'grid' ? 'on' : ''} onClick={() => setStageMode('grid')}>
            {tr('2×2 四格')}
          </button>
          <button className={stageMode === 'focus' ? 'on' : ''} onClick={() => setStageMode('focus')}>
            {tr('1+3 焦点')}
          </button>
        </div>
        <a className="btn ghost sm" href="#/dag">
          {tr('拓扑编排')}
        </a>
        <a className="btn ghost sm" href="#/accept">
          {tr('差异验收 →')}
        </a>
      </div>

      {detailLoading && !detail ? (
        <div className="page">
          <div className="card" style={{ padding: 28, textAlign: 'center', color: 'var(--ink-3)' }}>
            {tr('正在加载 {0} 并发舞台…', activeTicket.key)}
          </div>
        </div>
      ) : tasks.length === 0 ? (
        <div className="page">
          <div className="card">
            <Empty
              icon="dag"
              title={tr('当前工单还没有子任务')}
              body={tr('前往「02 任务拆解」拆分或创建子任务后，这里会实时展示多 Worktree 并发执行槽位。')}
            >
              <a className="btn primary" href="#/dag">
                {tr('前往任务拆解')}
              </a>
            </Empty>
          </div>
        </div>
      ) : (
        <div className={`g4 ${stageMode === 'focus' ? 'focus-mode' : ''}`}>
          {slots.map((task, i) => {
            const runId = task ? runsByTask.get(task.id) ?? null : null;
            const isLive = task?.status === 'running' || task?.status === 'queued';
            const isFocused = stageMode === 'focus' && focusedPane === i;
            const focusBtn = (
              <div className="row" style={{ gap: 4 }}>
                {task && (task.status === 'review' || task.status === 'accepted') && (
                  <button className="btn sm primary" onClick={() => go('#/accept')}>
                    {tr('去 Diff 验收 →')}
                  </button>
                )}
                <button
                  className={`btn sm ghost ${isFocused ? 'on' : ''}`}
                  title={isFocused ? tr('恢复四格') : tr('焦点放大')}
                  onClick={() => {
                    if (isFocused) setStageMode('grid');
                    else {
                      setFocusedPane(i);
                      setStageMode('focus');
                    }
                  }}
                >
                  {isFocused ? tr('四格') : tr('焦点')}
                </button>
              </div>
            );

            if (!task) {
              return (
                <div className={`g4-pane ${isFocused ? 'is-focused' : ''}`} key={i}>
                  <section className="rmain compact">
                    <header className="rhead">
                      <span className="dim">{tr('空闲槽位')} #{i + 1}</span>
                    </header>
                    <Empty icon="runs" title={tr('空闲槽位')} body={tr('可以在「02 任务拆解」添加新的并行子任务。')} />
                  </section>
                </div>
              );
            }

            if (runId && task.status !== 'blocked' && task.status !== 'pending') {
              return (
                <div className={`g4-pane ${isLive ? 'is-live' : ''} ${isFocused ? 'is-focused' : ''}`} key={task.id}>
                  <RunView key={runId} runId={runId} compact picker={focusBtn} onOpen={() => undefined} onSingle={onSingle} />
                </div>
              );
            }

            const depLabels = task.depends_on.map((depId) => {
              const dt = tasks.find((x) => x.id === depId);
              const apiOnly = (task.api_doc_deps ?? []).includes(depId);
              return `${indexMap.get(depId) ?? '?'} ${dt?.title ?? ''}${apiOnly ? ` (${tr('接口文档')})` : ''}`;
            });

            return (
              <div className={`g4-pane stage-wait ${isFocused ? 'is-focused' : ''}`} key={task.id}>
                <section className="rmain compact">
                  <header className="rhead">
                    <div className="row" style={{ gap: 6, minWidth: 0 }}>
                      <span className="key">{indexMap.get(task.id)}</span>
                      <b className="ell" style={{ fontSize: 12.5 }}>{task.title}</b>
                      <TaskStatusTag status={task.status} />
                    </div>
                    <span className="grow" />
                    {focusBtn}
                  </header>
                  <div className="stage-wait-body">
                    {(() => {
                      const g = effectiveGuard(task, settings);
                      return (
                        <div className="row dim mono" style={{ fontSize: 11, gap: 10, flexWrap: 'wrap' }}>
                          <span>{projectName(task.project_id)}</span>
                          <span>{task.agent ? (AGENTS[task.agent]?.name ?? task.agent) : tr('默认 Agent')}</span>
                          <span>{task.permission_profile ?? settings.default_permission}</span>
                          {g.budget_usd > 0 && <span>≤ ${g.budget_usd}</span>}
                          {g.stuck_minutes > 0 && <span>Guard {g.stuck_minutes}m</span>}
                        </div>
                      );
                    })()}
                    {depLabels.length > 0 ? (
                      <div className="stage-deps">
                        <div className="dim" style={{ fontSize: 11.5, marginBottom: 6 }}>
                          <Icon name="clock" size={12} /> {tr('等待前置依赖解锁：')}
                        </div>
                        <div className="row" style={{ flexWrap: 'wrap', gap: 6 }}>
                          {depLabels.map((lbl, idx) => (
                            <span key={idx} className="tag amber">{lbl}</span>
                          ))}
                        </div>
                      </div>
                    ) : (
                      <p className="dim" style={{ fontSize: 12.5, margin: 0 }}>
                        {tr('所有前置依赖已就绪，可以直接启动执行。')}
                      </p>
                    )}
                    <div className="row" style={{ gap: 8, marginTop: 'auto' }}>
                      {task.status === 'blocked' ? (
                        <button className="btn sm" onClick={() => void forceStart(task)}>
                          <Icon name="zap" size={12} />
                          {tr('强制提前启动')}
                        </button>
                      ) : (
                        <button
                          className="btn primary sm"
                          onClick={async () => {
                            const r = await startTask(task);
                            if (r) await Promise.all([reloadDetail(), reload()]);
                          }}
                        >
                          <Icon name="play" size={12} />
                          {tr('启动子任务')}
                        </button>
                      )}
                      <a className="btn ghost sm" href="#/dag">
                        {tr('编辑依赖')}
                      </a>
                    </div>
                  </div>
                </section>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

/** 四格并行：没手动选的窗格自动填进行中的运行，其次是最近的。 */
function RunGrid({ focus, switcher, onSingle }: { focus?: string; switcher: ReactNode; onSingle: () => void }) {
  const { runs } = useData();
  const [picked, setPicked] = useState(readPanes);
  const [stageMode, setStageMode] = useState<'grid' | 'focus'>('grid');
  const [focusedPane, setFocusedPane] = useState(0);
  const live = runs.filter((r) => runActive(r.status) || r.status === 'queued');
  const panes = useMemo(() => {
    const out = [0, 1, 2, 3].map((i) => picked[i] ?? null);
    // 链接点名的运行一定要显示，放在最后一个空格（没有就占右下角），左上留给进行中的运行。
    if (focus && !out.includes(focus)) {
      const k = out.lastIndexOf(null);
      out[k >= 0 ? k : 3] = focus;
    }
    const pool = [...live, ...runs.filter((r) => !live.includes(r))].map((r) => r.id);
    for (let i = 0; i < 4; i++) if (!out[i]) out[i] = pool.find((x) => !out.includes(x)) ?? null;
    return out;
  }, [picked, runs, live, focus]);
  const pick = (i: number, v: string | null) => {
    const next = [0, 1, 2, 3].map((k) => picked[k] ?? null);
    next[i] = v;
    localStorage.setItem(PANES_KEY, JSON.stringify(next));
    setPicked(next);
  };
  const picker = (i: number) => (
    <div className="row" style={{ gap: 4 }}>
      <select className="g4-pick" value={picked[i] ? (panes[i] ?? '') : ''} title={tr('选择这一格显示的运行')} onChange={(e) => pick(i, e.target.value || null)}>
        <option value="">{tr('自动')}</option>
        {runs.map((r) => (
          <option key={r.id} value={r.id}>
            {`${r.ticket_key ?? '—'} · ${tr('第')}${r.number}${tr('次')} · ${runTitle(r)}`}
          </option>
        ))}
      </select>
      <button
        className={`btn sm ghost ${stageMode === 'focus' && focusedPane === i ? 'on' : ''}`}
        title={stageMode === 'focus' && focusedPane === i ? tr('恢复四格') : tr('焦点放大')}
        onClick={() => {
          if (stageMode === 'focus' && focusedPane === i) {
            setStageMode('grid');
          } else {
            setFocusedPane(i);
            setStageMode('focus');
          }
        }}
      >
        {stageMode === 'focus' && focusedPane === i ? tr('四格') : tr('焦点')}
      </button>
    </div>
  );
  const liveIds = new Set(live.filter((r) => r.status !== 'queued').map((r) => r.id));
  return (
    <div className="page flush runs grid4">
      <div className="g4-bar">
        {switcher}
        <b>{tr('并行运行')}</b>
        <span className="tag tide">
          {live.length} {tr('进行中')}
        </span>
        <span className="grow" />
        <div className="seg">
          <button className={stageMode === 'grid' ? 'on' : ''} onClick={() => setStageMode('grid')}>
            {tr('2×2 四格')}
          </button>
          <button className={stageMode === 'focus' ? 'on' : ''} onClick={() => setStageMode('focus')}>
            {tr('1+3 焦点')}
          </button>
        </div>
        <span className="dim">{tr('每一格可以单独选择一轮运行，并直接给它追加指令。')}</span>
      </div>
      <div className={`g4 ${stageMode === 'focus' ? 'focus-mode' : ''}`}>
        {panes.map((pid, i) => (
          <div className={`g4-pane ${pid && liveIds.has(pid) ? 'is-live' : ''} ${stageMode === 'focus' && focusedPane === i ? 'is-focused' : ''}`} key={i}>
            {pid ? (
              <RunView key={pid} runId={pid} compact picker={picker(i)} onOpen={(id) => pick(i, id)} onSingle={() => onSingle()} />
            ) : (
              <section className="rmain compact">
                <header className="rhead">{picker(i)}</header>
                <Empty icon="runs" title={tr('空闲窗格')} body={tr('在工单的「子任务」页开始一个子任务，运行会出现在这里。')} />
              </section>
            )}
          </div>
        ))}
      </div>
    </div>
  );
}

export function RunsPage({ id }: { id?: string }) {
  const { runs } = useData();
  const [layout, setLayoutState] = useState<Layout>(() => {
    if (id) return 'single';
    const saved = localStorage.getItem(LAYOUT_KEY);
    return saved === 'single' || saved === 'grid' || saved === 'stage' ? saved : 'stage';
  });
  const setLayout = (l: Layout) => {
    localStorage.setItem(LAYOUT_KEY, l);
    setLayoutState(l);
    if (l === 'stage' && id) go('#/runs');
  };
  const now = useNow(runs.some((r) => runActive(r.status)));
  const switcher = <LayoutSwitch layout={layout} set={setLayout} />;
  if (layout === 'stage' && !id) return <TicketStageGrid switcher={switcher} onSingle={() => setLayout('single')} />;
  if (layout === 'grid') return <RunGrid focus={id} switcher={switcher} onSingle={() => setLayout('single')} />;

  const runId = id ?? runs[0]?.id;
  if (!runId)
    return (
      <div className="page flush runs grid4">
        <div className="g4-bar">
          {switcher}
          <b>{tr('运行')}</b>
        </div>
        <div className="page">
          <div className="card">
            <Empty icon="runs" title={tr('还没有运行')} body={tr('在工单的「子任务」页开始一个子任务，运行会出现在这里。')} />
          </div>
        </div>
      </div>
    );

  const act = runs.filter((r) => runActive(r.status) || r.status === 'queued');
  const hist = runs.filter((r) => !act.includes(r));
  return (
    <div className="page flush runs">
      <aside className="rlist">
        <div className="rl-top">{switcher}</div>
        <div className="rl-h">
          <span>{tr('进行中')}</span>
          <i>{act.length}</i>
        </div>
        {act.map((x) => (
          <RunItem key={x.id} r={x} on={x.id === runId} now={now} />
        ))}
        <div className="rl-h">
          <span>{tr('历史')}</span>
          <i>{hist.length}</i>
        </div>
        {hist.map((x) => (
          <RunItem key={x.id} r={x} on={x.id === runId} now={now} />
        ))}
      </aside>
      <RunView key={runId} runId={runId} />
    </div>
  );
}
