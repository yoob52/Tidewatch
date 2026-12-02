// 轻量 Markdown：标题、列表（含有序 / 任务）、引用、表格（含对齐）、分隔线、带高亮的代码块、
// 行内 code / 加粗 / 斜体 / 删除线 / 链接；传 prev 时按真实逐行 diff 标出新增和删除
import { useMemo, type MouseEvent, type ReactNode } from 'react';
import { api } from './api';
import { highlight, langFamily } from './highlight';
import { parseImages, PrdImage, type ImageActions } from './images';
import { lineDiff } from './lineDiff';
import { inlineTokens, type InlineTok } from './mdInline';

const openExternal = (e: MouseEvent<HTMLAnchorElement>) => {
  const href = e.currentTarget.getAttribute('href') ?? '';
  if (href.startsWith('#')) return;
  e.preventDefault();
  void api.openUrl(href).catch(() => undefined);
};

function renderTokens(toks: InlineTok[]): ReactNode[] {
  return toks.map((t, i) => {
    switch (t.t) {
      case 'text':
        return t.v;
      case 'code':
        return <code key={i}>{t.v}</code>;
      case 'strong':
        return <strong key={i}>{renderTokens(t.c)}</strong>;
      case 'em':
        return <em key={i}>{renderTokens(t.c)}</em>;
      case 'del':
        return <s key={i}>{renderTokens(t.c)}</s>;
      case 'link':
        return (
          <a key={i} href={t.href} title={t.href} onClick={openExternal}>
            {renderTokens(t.c)}
          </a>
        );
    }
  });
}

function inline(s: string, key: number): ReactNode {
  return <span key={key}>{renderTokens(inlineTokens(s))}</span>;
}

export function Inline({ text }: { text: string }) {
  return <>{inline(text, 0)}</>;
}

const IMAGE_RE = /!\[[^\]\n]*\]\(attachment:[^)]*\)/g;

/** 一段里夹着图片引用（导入的 docx 表格里常见）：文字照常排，图片就地显示。 */
function rich(text: string, images?: ImageActions): ReactNode {
  const imgs = parseImages(text);
  if (!imgs.length) return inline(text, 0);
  const out: ReactNode[] = [];
  let at = 0;
  imgs.forEach((img, k) => {
    const before = text.slice(at, img.start);
    if (before.trim()) out.push(inline(before, k * 2));
    out.push(<PrdImage key={k * 2 + 1} img={img} actions={images} />);
    at = img.end;
  });
  if (text.slice(at).trim()) out.push(inline(text.slice(at), imgs.length * 2));
  return out;
}

export const cells = (l: string) =>
  l
    .trim()
    .replace(/^\||\|$/g, '')
    .split(/(?<!\\)\|/)
    .map((c) => c.trim().replace(/\\\|/g, '|'));

const SEP_RE = /^\s*\|?[\s:|-]+\|?\s*$/;
type Align = 'left' | 'center' | 'right' | undefined;
export const aligns = (sep: string): Align[] =>
  cells(sep).map((c) => (c.startsWith(':') && c.endsWith(':') ? 'center' : c.endsWith(':') ? 'right' : c.startsWith(':') ? 'left' : undefined));

export function CodeBlock({ code, lang, className }: { code: string; lang?: string | null; className?: string }) {
  const fam = langFamily(lang);
  if (!fam) return <pre className={`plain boxed ${className ?? ''}`.trim()}>{code}</pre>;
  return (
    <pre className={`plain boxed hl ${className ?? ''}`.trim()} data-lang={lang ?? undefined}>
      <code>
        {highlight(code, lang).map((t, i) => (t.k === 'plain' ? t.v : <span key={i} className={`tk-${t.k}`}>{t.v}</span>))}
      </code>
    </pre>
  );
}

type Mark = 'ins' | 'del' | undefined;
interface Line {
  text: string;
  mark: Mark;
  key: string;
}

