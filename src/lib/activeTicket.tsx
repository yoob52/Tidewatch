import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';
import { api, onEngine, type TicketDetail, type TicketSummary } from './api';
import { useData } from './data';

const ACTIVE_KEY_STORAGE = 'tw-active-ticket-key';

const STATUS_WEIGHT: Record<string, number> = {
  developing: 6,
  human_review: 5,
  acceptance: 4,
  ai_review: 3,
  finalized: 2,
  draft: 1,
  done: 0,
  cancelled: -1,
};

function pickDefaultTicket(tickets: TicketSummary[]): TicketSummary | null {
  if (!tickets.length) return null;
  const sorted = [...tickets].sort((a, b) => {
    const runDiff = Number(b.tasks_running > 0) - Number(a.tasks_running > 0);
    if (runDiff !== 0) return runDiff;
    const wDiff = (STATUS_WEIGHT[b.status] ?? 0) - (STATUS_WEIGHT[a.status] ?? 0);
    if (wDiff !== 0) return wDiff;
    return b.updated_at.localeCompare(a.updated_at);
  });
  return sorted[0] ?? null;
}

export function ticketStageHash(t: TicketSummary): string {
  switch (t.status) {
    case 'draft':
    case 'ai_review':
    case 'human_review':
      return '#/review';
    case 'finalized':
      return '#/dag';
    case 'developing':
      return '#/runs';
    case 'acceptance':
    case 'done':
      return '#/accept';
    default:
      return `#/ticket/${t.key}`;
  }
}

export interface ActiveTicketState {
  activeTicket: TicketSummary | null;
  setActiveTicketKey: (key: string) => void;
  detail: TicketDetail | null;
  detailLoading: boolean;
  detailError: string | null;
  reloadDetail: () => Promise<void>;
}

const ActiveTicketContext = createContext<ActiveTicketState | null>(null);

export function useActiveTicket(): ActiveTicketState {
  const ctx = useContext(ActiveTicketContext);
  if (!ctx) throw new Error('ActiveTicketProvider missing');
  return ctx;
}

export function ActiveTicketProvider({ children }: { children: ReactNode }) {
  const { tickets } = useData();
  const [storedKey, setStoredKey] = useState<string | null>(() => localStorage.getItem(ACTIVE_KEY_STORAGE));
  const [detail, setDetail] = useState<TicketDetail | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailError, setDetailError] = useState<string | null>(null);

  const activeTicket = useMemo(() => {
    if (!tickets.length) return null;
    if (storedKey) {
      const hit = tickets.find((t) => t.key === storedKey || t.id === storedKey);
      if (hit) return hit;
    }
    return pickDefaultTicket(tickets);
  }, [tickets, storedKey]);

  const setActiveTicketKey = useCallback((key: string) => {
    setStoredKey(key);
    localStorage.setItem(ACTIVE_KEY_STORAGE, key);
  }, []);

  const activeKey = activeTicket?.key ?? null;
  const activeId = activeTicket?.id ?? null;

  const reloadDetail = useCallback(async () => {
    if (!activeKey) {
      setDetail(null);
      setDetailError(null);
      setDetailLoading(false);
      return;
    }
    setDetailLoading((prev) => prev || !detail);
    try {
      const d = await api.ticketGet(activeKey);
      setDetail(d);
      setDetailError(null);
    } catch (e) {
      setDetailError(String(e));
    } finally {
      setDetailLoading(false);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeKey]);

  useEffect(() => {
    setDetail(null);
    setDetailError(null);
    if (!activeKey) return;
    let stale = false;
    setDetailLoading(true);
    api.ticketGet(activeKey).then(
      (d) => {
        if (!stale) {
          setDetail(d);
          setDetailLoading(false);
        }
      },
      (e) => {
        if (!stale) {
          setDetailError(String(e));
          setDetailLoading(false);
        }
      },
    );
    return () => {
      stale = true;
    };
  }, [activeKey]);

  useEffect(() => {
    if (!activeId || !activeKey) return;
    const off = onEngine((ev) => {
      if (
        (ev.type === 'changed' && (!ev.ticket_id || ev.ticket_id === activeId)) ||
        (ev.type === 'run_finished' && ev.ticket_key === activeKey) ||
        (ev.type === 'review_finished' && ev.ticket_id === activeId) ||
        (ev.type === 'proposal_ready' && ev.ticket_id === activeId) ||
        (ev.type === 'api_doc_ready' && ev.ticket_key === activeKey)
      ) {
        void reloadDetail();
      }
    });
    return off;
  }, [activeId, activeKey, reloadDetail]);

  const value = useMemo(
    () => ({ activeTicket, setActiveTicketKey, detail, detailLoading, detailError, reloadDetail }),
    [activeTicket, setActiveTicketKey, detail, detailLoading, detailError, reloadDetail],
  );

  return <ActiveTicketContext.Provider value={value}>{children}</ActiveTicketContext.Provider>;
}
