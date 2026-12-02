import { describe, expect, it } from 'vitest';
import { asStage, defaultTicketTab, globalStageHash, normalizeTab, parseRoute, STAGE_PAGES, ticketStageHash, workbenchStageHash } from '../route';

describe('route', () => {
  it('parses existing deep links unchanged', () => {
    expect(parseRoute('')).toEqual({ page: 'overview', a: undefined, b: undefined });
    expect(parseRoute('#/review')).toEqual({ page: 'review', a: undefined, b: undefined });
    expect(parseRoute('#/ticket/TW-7/accept')).toEqual({ page: 'ticket', a: 'TW-7', b: 'accept' });
    expect(parseRoute('#/ticket/TW-7/prd?x=1')).toEqual({ page: 'ticket', a: 'TW-7', b: 'prd' });
    expect(parseRoute('#/runs/r%201')).toEqual({ page: 'runs', a: 'r 1', b: undefined });
    expect(parseRoute('#/ticket/%E0%A4%A')).toEqual({ page: 'ticket', a: '%E0%A4%A', b: undefined });
  });

  it('maps workbench stage pages and ticket tabs onto one stage id', () => {
    expect(STAGE_PAGES.dag).toBe('tasks');
    expect(normalizeTab('dag')).toBe('tasks');
    expect(asStage('dag')).toBe('tasks');
    expect(asStage('review')).toBe('review');
    expect(asStage('prd')).toBeNull();
    expect(asStage(undefined)).toBeNull();
  });

  it('builds links in both directions', () => {
    expect(ticketStageHash('TW-7', 'tasks')).toBe('#/ticket/TW-7/tasks');
    expect(workbenchStageHash('tasks')).toBe('#/dag');
    expect(workbenchStageHash('accept', 'TW-7')).toBe('#/accept/TW-7');
  });

  it('picks the default ticket tab and workbench page from status', () => {
    expect(defaultTicketTab('human_review')).toBe('review');
    expect(defaultTicketTab('acceptance')).toBe('accept');
    expect(defaultTicketTab('developing')).toBe('overview');
    expect(globalStageHash({ key: 'TW-1', status: 'draft' })).toBe('#/review');
    expect(globalStageHash({ key: 'TW-1', status: 'finalized' })).toBe('#/dag');
    expect(globalStageHash({ key: 'TW-1', status: 'developing' })).toBe('#/runs');
    expect(globalStageHash({ key: 'TW-1', status: 'done' })).toBe('#/accept');
    expect(globalStageHash({ key: 'TW-1', status: 'cancelled' })).toBe('#/ticket/TW-1');
  });
});
