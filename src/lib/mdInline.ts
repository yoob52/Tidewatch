// Markdown 行内语法切成记号：code、链接 / 裸网址、加粗、删除线、斜体；不碰 DOM，方便单测
export type InlineTok =
  | { t: 'text'; v: string }
  | { t: 'code'; v: string }
  | { t: 'strong' | 'em' | 'del'; c: InlineTok[] }
  | { t: 'link'; href: string; c: InlineTok[] };

const INLINE_RE = new RegExp(
  [
    String.raw`\x60([^\x60]+)\x60`,
    String.raw`\[([^\]\n]+)\]\(([^)\s]+)(?:\s+"[^"]*")?\)`,
    String.raw`(https?:\/\/[^\s<>()\u3000-\u303f\uff00-\uffef]+)`,
    String.raw`\*\*([^*\n]+?)\*\*|__([^_\n]+?)__`,
    String.raw`~~([^~\n]+?)~~`,
    String.raw`\*([^*\s][^*\n]*?)\*|(?<![\w\\])_([^_\s][^_\n]*?)_(?!\w)`,
  ].join('|'),
  'g',
);

/** 只放行网页、邮件和应用内（#/…）链接，别的协议当普通文字。 */
export function safeHref(href: string): string | null {
  const h = href.trim();
  return /^(https?:\/\/|mailto:|#)/i.test(h) ? h : null;
}

export function inlineTokens(s: string): InlineTok[] {
  const out: InlineTok[] = [];
  const text = (v: string) => {
    if (!v) return;
    const last = out[out.length - 1];
    if (last?.t === 'text') last.v += v;
    else out.push({ t: 'text', v });
  };
  let at = 0;
  INLINE_RE.lastIndex = 0;
  const matches = [...s.matchAll(INLINE_RE)];
  for (const m of matches) {
    const idx = m.index ?? 0;
    if (idx < at) continue;
    text(s.slice(at, idx));
    let all = m[0];
    const [, code, linkText, linkHref, url, b1, b2, del, i1, i2] = m;
    if (code != null) out.push({ t: 'code', v: code });
    else if (linkText != null) {
      const href = safeHref(linkHref);
      if (href) out.push({ t: 'link', href, c: inlineTokens(linkText) });
      else out.push(...inlineTokens(linkText));
    } else if (url != null) {
      const trimmed = url.replace(/[.,;:!?'"]+$/, '');
      all = trimmed;
      out.push({ t: 'link', href: trimmed, c: [{ t: 'text', v: trimmed }] });
    } else if (b1 != null || b2 != null) out.push({ t: 'strong', c: inlineTokens(b1 ?? b2) });
    else if (del != null) out.push({ t: 'del', c: inlineTokens(del) });
    else if (i1 != null || i2 != null) out.push({ t: 'em', c: inlineTokens(i1 ?? i2) });
    at = idx + all.length;
  }
  text(s.slice(at));
  return out;
}
