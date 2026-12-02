import { describe, expect, it } from 'vitest';
import type { Workflow, WorkflowConfig } from '../api';
import { matchWorkflow, workflowMatches, type MatchTarget } from '../workflowMatch';

const wf = (id: string, c: Partial<WorkflowConfig> = {}, enabled = true): Workflow => ({
  id,
  name: id,
  enabled,
  created_at: '2026-12-01 00:00:00',
  config: {
    ticket_types: [],
    project_ids: [],
    labels: [],
    priorities: [],
    priority: 0,
    gate_modes: {},
    stages: [],
    auto_done: false,
    strategy: {} as WorkflowConfig['strategy'],
    ...c,
  },
});

const t: MatchTarget = { type: 'bug', projectIds: ['p1'], labels: ['ui'], priority: 'high' };

describe('workflow matching', () => {
  it('treats empty rules as unrestricted', () => {
    expect(workflowMatches(wf('any'), t)).toBe(true);
  });

  it('requires every filled rule to match', () => {
    expect(workflowMatches(wf('a', { ticket_types: ['bug'], labels: ['ui', 'api'] }), t)).toBe(true);
    expect(workflowMatches(wf('b', { ticket_types: ['bug'], priorities: ['low'] }), t)).toBe(false);
    expect(workflowMatches(wf('c', { project_ids: ['p2'] }), t)).toBe(false);
  });

  it('skips disabled workflows', () => {
    expect(workflowMatches(wf('off', {}, false), t)).toBe(false);
  });

  it('picks the highest priority, earliest on ties', () => {
    const list = [wf('low', { priority: 1 }), wf('hi1', { priority: 5 }), wf('hi2', { priority: 5 }), wf('miss', { priority: 9, labels: ['x'] })];
    expect(matchWorkflow(list, t)?.id).toBe('hi1');
    expect(matchWorkflow([], t)).toBeUndefined();
  });
});
