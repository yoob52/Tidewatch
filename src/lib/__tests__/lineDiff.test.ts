import { describe, expect, it } from 'vitest';
import { lineDiff } from '../lineDiff';

describe('lineDiff', () => {
  it('marks only changed lines, not lines that merely exist elsewhere', () => {
    const prev = '# 标题\n- a\n- b\n- a';
    const next = '# 标题\n- a\n- c\n- a';
    const d = lineDiff(prev, next);
    expect([...d.added]).toEqual([2]);
    expect(d.removed.get(2)).toEqual(['- b']);
  });

  it('detects a duplicated line as an insertion', () => {
    const d = lineDiff('x\ny', 'x\nx\ny');
    expect(d.added.size).toBe(1);
    expect(d.removed.size).toBe(0);
  });

  it('records deletions at the end of the document', () => {
    const d = lineDiff('a\nb\nc', 'a');
    expect(d.added.size).toBe(0);
    expect(d.removed.get(1)).toEqual(['b', 'c']);
  });

  it('ignores blank lines and trailing whitespace', () => {
    const d = lineDiff('a\n\nb', 'a  \nb\n\n');
    expect(d.added.size).toBe(0);
    expect(d.removed.size).toBe(0);
  });

  it('returns nothing for identical text', () => {
    const d = lineDiff('same\ntext', 'same\ntext');
    expect(d.added.size + d.removed.size).toBe(0);
  });
});