const FENCE_RE = /^\s*```\s*([\w+#.-]*)/;
const ITEM_RE = /^\s*([-*+]|\d+[.)])\s+(.*)$/;
const TASK_RE = /^\[([ xX])\]\s+(.*)$/;
const HR_RE = /^\s*(?:-{3,}|\*{3,}|_{3,})\s*$/;

/** 把正文和（可选的）上一版合成一串带标记的行：新增行标 ins，删掉的旧行插回原位置标 del。 */
export function markLines(src: string, prev?: string | null): Line[] {
  const lines = src.split('\n');
  if (prev == null) return lines.map((text, i) => ({ text, mark: undefined, key: `${i}` }));
  const { added, removed } = lineDiff(prev, src);
  const out: Line[] = [];
  const pushRemoved = (i: number) =>
    removed.get(i)?.forEach((text, k) => out.push({ text, mark: 'del', key: `d${i}-${k}` }));
  lines.forEach((text, i) => {
    pushRemoved(i);
    out.push({ text, mark: added.has(i) ? 'ins' : undefined, key: `${i}` });
  });
  pushRemoved(lines.length);
  return out;
}

/** `prev`：上一版正文，用来标出本版新增和删掉的行。`images`：传了就在每张图上显示改效力 / 替换 / 移除的按钮。 */
export function Md({ src, prev, images }: { src: string; prev?: string | null; images?: ImageActions }) {
  const blocks = useMemo(() => renderLines(markLines(src, prev), images), [src, prev, images]);
  return <>{blocks}</>;
}

function renderLines(lines: Line[], images?: ImageActions): ReactNode[] {
  const out: ReactNode[] = [];
  // 有序列表显式写 value：删掉的步骤保留旧编号，不占当前版本的序号
  let list: { ordered: boolean; next: number | null; items: ReactNode[] } | null = null;
  let table: Line[] = [];
  let quote: Line[] = [];
  let code: { lang: string; lines: string[]; mark: Mark; key: string } | null = null;
  let delCode: { lang: string; lines: string[]; key: string } | null = null;
  // 按上一版的结构判断删掉的行是否在代码块里；ins 行上一版没有，不参与
  let prevInCode = false;
  // 只隔着删掉的内容时，后面的有序列表接着编号
  let carryNext: number | null = null;
  let lineIsContent = false;
  const pushDelCode = () => {
    if (!delCode) return;
    const c = delCode;
    delCode = null;
    if (!c.lines.length) return;
    flush();
    out.push(<CodeBlock key={c.key} code={c.lines.join('\n')} lang={c.lang} className="del" />);
  };
  const flushList = () => {
    if (!list) return;
    const key = `l${out.length}`;
    out.push(
      list.ordered ? (
        <ol key={key}>{list.items}</ol>
      ) : (
        <ul key={key}>{list.items}</ul>
      ),
    );
    carryNext = list.ordered && !lineIsContent ? list.next : null;
    list = null;
  };
  const flushTable = () => {
    if (!table.length) return;
    const sep = table.find((r) => SEP_RE.test(r.text));
    const al = sep ? aligns(sep.text) : [];
    const rows = table.filter((r) => !SEP_RE.test(r.text));
    const [head, ...body] = rows;
    out.push(
      <table key={`t${out.length}`} className="mdtable">
        {head && (
          <thead>
            <tr className={head.mark}>
              {cells(head.text).map((c, i) => (
                <th key={i} style={al[i] ? { textAlign: al[i] } : undefined}>
                  {rich(c, images)}
                </th>
              ))}
            </tr>
          </thead>
        )}
        <tbody>
          {body.map((r) => (
            <tr key={r.key} className={r.mark}>
              {cells(r.text).map((c, j) => (
                <td key={j} style={al[j] ? { textAlign: al[j] } : undefined}>
                  {c.split('<br>').map((x, k) => (
                    <div key={k}>{rich(x, images)}</div>
                  ))}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>,
    );
    table = [];
  };
  const flushQuote = () => {
    if (!quote.length) return;
    out.push(<blockquote key={`q${out.length}`}>{renderLines(quote, images)}</blockquote>);
    quote = [];
  };
  const flush = () => {
    flushList();
    flushTable();
    flushQuote();
  };

  for (const { text: l, mark, key } of lines) {
    const fence = FENCE_RE.exec(l);
    const wasInCode = prevInCode;
    if (fence && mark !== 'ins') prevInCode = !prevInCode;
    if (mark === 'del' && (fence || wasInCode)) {
      // 删掉的代码按原样显示成删除，别当 Markdown 解析
      if (code) code.mark = 'ins';
      else if (fence) {
        pushDelCode();
        if (prevInCode) delCode = { lang: fence[1], lines: [], key };
      } else {
        delCode ??= { lang: '', lines: [], key };
        delCode.lines.push(l);
      }
      continue;
    }
    pushDelCode();
    lineIsContent = mark !== 'del' && !!l.trim() && !ITEM_RE.test(l);
    if (lineIsContent) carryNext = null;
    if (code) {
      // 代码块按整块标：块里有增删就整块标成改过
      if (mark === 'del') {
        code.mark = 'ins';
        continue;
      }
      if (fence && !fence[1]) {
        out.push(<CodeBlock key={code.key} code={code.lines.join('\n')} lang={code.lang} className={code.mark} />);
        code = null;
      } else {
        code.lines.push(l);
        if (mark) code.mark = mark;
      }
      continue;
    }
    if (fence) {
      flush();
      code = { lang: fence[1], lines: [], mark, key };
      continue;
    }
    if (/^\s*>/.test(l)) {
      flushList();
      flushTable();
      quote.push({ text: l.replace(/^\s*> ?/, ''), mark, key });
      continue;
    }
    if (quote.length) flushQuote();
    if (l.trimStart().startsWith('|')) {
      flushList();
      table.push({ text: l, mark, key });
      continue;
    }
    if (table.length) flushTable();
    const imgs = parseImages(l);
    if (imgs.length) {
      // 图片各占一块；同一行里的文字留在前面照常显示
      flush();
      const rest = l.replace(IMAGE_RE, ' ').trim();
      if (mark === 'del') {
        out.push(<p key={key} className="del">{l}</p>);
        continue;
      }
      if (rest) out.push(<p key={key} className={mark}>{inline(rest, 0)}</p>);
      imgs.forEach((img, k) => out.push(<PrdImage key={`${key}-${k}`} img={img} actions={images} added={mark === 'ins'} />));
      continue;
    }
    if (HR_RE.test(l)) {
      flush();
      out.push(<hr key={key} className={mark} />);
      continue;
    }
    const item = ITEM_RE.exec(l);
    if (item) {
      const ordered = /\d/.test(item[1]);
      if (list && list.ordered !== ordered) flushList();
      if (!list) {
        list = { ordered, next: ordered ? carryNext : null, items: [] };
        carryNext = null;
      }
      let value: number | undefined;
      if (ordered) {
        const own = parseInt(item[1], 10) || 1;
        // 删掉的步骤显示它在上一版所处的位置，不推进当前版的序号
        if (mark === 'del') value = list.next ?? own;
        else {
          value = list.next ?? own;
          list.next = value + 1;
        }
      }
      const task = TASK_RE.exec(item[2]);
      list.items.push(
        <li key={key} value={value} className={[mark, task ? 'task' : ''].filter(Boolean).join(' ') || undefined}>
          {task && <input type="checkbox" checked={task[1] !== ' '} readOnly tabIndex={-1} />}
          {inline(task ? task[2] : item[2], 0)}
        </li>,
      );
      continue;
    }
    flush();
    const h = /^(#{1,6})\s+(.*)$/.exec(l);
    if (h) {
      const body = inline(h[2], 0);
      if (h[1].length === 1) out.push(<h2 key={key} className={mark}>{body}</h2>);
      else if (h[1].length === 2) out.push(<h3 key={key} className={mark}>{body}</h3>);
      else out.push(<h4 key={key} className={mark}>{body}</h4>);
    } else if (l.trim()) out.push(<p key={key} className={mark}>{inline(l, 0)}</p>);
  }
  pushDelCode();
  if (code) {
    const c = code as { lang: string; lines: string[]; mark: Mark; key: string };
    out.push(<CodeBlock key={c.key} code={c.lines.join('\n')} lang={c.lang} className={c.mark} />);
  }
  flush();
  return out;
}
