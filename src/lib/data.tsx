import { tr } from './i18n';
// 全局数据：列表类的数据整个应用共用一份，按变化频率拆成三块分别刷新：
// 工单与运行跟着引擎的每次「有变化」刷新；项目、Provider、设置只在本地操作后或全局变化时刷新；
// 统计要跑全表聚合，只在一轮运行结束、打开总览/统计页或手动刷新时重算。
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, type ReactNode } from 'react';
import { api, type EngineEvent, type Project, type Provider, type RunRow, type Settings, type Stats, type TicketSummary } from './api';
import { runActive, useLoad } from './ui';

export interface LiveData {
  tickets: TicketSummary[];
  runs: RunRow[];
}

export interface ConfigData {
  projects: Project[];
  providers: Provider[];
  settings: Settings;
}

export interface StatsData {
  stats: Stats;
  reloadStats: () => Promise<void>;
}

export interface AppData extends LiveData, ConfigData {
  stats: Stats;
  reload: () => Promise<void>;
}

const LiveContext = createContext<LiveData | null>(null);
const ConfigContext = createContext<ConfigData | null>(null);
const StatsContext = createContext<StatsData | null>(null);
const ReloadContext = createContext<(() => Promise<void>) | null>(null);

function need<T>(v: T | null): T {
  if (!v) throw new Error(tr('DataProvider 未挂载'));
  return v;
}

/** 只关心工单和运行的组件用它，不会因为统计或配置刷新而重绘。 */
export function useLive(): LiveData {
  return need(useContext(LiveContext));
}

export function useConfig(): ConfigData {
  return need(useContext(ConfigContext));
}

export function useStats(): StatsData {
  return need(useContext(StatsContext));
}

export function useReload(): () => Promise<void> {
  return need(useContext(ReloadContext));
}

export function useData(): AppData {
  const live = useLive();
  const config = useConfig();
  const { stats } = useStats();
  const reload = useReload();
  return useMemo(() => ({ ...live, ...config, stats, reload }), [live, config, stats, reload]);
}

const onAnyChange = (ev: EngineEvent) => ev.type === 'changed';
// 不带工单 / 子任务 / 运行的「有变化」是全局变化（比如本地 REST 改了设置或项目）
const onGlobalChange = (ev: EngineEvent) => ev.type === 'changed' && !ev.ticket_id && !ev.task_id && !ev.run_id;
// 运行结束的通知事件；委派这类只发 changed 的运行靠下面的「进行中→结束」检测兜底
const RUN_CONCLUDED = new Set(['run_finished', 'review_finished', 'code_review_finished', 'proposal_ready']);

export function DataProvider({ children }: { children: ReactNode }) {
  const live = useLoad(async () => {
    const [tickets, runs] = await Promise.all([api.ticketList(), api.runList()]);
    return { tickets, runs };
  }, [], onAnyChange);
  const config = useLoad(async () => {
    const [projects, providers, settings] = await Promise.all([api.projectList(), api.providerList(), api.settingsGet()]);
    return { projects, providers, settings };
  }, [], onGlobalChange);
  // 已经由 run_finished 触发过重算的运行，下面的兜底检测不再重复算
  const covered = useRef<Set<string>>(new Set());
  const onRunConcluded = useCallback((ev: EngineEvent) => {
    if (!RUN_CONCLUDED.has(ev.type)) return false;
    if (ev.type === 'run_finished') covered.current.add(ev.run_id);
    return true;
  }, []);
  const stats = useLoad(() => api.statsGet(), [], onRunConcluded);

  const reloadLive = live.reload;
  const reloadConfig = config.reload;
  const reloadStats = stats.reload;
  const reload = useCallback(async () => {
    await Promise.all([reloadLive(), reloadConfig(), reloadStats()]);
  }, [reloadLive, reloadConfig, reloadStats]);
  // 有运行从进行中变成结束、且没被 run_finished 覆盖到时，再算一次
  const activeRuns = useRef<Set<string>>(new Set());
  useEffect(() => {
    if (!live.data) return;
    const now = new Set(live.data.runs.filter((r) => runActive(r.status)).map((r) => r.id));
    const missed = [...activeRuns.current].some((id) => !now.has(id) && !covered.current.has(id));
    activeRuns.current = now;
    covered.current = new Set([...covered.current].filter((id) => now.has(id)));
    if (missed) void reloadStats();
  }, [live.data, reloadStats]);
  const statsValue = useMemo(() => (stats.data ? { stats: stats.data, reloadStats } : null), [stats.data, reloadStats]);

  if (!live.data || !config.data || !statsValue) {
    const error = live.error ?? config.error ?? stats.error;
    return (
      <div className="empty" style={{ height: '100vh' }}>
        {error ? (
          <>
            <b>{tr('读取本地数据失败')}</b>
            <p>{error}</p>
            <button className="btn" onClick={() => void reload()}>
              {tr('重试')}
            </button>
          </>
        ) : (
          <p className="dim">{tr('读取中…')}</p>
        )}
      </div>
    );
  }
  return (
    <ReloadContext.Provider value={reload}>
      <ConfigContext.Provider value={config.data}>
        <LiveContext.Provider value={live.data}>
          <StatsContext.Provider value={statsValue}>{children}</StatsContext.Provider>
        </LiveContext.Provider>
      </ConfigContext.Provider>
    </ReloadContext.Provider>
  );
}
