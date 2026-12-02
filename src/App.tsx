import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Icon } from './lib/Icon';
import type { IconName } from './lib/icons';
import { api, type ApiStatus, type Detection, type SystemInfo, type TicketSummary } from './lib/api';
import { ActiveTicketProvider, useActiveTicket } from './lib/activeTicket';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { lang, tr } from './lib/i18n';
import { DataProvider, useData } from './lib/data';
import { UpdateButton } from './lib/UpdateButton';
import { ErrorBoundary } from './lib/ErrorBoundary';
import { isStagePage, parseRoute, type Route } from './lib/route';
import { STAGE_NAME, UiProvider, fmtCost, fmtDur, go, localDay, runActive, runSeconds, runTitle, switchLang, useNow, useUi } from './lib/ui';
import { OverviewPage } from './pages/Overview';
import { ReviewStagePage, DagStagePage, AcceptStagePage } from './pages/StageViews';
import { BoardPage } from './pages/Board';
import { TicketsPage } from './pages/Tickets';
import { NewTicketPage } from './pages/NewTicket';
import { TicketPage } from './pages/Ticket';
import { RunsPage } from './pages/Runs';
import { ProjectsPage } from './pages/Projects';
import { ProvidersPage } from './pages/Providers';
import { StatsPage } from './pages/Stats';
import { SkillsPage } from './pages/Skills';
import { SettingsPage } from './pages/Settings';

type Theme = 'light' | 'dark';


const parseHash = (): Route => parseRoute(window.location.hash);

const TITLES: Record<string, string> = {
  overview: tr('决策总览'),
  runs: tr('并发舞台'),
  review: tr('需求预审'),
  dag: tr('任务拆解'),
  accept: tr('差异验收'),
  board: tr('看板'),
  tickets: tr('工单'),
  new: tr('新建工单'),
  projects: tr('项目'),
  providers: 'Provider',
  skills: tr('Skill 市场'),
  stats: tr('统计'),
  settings: tr('设置'),
};

const WORKBENCH_PAGES: { id: string; icon: IconName }[] = [
  { id: 'overview', icon: 'board' },
  { id: 'runs', icon: 'zap' },
  { id: 'review', icon: 'file' },
  { id: 'dag', icon: 'dag' },
  { id: 'accept', icon: 'check' },
];

const SECONDARY_PAGES: { id: string; icon: IconName }[] = [
  { id: 'board', icon: 'grid' },
  { id: 'tickets', icon: 'list' },
];

const CONFIG_PAGES: { id: string; icon: IconName }[] = [
  { id: 'projects', icon: 'folder' },
  { id: 'providers', icon: 'plug' },
  { id: 'skills', icon: 'puzzle' },
  { id: 'stats', icon: 'chart' },
  { id: 'settings', icon: 'gear' },
];

const ALL_PAGES = [...WORKBENCH_PAGES, ...SECONDARY_PAGES, ...CONFIG_PAGES];

const PIPELINE_STEPS: { id: 'review' | 'dag' | 'runs' | 'accept'; num: string; label: string }[] = [
  { id: 'review', num: '01', label: tr('需求预审') },
  { id: 'dag', num: '02', label: tr('任务拆解') },
  { id: 'runs', num: '03', label: tr('并发舞台') },
  { id: 'accept', num: '04', label: tr('差异验收') },
];

function stepState(t: TicketSummary | null, step: 'review' | 'dag' | 'runs' | 'accept'): 'done' | 'gate' | 'active' | 'idle' {
  if (!t) return 'idle';
  const s = t.status;
  if (step === 'review') {
    if (s === 'human_review') return 'gate';
    if (s === 'ai_review' || s === 'draft') return 'active';
    return 'done';
  }
  if (step === 'dag') {
    if (s === 'draft' || s === 'ai_review' || s === 'human_review') return 'idle';
    if (s === 'finalized') return 'active';
    return 'done';
  }
  if (step === 'runs') {
    if (s === 'developing' || t.tasks_running > 0) return 'active';
    if (s === 'acceptance' || s === 'done') return 'done';
    return 'idle';
  }
  if (s === 'acceptance') return 'gate';
  if (s === 'done') return 'done';
  return 'idle';
}

function shortVersion(v: string | null): string {
  if (!v) return '';
  const m = v.match(/\d+\.\d+(?:\.\d+)?/);
  return m ? `v${m[0]}` : '';
}

