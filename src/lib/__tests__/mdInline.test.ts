import { describe, expect, it } from 'vitest';
import { inlineTokens, safeHref } from '../mdInline';

describe('inlineTokens', () => {
  it('parses code, bold, italic and strikethrough', () => {
    expect(inlineTokens('a `x` **b** *c* ~~d~~')).toEqual([
      { t: 'text', v: 'a ' },
      { t: 'code', v: 'x' },
      { t: 'text', v: ' ' },
      { t: 'strong', c: [{ t: 'text', v: 'b' }] },
      { t: 'text', v: ' ' },
      { t: 'em', c: [{ t: 'text', v: 'c' }] },
      { t: 'text', v: ' ' },
      { t: 'del', c: [{ t: 'text', v: 'd' }] },
    ]);
  });

  it('parses markdown links and bare URLs without trailing punctuation', () => {
    expect(inlineTokens('见 [文档](https://a.dev/x) 或 https://b.dev/y。')).toEqual([
      { t: 'text', v: '见 ' },
      { t: 'link', href: 'https://a.dev/x', c: [{ t: 'text', v: '文档' }] },
      { t: 'text', v: ' 或 ' },
      { t: 'link', href: 'https://b.dev/y', c: [{ t: 'text', v: 'https://b.dev/y' }] },
      { t: 'text', v: '。' },
    ]);
    expect(inlineTokens('see https://c.dev.')[1]).toEqual({ t: 'link', href: 'https://c.dev', c: [{ t: 'text', v: 'https://c.dev' }] });
  });

  it('renders unsafe link schemes as plain text', () => {
    expect(inlineTokens('[x](javascript:void)')).toEqual([{ t: 'text', v: 'x' }]);
    expect(safeHref('javascript:alert(1)')).toBeNull();
    expect(safeHref('#/ticket/T-1')).toBe('#/ticket/T-1');
  });

  it('only links https URLs, since the desktop opener refuses anything else', () => {
    expect(inlineTokens('http://a.dev and [m](mailto:x@y.z)')).toEqual([{ t: 'text', v: 'http://a.dev and m' }]);
    expect(safeHref('HTTPS://a.dev/X')).toBe('https://a.dev/X');
  });

  it('keeps balanced parentheses in link targets', () => {
    expect(inlineTokens('[w](https://e.org/wiki/A_(b))')).toEqual([
      { t: 'link', href: 'https://e.org/wiki/A_(b)', c: [{ t: 'text', v: 'w' }] },
    ]);
  });

  it('does not nest a link inside a link caption', () => {
    expect(inlineTokens('[https://a.dev](https://a.dev)')).toEqual([
      { t: 'link', href: 'https://a.dev', c: [{ t: 'text', v: 'https://a.dev' }] },
    ]);
  });

  it('keeps code spans literal', () => {
    expect(inlineTokens('`**not bold**`')).toEqual([{ t: 'code', v: '**not bold**' }]);
  });

  it('does not italicize snake_case identifiers', () => {
    expect(inlineTokens('log_retention_days')).toEqual([{ t: 'text', v: 'log_retention_days' }]);
  });
});
