import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';

vi.hoisted(() => {
  const store = new Map<string, string>();
  const noop = () => undefined;
  Object.assign(globalThis, {
    document: { documentElement: {}, addEventListener: noop, removeEventListener: noop },
    window: { location: { hash: '' }, addEventListener: noop, removeEventListener: noop },
    localStorage: { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => store.set(k, v) },
  });
});

const { Md } = await import('../markdown');
const html = (src: string, prev?: string) => renderToStaticMarkup(createElement(Md, { src, prev }));

describe('Md diff rendering', () => {
  it('marks a code block changed when a line inside it was only deleted', () => {
    expect(html('```\na\n```', '```\na\nb\n```')).toContain('<pre class="plain boxed ins">');
  });

  it('keeps per-line marks inside quotes', () => {
    const out = html('> a\n> c', '> a\n> b');
    expect(out).toBe(
      '<blockquote><p><span>a</span></p><p class="del"><span>b</span></p><p class="ins"><span>c</span></p></blockquote>',
    );
  });

  it('shows a removed screenshot as a deleted line', () => {
    expect(html('x', 'x\n![s](attachment:abc)')).toContain('<p class="del">![s](attachment:abc)</p>');
  });

  it('does not count deleted steps when numbering an ordered list', () => {
    expect(html('1. a\n2. c', '1. a\n2. b\n2. c')).toBe(
      '<ol><li value="1"><span>a</span></li><li value="2" class="del"><span>b</span></li><li value="2"><span>c</span></li></ol>',
    );
  });

  it('shows a deleted code block literally instead of parsing it as Markdown', () => {
    expect(html('x', 'x\n> ```sh\n> # comment\n> ```')).toContain('<pre class="plain boxed hl del" data-lang="sh">');
    expect(html('x', 'x\n```\n# not a heading\n```')).toContain('<pre class="plain boxed del"># not a heading</pre>');
  });

  it('numbers a deleted step by its former position', () => {
    expect(html('1. a\n1. c', '1. a\n1. b\n1. c')).toBe(
      '<ol><li value="1"><span>a</span></li><li value="2" class="del"><span>b</span></li><li value="2"><span>c</span></li></ol>',
    );
  });

  it('only treats lines as deleted code when they were inside a fence before', () => {
    const out = html('a\nbody', 'a\n```\nbody\n```\n# gone');
    expect(out).not.toContain('<pre');
    expect(out).toContain('<h2 class="del"><span>gone</span></h2>');
  });

  it('keeps numbering a list split only by a deleted code block', () => {
    expect(html('1. a\n1. b', '1. a\n```\nx\n```\n1. b')).toBe(
      '<ol><li value="1"><span>a</span></li></ol><pre class="plain boxed del">x</pre><ol><li value="2"><span>b</span></li></ol>',
    );
  });

  it('restarts numbering after a heading that directly follows a list', () => {
    expect(html('1. a\n## H\n1. b')).toBe(
      '<ol><li value="1"><span>a</span></li></ol><h3><span>H</span></h3><ol><li value="1"><span>b</span></li></ol>',
    );
  });
});
