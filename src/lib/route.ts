// 路由约定：全局阶段页（#/review、#/dag、#/accept）和工单页里的同名分页（#/ticket/KEY/review|tasks|accept）
// 是同一份内容的两个入口；这里集中维护两边的对应关系，老链接全部照旧可用
import type { TicketStatus } from './api';

export interface Route {
  page: string;
  a?: string;
  b?: string;
}

export function parseRoute(hash: string): Route {
  const [path] = (hash.replace(/^#\/?/, '') || 'overview').split('?');
  const [page, a, b] = path.split('/').map((x) => {
    try {
      return decodeURIComponent(x);
    } catch {
      return x;
    }
  });
  return { page: page || 'overview', a: a || undefined, b: b || undefined };
}

export type StageId = 'review' | 'tasks' | 'accept';

/** 全局阶段页 → 工单分页。 */
export const STAGE_PAGES: Record<string, StageId> = { review: 'review', dag: 'tasks', accept: 'accept' };
const PAGE_OF: Record<StageId, string> = { review: 'review', tasks: 'dag', accept: 'accept' };
/** 工单分页的别名：#/ticket/KEY/dag 等同于 tasks。 */
const TAB_ALIAS: Record<string, string> = { dag: 'tasks' };

export const isStagePage = (page: string) => page in STAGE_PAGES;

export function normalizeTab(tab: string | undefined): string | undefined {
  return tab ? (TAB_ALIAS[tab] ?? tab) : undefined;
}

export function asStage(tab: string | undefined): StageId | null {
  const t = normalizeTab(tab);
  return t === 'review' || t === 'tasks' || t === 'accept' ? t : null;
}

/** 工单页不带分页时默认打开哪一页。 */
export function defaultTicketTab(status: TicketStatus): string {
  if (status === 'human_review' || status === 'ai_review') return 'review';
  if (status === 'acceptance') return 'accept';
  return 'overview';
}

/** 工单当前所处阶段对应的全局工作台页；取消等不在流水线上的回工单页。 */
export function globalStageHash(t: { key: string; status: TicketStatus }): string {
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
      return `#/ticket/${encodeURIComponent(t.key)}`;
  }
}

/** 同一阶段在工单页里的链接。 */
export const ticketStageHash = (key: string, stage: StageId) => `#/ticket/${encodeURIComponent(key)}/${stage}`;
/** 同一阶段在全局工作台里的链接；带上工单号，打开时会切换当前工单。 */
export const workbenchStageHash = (stage: StageId, key?: string) =>
  `#/${PAGE_OF[stage]}${key ? `/${encodeURIComponent(key)}` : ''}`;
