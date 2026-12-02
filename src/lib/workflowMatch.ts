// 建单时按模板匹配规则挑工作流；跟后端 store::workflows::match_for 一致
import type { Priority, TicketType, Workflow } from './api';

export interface MatchTarget {
  type: TicketType;
  projectIds: string[];
  labels: string[];
  priority: Priority;
}

/** 不填不限，填了都要满足；标签 / 项目命中任一即可。 */
export function workflowMatches(w: Workflow, t: MatchTarget): boolean {
  const c = w.config;
  return (
    w.enabled &&
    (!c.ticket_types.length || c.ticket_types.includes(t.type)) &&
    (!c.project_ids.length || t.projectIds.some((p) => c.project_ids.includes(p))) &&
    (!c.labels.length || t.labels.some((l) => c.labels.includes(l))) &&
    (!c.priorities.length || c.priorities.includes(t.priority))
  );
}

/** 同时匹配取优先级大的；一样大时取列表里靠前（建得早）的。 */
export function matchWorkflow(list: Workflow[], t: MatchTarget): Workflow | undefined {
  let best: Workflow | undefined;
  for (const w of list) if (workflowMatches(w, t) && (!best || w.config.priority > best.config.priority)) best = w;
  return best;
}
