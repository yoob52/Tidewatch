import { describe, expect, it } from 'vitest';
import { fmtCost, fmtDur, fmtTok, localDay, parseTs, runSeconds } from '../format';

describe('format helpers', () => {
  it('localDay uses the local calendar date, not UTC', () => {
    expect(localDay(new Date(2026, 0, 5, 0, 30))).toBe('2026-01-05');
    expect(localDay(new Date(2026, 11, 31, 23, 59))).toBe('2026-12-31');
  });

  it('parseTs treats database timestamps as UTC', () => {
    expect(parseTs('2026-12-02 10:00:00')).toBe(Date.UTC(2026, 11, 2, 10, 0, 0));
    expect(parseTs('2026-12-02T10:00:00Z')).toBe(Date.UTC(2026, 11, 2, 10, 0, 0));
    expect(parseTs(null)).toBeNull();
    expect(parseTs('nope')).toBeNull();
  });

  it('runSeconds measures to now while running', () => {
    const start = '2026-12-02 10:00:00';
    expect(runSeconds({ started_at: start, finished_at: '2026-12-02 10:01:30' })).toBe(90);
    expect(runSeconds({ started_at: start, finished_at: null }, Date.UTC(2026, 11, 2, 10, 0, 10))).toBe(10);
    expect(runSeconds({ started_at: null, finished_at: null })).toBe(0);
  });

  it('formats durations, tokens and cost', () => {
    expect(fmtDur(65)).toBe('01:05');
    expect(fmtDur(3725)).toBe('1:02:05');
    expect(fmtTok(999)).toBe('999');
    expect(fmtTok(1500)).toBe('1.5k');
    expect(fmtTok(2_300_000)).toBe('2.3M');
    expect(fmtCost(null)).toBe('—');
    expect(fmtCost(0.004)).toBe('$ 0.0040');
    expect(fmtCost(1.5)).toBe('$ 1.50');
  });
});
