import { describe, expect, it } from 'vitest';
import { highlight, langFamily } from '../highlight';

const kinds = (code: string, lang: string) => highlight(code, lang).filter((t) => t.k !== 'plain').map((t) => [t.k, t.v]);

describe('highlight', () => {
  it('keeps unknown or missing languages as plain text', () => {
    expect(langFamily(undefined)).toBeNull();
    expect(langFamily('mermaid')).toBeNull();
    expect(highlight('a -> b', '')).toEqual([{ k: 'plain', v: 'a -> b' }]);
  });

  it('tokenizes TypeScript keywords, strings, numbers, calls and comments', () => {
    expect(kinds("const n = parse('x', 42); // done", 'ts')).toEqual([
      ['kw', 'const'],
      ['fn', 'parse'],
      ['str', "'x'"],
      ['num', '42'],
      ['com', '// done'],
    ]);
  });

  it('uses # comments for Python and shell', () => {
    expect(kinds('def f(): # hi', 'python')).toEqual([
      ['kw', 'def'],
      ['fn', 'f'],
      ['com', '# hi'],
    ]);
  });

  it('matches SQL keywords case-insensitively', () => {
    expect(kinds('SELECT id FROM t -- note', 'sql')).toEqual([
      ['kw', 'SELECT'],
      ['kw', 'FROM'],
      ['com', '-- note'],
    ]);
  });

  it('does not treat Rust lifetimes as strings', () => {
    expect(kinds("fn f<'a>(s: &'a str) { let c = 'x'; }", 'rust')).toEqual([
      ['kw', 'fn'],
      ['kw', 'let'],
      ['str', "'x'"],
    ]);
  });

  it('round-trips the source text', () => {
    const src = 'let x = "a\\"b"; /* c */ x += 0x1f;';
    expect(highlight(src, 'js').map((t) => t.v).join('')).toBe(src);
  });
});
