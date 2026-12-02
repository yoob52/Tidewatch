import { useEffect, useMemo } from 'react';
import { useActiveTicket, ticketStageHash } from '../lib/activeTicket';
import { useData, useStats } from '../lib/data';
import { tr } from '../lib/i18n';
import { Icon } from '../lib/Icon';
import {
  AGENTS,
  AgentTag,
  Empty,
  Prio,
  RunStatusTag,
  STAGE_NAME,
  Tag,
  fmtCost,
  fmtDur,
  fmtTok,
  go,
  localDay,
  runActive,
  runSeconds,
  stageTone,
  useNow,
} from '../lib/ui';

export function OverviewPage() {
  const { tickets, runs, projects, stats } = useData();
  const { reloadStats } = useStats();
  useEffect(() => {
    void reloadStats();
  }, [reloadStats]);
  const { activeTicket, setActiveTicketKey } = useActiveTicket();
  const activeRuns = useMemo(() => runs.filter((r) => runActive(r.status)), [runs]);
  const now = useNow(activeRuns.length > 0);

  const openTickets = useMemo(
    () => tickets.filter((t) => t.status !== 'done' && t.status !== 'cancelled'),
    [tickets],
  );
  const doneCount = useMemo(() => tickets.filter((t) => t.status === 'done').length, [tickets]);

  const gateTickets = useMemo(
    () =>
      openTickets.filter(
        (t) =>
          t.status === 'human_review' ||
          t.status === 'acceptance' ||
          Boolean(t.waiting_stage) ||
          (t.status === 'finalized' && t.tasks_total === 0),
      ),
    [openTickets],
  );

  const projectMap = useMemo(() => new Map(projects.map((p) => [p.id, p])), [projects]);

  const openTicketAtStage = (key: string, hash: string) => {
    setActiveTicketKey(key);
    go(hash);
  };

  const recentRuns = useMemo(() => (activeRuns.length ? activeRuns : runs.slice(0, 5)), [activeRuns, runs]);
  const todayKey = localDay();
  const todayStat = stats.days.find((d) => d.day === todayKey);
  const todayCost = todayStat?.cost_usd ?? 0;
  const todayTokens = todayStat?.tokens ?? 0;
  const todayRuns = todayStat?.runs ?? 0;

  return (
    <div className="page">
      <div className="page-head">
        <div>
          <h1 className="page-title">{tr('决策总览')}</h1>
          <p className="page-sub">
            {tr('查看需要人工拍板的闸口、并发 Worktree 状态与当前活跃工单')}
          </p>
        </div>
        <span className="grow" />
        <a className="btn" href="#/board">
          <Icon name="board" size={13} />
          {tr('完整看板')}
        </a>
        <a className="btn primary" href="#/new">
          <Icon name="plus" size={13} />
          {tr('新建工单')}
        </a>
      </div>

      <div className="ov-kpis">
        <div className="card ov-kpi">
          <div className="ov-kpi-label">{tr('待人工拍板')}</div>
          <div className="ov-kpi-val" style={{ color: gateTickets.length ? 'var(--amber-ink)' : 'var(--ink)' }}>
            {gateTickets.length}
          </div>
          <div className="ov-kpi-sub">
            {gateTickets.length ? tr('需求预审 / 验收闸口') : tr('当前没有阻塞人工确认的工单')}
          </div>
        </div>
        <div className="card ov-kpi">
          <div className="ov-kpi-label">{tr('并发运行中')}</div>
          <div className="ov-kpi-val" style={{ color: activeRuns.length ? 'var(--tide-ink)' : 'var(--ink)' }}>
            {activeRuns.length}
          </div>
          <div className="ov-kpi-sub">
            {activeRuns.length ? tr('活跃 Worktree Agent 实例') : tr('并发舞台空闲中')}
          </div>
        </div>
        <div className="card ov-kpi">
          <div className="ov-kpi-label">{tr('今日消耗')}</div>
          <div className="ov-kpi-val mono">
            {fmtCost(todayCost)}
          </div>
          <div className="ov-kpi-sub mono">
            {fmtTok(todayTokens)} tokens · {todayRuns} {tr('次运行')}
          </div>
        </div>
        <div className="card ov-kpi">
          <div className="ov-kpi-label">{tr('活跃工单')}</div>
          <div className="ov-kpi-val">{openTickets.length}</div>
          <div className="ov-kpi-sub">
            {tr('已完成 {0} 个 · 共 {1} 个项目', doneCount, projects.length)}
          </div>
        </div>
      </div>

      {gateTickets.length > 0 && (
        <section className="ov-gate">
          <div className="ov-gate-head">
            <span className="tag amber">
              <Icon name="alert" size={11} />
              {tr('人工闸口待决策')} ({gateTickets.length})
            </span>
            <span className="dim" style={{ fontSize: 12 }}>
              {tr('点击直接进入对应空间阶段处理，AI 会在确认后继续推进')}
            </span>
          </div>
          <div className="ov-gate-list">
            {gateTickets.map((t) => {
              const target =
                t.status === 'human_review'
                  ? '#/review'
                  : t.status === 'acceptance'
                    ? '#/accept'
                    : t.status === 'finalized'
                      ? '#/dag'
                      : `#/ticket/${t.key}`;
              const cta =
                t.status === 'human_review'
                  ? tr('进入需求预审 →')
                  : t.status === 'acceptance'
                    ? tr('进入差异验收 →')
                    : t.status === 'finalized'
                      ? tr('进入任务拆解 →')
                      : tr('去处理 →');
              return (
                <div key={t.id} className="ov-gate-item">
                  <div className="row" style={{ gap: 8, minWidth: 0 }}>
                    <span className="key">{t.key}</span>
                    <b className="ell" style={{ fontSize: 13 }}>{t.title}</b>
                    <Tag tone={stageTone(t.status)}>{STAGE_NAME[t.status]}</Tag>
                    {t.issues_open > 0 && (
                      <span className="tag amber">{t.issues_open} {tr('条待确认')}</span>
                    )}
                    {t.waiting_stage && <span className="tag violet">{t.waiting_stage}</span>}
                  </div>
                  <button className="btn primary sm" onClick={() => openTicketAtStage(t.key, target)}>
                    {cta}
                  </button>
                </div>
              );
            })}
          </div>
        </section>
      )}

      <div className="ov-grid">
        <section className="card ov-panel">
          <div className="ov-panel-head">
            <b>{tr('进行中的工单')}</b>
            <span className="tag line">{openTickets.length}</span>
            <span className="grow" />
            <a className="btn ghost sm" href="#/tickets">
              {tr('全部工单')} →
            </a>
          </div>
          {openTickets.length === 0 ? (
            <Empty icon="board" title={tr('还没有活跃工单')} body={tr('新建一个工单或导入 PRD 开始工作流。')}>
              <a className="btn primary sm" href="#/new">
                {tr('新建工单')}
              </a>
            </Empty>
          ) : (
            <div className="ov-tickets">
              {openTickets.map((t) => {
                const isActive = activeTicket?.id === t.id;
                const pNames = t.projects
                  .map((tp) => projectMap.get(tp.project_id)?.name)
                  .filter(Boolean)
                  .join(' · ');
                return (
                  <div
                    key={t.id}
                    className={`ov-ticket ${isActive ? 'active' : ''}`}
                    onClick={() => openTicketAtStage(t.key, ticketStageHash(t))}
                  >
                    <div className="row" style={{ gap: 7 }}>
                      <span className="key">{t.key}</span>
                      <Tag tone={stageTone(t.status)}>{STAGE_NAME[t.status]}</Tag>
                      <Prio p={t.priority} />
                      {isActive && <span className="tag tide">{tr('当前上下文')}</span>}
                      <span className="grow" />
                      {t.tasks_running > 0 && (
                        <span className="tag tide">
                          <span className="live-dot" />
                          {t.tasks_running} {tr('运行中')}
                        </span>
                      )}
                      {t.tasks_total > 0 && (
                        <span className="mono dim" style={{ fontSize: 11 }}>
                          {t.tasks_done}/{t.tasks_total}
                        </span>
                      )}
                    </div>
                    <div className="ov-ticket-title">{t.title}</div>
                    <div className="row dim" style={{ fontSize: 11.5, gap: 10 }}>
                      <span className="ell">{pNames || tr('未绑定项目')}</span>
                      <span className="grow" />
                      <a
                        className="ov-link"
                        href={`#/ticket/${t.key}`}
                        onClick={(e) => {
                          e.stopPropagation();
                          setActiveTicketKey(t.key);
                        }}
                      >
                        {tr('详情')}
                      </a>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </section>

        <section className="card ov-panel">
          <div className="ov-panel-head">
            <b>{activeRuns.length ? tr('实时并发舞台') : tr('最近运行记录')}</b>
            {activeRuns.length > 0 && <span className="tag tide">{activeRuns.length}</span>}
            <span className="grow" />
            <a className="btn ghost sm" href="#/runs">
              {tr('进入并发舞台')} →
            </a>
          </div>
          {recentRuns.length === 0 ? (
            <Empty icon="zap" title={tr('还没有运行记录')} body={tr('拆解子任务并启动后，实时流会出现在这里。')} />
          ) : (
            <div className="ov-runs">
              {recentRuns.map((r) => (
                <div
                  key={r.id}
                  className="ov-run"
                  onClick={() => {
                    if (r.ticket_key) setActiveTicketKey(r.ticket_key);
                    go(`#/runs/${r.id}`);
                  }}
                >
                  <div className="row" style={{ gap: 7 }}>
                    <AgentTag agent={r.agent} glyphOnly />
                    <b className="ell" style={{ fontSize: 12.5 }}>
                      {r.task_title || r.ticket_title || r.ticket_key || r.id.slice(0, 8)}
                    </b>
                    <span className="grow" />
                    <RunStatusTag status={r.status} />
                  </div>
                  <div className="row dim mono" style={{ fontSize: 11, gap: 10, marginTop: 4 }}>
                    <span>{AGENTS[r.agent]?.name ?? r.agent}</span>
                    {r.model && <span className="ell">{r.model}</span>}
                    <span className="grow" />
                    <span>{fmtDur(runSeconds(r, now))}</span>
                    {(r.cost_usd ?? 0) > 0 && <span>{fmtCost(r.cost_usd)}</span>}
                  </div>
                </div>
              ))}
            </div>
          )}
        </section>
      </div>
    </div>
  );
}