/** 还在流程里、没走完的工单：侧栏的「进行中」。 */
const ACTIVE_STAGES = ['ai_review', 'human_review', 'developing', 'acceptance'];
const MINE_STAGES = ['human_review', 'acceptance'];

/** 命令面板：按编号或标题找工单，或者跳到某个页面。 */
function Palette({ tickets, onClose }: { tickets: TicketSummary[]; onClose: () => void }) {
  const [q, setQ] = useState('');
  const [at, setAt] = useState(0);
  const list = useRef<HTMLDivElement>(null);
  const items = useMemo(() => {
    const k = q.trim().toLowerCase();
    const pages = [{ id: 'new', icon: 'plus' as IconName }, ...ALL_PAGES]
      .map((p) => ({ group: tr('跳转'), icon: p.icon, key: '', title: TITLES[p.id], meta: '', hash: `#/${p.id}` }))
      .filter((p) => !k || p.title.toLowerCase().includes(k));
    const found = tickets
      .filter((x) => !k || x.key.toLowerCase().includes(k) || x.title.toLowerCase().includes(k))
      .sort((x, y) => Number(y.key.toLowerCase() === k) - Number(x.key.toLowerCase() === k) || y.updated_at.localeCompare(x.updated_at))
      .slice(0, 8)
      .map((x) => ({ group: tr('工单'), icon: 'form' as IconName, key: x.key, title: x.title, meta: STAGE_NAME[x.status], hash: `#/ticket/${x.key}` }));
    return k ? [...found, ...pages] : [...pages, ...found];
  }, [q, tickets]);
  const open = (hash: string) => {
    go(hash);
    onClose();
  };
  useEffect(() => {
    list.current?.querySelector('.on')?.scrollIntoView({ block: 'nearest' });
  }, [at]);
  return (
    <div className="palette-bg" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="palette" role="dialog" aria-modal="true" aria-label={tr('搜索工单或跳转页面')}>
        <div className="palette-in">
          <Icon name="search" size={15} />
          <input
            autoFocus
            value={q}
            placeholder={tr('搜索工单编号、标题，或输入页面名称')}
            onChange={(e) => {
              setQ(e.target.value);
              setAt(0);
            }}
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing || e.keyCode === 229) return;
              if (e.key === 'Escape') onClose();
              else if (e.key === 'ArrowDown') {
                e.preventDefault();
                setAt((i) => Math.min(items.length - 1, i + 1));
              } else if (e.key === 'ArrowUp') {
                e.preventDefault();
                setAt((i) => Math.max(0, i - 1));
              } else if (e.key === 'Enter' && items[at]) open(items[at].hash);
            }}
          />
          <kbd>Esc</kbd>
        </div>
        <div className="palette-list" ref={list}>
          {items.length === 0 && <div className="palette-none">{tr('没有匹配的工单或页面')}</div>}
          {items.map((it, i) => (
            <div key={it.hash}>
              {(i === 0 || items[i - 1].group !== it.group) && <div className="palette-group">{it.group}</div>}
              <button className={`palette-item ${i === at ? 'on' : ''}`} onMouseEnter={() => setAt(i)} onClick={() => open(it.hash)}>
                <Icon name={it.icon} size={14} />
                {it.key && <span className="k">{it.key}</span>}
                <span className="t">{it.title}</span>
                {it.meta && <span className="m">{it.meta}</span>}
              </button>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}

const DETECT_COOLDOWN_MS = 60_000;

function Shell({ route, theme, setTheme }: { route: Route; theme: Theme; setTheme: (t: Theme) => void }) {
  const { tickets, runs, projects, providers, settings, stats } = useData();
  const { activeTicket, setActiveTicketKey } = useActiveTicket();
  const [agents, setAgents] = useState<Detection[]>([]);
  const [apiStatus, setApiStatus] = useState<ApiStatus | null>(null);
  const [sys, setSys] = useState<SystemInfo | null>(null);
  const [narrow, setNarrow] = useState(() => localStorage.getItem('tw-explorer') === 'off');
  const [palette, setPalette] = useState(false);
  // 启动、打开设置页和窗口重新获得焦点时都重新检测：用户可能刚装完 Agent。离开设置页不用再测。
  // 每次检测要起好几个 CLI 查版本，切窗口很频繁，焦点触发的检测 60 秒内最多一次
  const onSettings = route.page === 'settings';
  const lastDetect = useRef(0);
  const detect = useCallback(() => {
    lastDetect.current = Date.now();
    void api.detectAgents().then(setAgents, () => setAgents([]));
    void api.apiStatus().then(setApiStatus, () => setApiStatus(null));
  }, []);
  useEffect(() => {
    const onFocus = () => {
      if (Date.now() - lastDetect.current >= DETECT_COOLDOWN_MS) detect();
    };
    window.addEventListener('focus', onFocus);
    return () => window.removeEventListener('focus', onFocus);
  }, [detect]);
  useEffect(() => {
    if (onSettings || agents.length === 0) detect();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [onSettings]);
  useEffect(() => {
    // #/ticket/KEY/… 和 #/review/KEY 这类带工单号的阶段链接都会切换当前工单
    if ((route.page === 'ticket' || isStagePage(route.page)) && route.a) {
      setActiveTicketKey(route.a);
    }
  }, [route.page, route.a, setActiveTicketKey]);
  useEffect(() => {
    void api.systemInfo().then(setSys, () => setSys(null));
  }, []);
  useEffect(() => {
    void api
      .trayLabels(
        tr('显示观澜'),
        tr('退出观澜'),
        tr('观澜'),
        tr('还有正在运行的 Agent，退出会中断它们。确定退出观澜吗？'),
        tr('取消'),
      )
      .catch(() => {});
  }, []);
  useEffect(() => {
    localStorage.setItem('tw-explorer', narrow ? 'off' : 'on');
  }, [narrow]);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setPalette((v) => !v);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);
  const ui = useUi();

  const live = runs.filter((r) => runActive(r.status) || r.status === 'queued');
  const running = live.filter((r) => r.status !== 'queued').length;
  const queued = live.length - running;
  const now = useNow(running > 0);
  const mine = tickets.filter((x) => MINE_STAGES.includes(x.status)).length;
  const today = localDay();
  const todayCost = stats.days.find((d) => d.day === today)?.cost_usd ?? 0;
  const limit = Math.max(1, settings.max_concurrency);
  const ratio = Math.min(100, Math.round((running / limit) * 100));

  const { page, a, b } = route;
  const active = page === 'ticket' ? 'tickets' : page === 'new' ? 'overview' : TITLES[page] ? page : 'overview';
  const ticket = page === 'ticket' ? tickets.find((x) => x.key === a) : undefined;
  const title = page === 'ticket' ? (a ?? tr('工单')) : (TITLES[page] ?? tr('决策总览'));

  const byRecent = [...tickets].sort((x, y) => y.updated_at.localeCompare(x.updated_at));
  const liveTickets = new Set(live.map((r) => r.ticket_id));
  const activeTickets = byRecent.filter((x) => ACTIVE_STAGES.includes(x.status) || liveTickets.has(x.id));

  let view: ReactNode;
  switch (page) {
    case 'overview':
      view = <OverviewPage />;
      break;
    case 'review':
      view = <ReviewStagePage />;
      break;
    case 'dag':
      view = <DagStagePage />;
      break;
    case 'accept':
      view = <AcceptStagePage />;
      break;
    case 'board':
      view = <BoardPage />;
      break;
    case 'tickets':
      view = <TicketsPage />;
      break;
    case 'new':
      view = <NewTicketPage />;
      break;
    case 'ticket':
      view = <TicketPage key={a} ticketKey={a ?? ''} tab={b} />;
      break;
    case 'runs':
      view = <RunsPage id={a} />;
      break;
    case 'projects':
      view = <ProjectsPage id={a} />;
      break;
    case 'providers':
      view = <ProvidersPage id={a} />;
      break;
    case 'skills':
      view = <SkillsPage />;
      break;
    case 'stats':
      view = <StatsPage />;
      break;
    case 'settings':
      view = <SettingsPage theme={theme} setTheme={setTheme} agents={agents} />;
      break;
    default:
      view = <OverviewPage />;
  }

  return (
    <div className={`app ${narrow ? 'narrow' : ''}`}>
      <header className="titlebar" data-tauri-drag-region>
        <div className="title-left">
          <button className="iconbtn" onClick={() => setNarrow((v) => !v)} title={narrow ? tr('展开资源栏') : tr('收起资源栏')}>
            <Icon name="panel" size={15} />
          </button>
          <a className="brand" href="#/overview">
            <span className="mark">
              <Icon name="wave" size={16} />
            </span>
            <b>{tr('观澜')}</b>
            {lang === 'zh' && <small>Tidewatch</small>}
          </a>
        </div>

        <button className="omni" onClick={() => setPalette(true)}>
          <Icon name="search" size={14} />
          <span>{tr('搜索工单，或跳转到页面')}</span>
          <kbd>Ctrl K</kbd>
        </button>

        <div className="tools">
          <button
            className="theme-pill"
            onClick={() => setTheme(theme === 'dark' ? 'light' : 'dark')}
            title={tr('切换亮色 / 暗色')}
          >
            <Icon name={theme === 'dark' ? 'sun' : 'moon'} size={13} />
            <span>{theme === 'dark' ? tr('晴光浅色') : tr('深海暗色')}</span>
          </button>
          <button className="langbtn" onClick={() => void switchLang(ui, lang === 'zh' ? 'en' : 'zh')} title={tr('切换语言 / Switch language')}>
            {lang === 'zh' ? 'EN' : '中文'}
          </button>
          <UpdateButton />
          <a
            className="iconbtn"
            href="https://github.com/yoob52/Tidewatch"
            aria-label={tr('在浏览器中打开 GitHub 仓库')}
            title={tr('在浏览器中打开 GitHub 仓库')}
            onClick={(e) => {
              e.preventDefault();
              void ui.attempt(api.openUrl(e.currentTarget.href));
            }}
          >
            <Icon name="github" />
          </a>
          <WinControls />
        </div>
      </header>

      <aside className="sidebar">
        <div className="sb-cta">
          <a className="sb-new" href="#/new" title={tr('新建工单')}>
            <Icon name="plus" size={14} />
            <span>{tr('新建工单')}</span>
          </a>
          <button className="sb-search" onClick={() => setPalette(true)} title={tr('搜索工单，或跳转到页面')}>
            <Icon name="search" size={14} />
          </button>
        </div>

        <div className="sb-scroll">
          <div className="sb-sec">
            <span>{tr('工作台')}</span>
          </div>
          {WORKBENCH_PAGES.map((p) => (
            <a key={p.id} href={`#/${p.id}`} className={`nav-item ${active === p.id ? 'on' : ''}`} title={TITLES[p.id]}>
              <Icon name={p.icon} size={15} />
              <span className="t">{TITLES[p.id]}</span>
              {p.id === 'overview' && mine > 0 && <span className="nav-badge hot">{mine}</span>}
              {p.id === 'runs' && running > 0 && (
                <span className="nav-badge live">
                  {running}/{limit}
                </span>
              )}
              {p.id === 'review' && (activeTicket?.issues_open ?? 0) > 0 && (
                <span className="nav-badge hot">{activeTicket?.issues_open}</span>
              )}
              {p.id === 'dag' && (activeTicket?.tasks_total ?? 0) > 0 && (
                <span className="m">{activeTicket?.tasks_total}</span>
              )}
              {p.id === 'accept' && activeTicket?.status === 'acceptance' && <span className="nav-badge hot">!</span>}
            </a>
          ))}
          {SECONDARY_PAGES.map((p) => (
            <a key={p.id} href={`#/${p.id}`} className={`nav-item ${active === p.id ? 'on' : ''}`} title={TITLES[p.id]}>
              <Icon name={p.icon} size={15} />
              <span className="t">{TITLES[p.id]}</span>
            </a>
          ))}

          <div className="sb-live-block">
            <div className="sb-sec">
              <span>{tr('进行中')}</span>
              <i>{String(activeTickets.length).padStart(2, '0')}</i>
            </div>
            {activeTickets.length === 0 && <div className="sb-empty">{tr('没有进行中的工单')}</div>}
            {activeTickets.slice(0, 6).map((x) => {
              const sessions = live.filter((r) => r.ticket_id === x.id);
              return (
                <div key={x.id}>
                  <a href={`#/ticket/${x.key}`} className={`nav-item ${ticket?.id === x.id ? 'on' : ''}`} title={x.title}>
                    <span className="k">{x.key}</span>
                    <span className="t">{x.title}</span>
                    {sessions.some((r) => r.status !== 'queued') ? (
                      <span className="pulse" />
                    ) : (
                      <span className={`m ${MINE_STAGES.includes(x.status) ? 'need' : ''}`}>{MINE_STAGES.includes(x.status) ? tr('待你') : STAGE_NAME[x.status]}</span>
                    )}
                  </a>
                  {sessions.map((r) => (
                    <a key={r.id} href={`#/runs/${r.id}`} className={`nav-item sub ${page === 'runs' && a === r.id ? 'on' : ''}`} title={runTitle(r)}>
                      <Icon name="zap" size={12} />
                      <span className="t">{runTitle(r)}</span>
                      <span className="m">{r.status === 'queued' ? tr('排队') : fmtDur(runSeconds(r, now))}</span>
                    </a>
                  ))}
                </div>
              );
            })}
          </div>

          <div className="sb-projects-block">
            <div className="sb-sec">
              <span>{tr('项目')}</span>
              <i>{projects.length}</i>
            </div>
            {projects.length === 0 ? (
              <a className="nav-item" href="#/projects">
                <Icon name="plus" size={14} />
                <span className="t">{tr('添加第一个项目')}</span>
              </a>
            ) : (
              projects.slice(0, 5).map((p) => {
                const wt = p.active_worktrees ?? 0;
                return (
                  <a key={p.id} href={`#/projects/${p.id}`} className={`nav-item ${page === 'projects' && a === p.id ? 'on' : ''}`} title={p.local_path}>
                    <Icon name="folder" size={14} />
                    <span className="t">{p.name}</span>
                    {wt > 0 ? (
                      <span className="nav-badge live" title={tr('{0} 个活跃 worktree', wt)}>
                        {wt} wt
                      </span>
                    ) : (
                      <span className="m">{p.default_branch}</span>
                    )}
                  </a>
                );
              })
            )}
          </div>

          <div className="sb-sec">
            <span>{tr('配置与资源')}</span>
          </div>
          {CONFIG_PAGES.map((p) => (
            <a key={p.id} href={`#/${p.id}`} className={`nav-item ${active === p.id ? 'on' : ''}`} title={TITLES[p.id]}>
              <Icon name={p.icon} size={15} />
              <span className="t">{TITLES[p.id]}</span>
            </a>
          ))}
        </div>

        <div className="sb-foot">
          <a className="gauge" href="#/runs" title={tr('打开运行面板')}>
            <div className="gauge-head">
              <span>
                {running > 0 && <span className="pulse" />}
                {tr('运行队列')}
              </span>
              <b>
                {running}
                <i>/{limit}</i>
              </b>
            </div>
            <div className="gauge-bar">
              <i style={{ width: `${ratio}%` }} />
            </div>
            <div className="gauge-rows">
              <span>
                {tr('排队')} <b>{queued}</b>
              </span>
              <span>
                {tr('今日费用')} <b>{fmtCost(todayCost)}</b>
              </span>
            </div>
          </a>
        </div>
      </aside>

      <div className="canvas-wrap">
        <div className="main">
          <header className="top">
            {tickets.length > 0 ? (
              <div className="mission-pill" title={tr('切换当前工作台工单上下文')}>
                <span className="mission-dot" />
                <select
                  aria-label={tr('当前工单')}
                  value={activeTicket?.key ?? ''}
                  onChange={(e) => {
                    const key = e.target.value;
                    if (!key) return;
                    setActiveTicketKey(key);
                    // 带工单号的阶段链接跟着换，免得复制出去的地址还指着上一个工单
                    if (isStagePage(route.page) && route.a) window.location.hash = `#/${route.page}/${encodeURIComponent(key)}`;
                  }}
                >
                  {byRecent.map((x) => (
                    <option key={x.id} value={x.key}>
                      {x.key} · {x.title}
                    </option>
                  ))}
                </select>
              </div>
            ) : (
              <h1>{title}</h1>
            )}
            <nav className="pipeline-rail" aria-label={tr('四阶段流水线')}>
              {PIPELINE_STEPS.map((st, idx) => {
                const state = stepState(activeTicket, st.id);
                const isCur = page === st.id;
                return (
                  <span className="pipe-wrap" key={st.id}>
                    {idx > 0 && <span className="pipe-sep">›</span>}
                    <a href={`#/${st.id}`} className={`pipe-step ${isCur ? 'on' : ''} st-${state}`}>
                      <i className={`pipe-dot ${state}`} />
                      <span className="mono">{st.num}</span>
                      <span>{st.label}</span>
                    </a>
                  </span>
                );
              })}
            </nav>
            <span className="spacer" />
            {page === 'ticket' && ticket && (
              <span className="sub ell" style={{ maxWidth: 200 }}>
                {ticket.key} · {ticket.title}
              </span>
            )}
            <a className="runchip" href="#/runs" title={tr('打开并发舞台')}>
              {running > 0 && <span className="pulse" />}
              {tr('运行中')}{' '}
              <b>
                {running}/{limit}
              </b>
            </a>
          </header>
          <main className="view" id="view">
            <ErrorBoundary resetKey={`${page}/${a ?? ''}/${b ?? ''}`}>{view}</ErrorBoundary>
          </main>
        </div>
      </div>

      <footer className="statusbar">
        <a href="#/settings" className="lead" title={tr('数据都存在这台电脑上')}>
          <Icon name="shield" size={12} />
          {tr('本机存储')}
        </a>
        {sys && (
          <span title={sys.data_dir}>
            <Icon name="folder" size={12} />
            <span className="path">{settings.workspace_dir ?? sys.data_dir}</span>
          </span>
        )}
        <a className="env" href="#/settings" title={tr('环境检测，点击查看详情')}>
          {agents
            .filter((d) => d.kind !== 'mock')
            .map((d) => {
              const ver = shortVersion(d.version);
              return (
                <span key={d.kind} className={d.installed ? '' : 'off'} title={d.installed ? (d.version ?? tr('已安装')) : tr('未安装，或不在 PATH 里')}>
                  <i />
                  {d.kind === 'claude_code' ? 'claude' : d.kind}
                  {d.installed && ver ? ` ${ver}` : ''}
                </span>
              );
            })}
        </a>
        {apiStatus && (
          <a
            href="#/settings"
            className={`env-api ${apiStatus.running ? 'on' : ''}`}
            title={apiStatus.running ? tr('本地 MCP / REST API 服务已启动') : tr('本地 API 服务未启动')}
          >
            <i />
            <span>
              MCP/REST {apiStatus.running && apiStatus.port ? `:${apiStatus.port}` : tr('未启动')}
            </span>
          </a>
        )}
        <span className="spacer" />
        <a href="#/runs">
          {running > 0 && <span className="pulse" />}
          {tr('运行中')}{' '}
          <b>
            {running}/{limit}
          </b>
        </a>
        <span>
          Provider <b>{providers.length}</b>
        </span>
        {sys && <span>v{sys.version}</span>}
      </footer>
      {palette && <Palette tickets={tickets} onClose={() => setPalette(false)} />}
    </div>
  );
}

export function App() {
  const [theme, setTheme] = useState<Theme>(() => (localStorage.getItem('tw-theme-v2') as Theme) || 'dark');
  const [route, setRoute] = useState<Route>(parseHash);
  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    localStorage.setItem('tw-theme-v2', theme);
  }, [theme]);
  useEffect(() => {
    const on = () => setRoute(parseHash());
    window.addEventListener('hashchange', on);
    return () => window.removeEventListener('hashchange', on);
  }, []);

  return (
    <UiProvider>
      <DataProvider>
        <ActiveTicketProvider>
          <Shell route={route} theme={theme} setTheme={setTheme} />
        </ActiveTicketProvider>
      </DataProvider>
    </UiProvider>
  );
}

function WinControls() {
  const win = useMemo(getCurrentWindow, []);
  const [max, setMax] = useState(false);
  useEffect(() => {
    const sync = () => void win.isMaximized().then(setMax).catch(() => {});
    sync();
    const off = win.onResized(sync);
    return () => void off.then((f) => f());
  }, [win]);
  return (
    <div className="winctl">
      <button onClick={() => void win.minimize()} title={tr('最小化')}>
        <Icon name="min" size={14} />
      </button>
      <button onClick={() => void win.toggleMaximize()} title={max ? tr('还原') : tr('最大化')}>
        <Icon name={max ? 'restore' : 'max'} size={14} />
      </button>
      <button className="close" onClick={() => void win.close()} title={tr('关闭')}>
        <Icon name="x" size={14} />
      </button>
    </div>
  );
}
