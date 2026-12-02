// 代码块的轻量语法高亮：只认关键字、字符串、注释、数字和函数调用，够 PRD / 日志里的片段用
export type TokKind = 'kw' | 'str' | 'com' | 'num' | 'fn' | 'plain';
export interface Tok {
  k: TokKind;
  v: string;
}

type Family = 'c' | 'rust' | 'py' | 'sh' | 'sql' | 'conf' | 'css';

const KEYWORDS: Record<Family, string> = {
  c: 'const let var function return if else for while do switch case break continue new class extends import export from default async await try catch finally throw typeof instanceof in of this null undefined true false void yield interface type enum implements public private protected static readonly as package func go defer chan map struct range nil int string bool',
  rust: 'fn let mut pub struct enum impl trait use mod crate self Self super match if else loop while for in return break continue as where async await move ref const static unsafe dyn type true false Some None Ok Err',
  py: 'def class return if elif else for while in not and or is None True False import from as with try except finally raise lambda yield pass break continue global nonlocal async await self',
  sh: 'if then else elif fi for while do done case esac in function return export local echo exit cd set unset source',
  sql: 'select from where and or not insert into values update set delete create table index alter drop join left right inner outer on group by order having limit offset as null is in like distinct union all primary key references default integer text real begin commit',
  conf: 'true false null yes no on off',
  css: 'important inherit initial none auto',
};

const LANGS: Record<string, Family> = {
  js: 'c', jsx: 'c', ts: 'c', tsx: 'c', javascript: 'c', typescript: 'c', json: 'c', java: 'c', kotlin: 'c', swift: 'c',
  c: 'c', cpp: 'c', 'c++': 'c', cs: 'c', csharp: 'c', go: 'c', golang: 'c', dart: 'c',
  rust: 'rust', rs: 'rust',
  py: 'py', python: 'py',
  sh: 'sh', bash: 'sh', shell: 'sh', zsh: 'sh', console: 'sh', powershell: 'sh', ps1: 'sh', pwsh: 'sh',
  sql: 'sql', sqlite: 'sql',
  yaml: 'conf', yml: 'conf', toml: 'conf', ini: 'conf',
  css: 'css', scss: 'css', less: 'css',
};

/** 认得的语言返回所属家族；不认得（含没写语言）返回 null，按纯文本显示。 */
export function langFamily(lang: string | null | undefined): Family | null {
  return LANGS[(lang ?? '').trim().toLowerCase()] ?? null;
}

const kwSets = new Map<Family, Set<string>>();
const kwSet = (f: Family) => {
  let s = kwSets.get(f);
  if (!s) kwSets.set(f, (s = new Set(KEYWORDS[f].split(' '))));
  return s;
};

const COMMENT: Record<Family, string> = {
  c: String.raw`\/\/[^\n]*|\/\*[\s\S]*?\*\/`,
  rust: String.raw`\/\/[^\n]*|\/\*[\s\S]*?\*\/`,
  css: String.raw`\/\*[\s\S]*?\*\/`,
  py: String.raw`#[^\n]*`,
  sh: String.raw`#[^\n]*`,
  conf: String.raw`#[^\n]*`,
  sql: String.raw`--[^\n]*|\/\*[\s\S]*?\*\/`,
};

const DQ = String.raw`"(?:[^"\\\n]|\\.)*"`;
const SQ = String.raw`'(?:[^'\\\n]|\\.)*'`;
const CHAR = String.raw`'(?:[^'\\\n]|\\.)'`;
const BT = String.raw`\x60(?:[^\x60\\]|\\.)*\x60`;
const NUM = String.raw`\b0x[0-9a-fA-F_]+\b|\b\d[\d_]*(?:\.\d+)?(?:[eE][+-]?\d+)?[a-zA-Z0-9]*\b`;
const WORD = String.raw`[A-Za-z_$][\w$]*`;

export function highlight(code: string, lang: string | null | undefined): Tok[] {
  const fam = langFamily(lang);
  if (!fam) return [{ k: 'plain', v: code }];
  const strs = fam === 'rust' ? [DQ, CHAR] : fam === 'c' || fam === 'sh' ? [DQ, SQ, BT] : [DQ, SQ];
  const re = new RegExp(`(${COMMENT[fam]})|(${strs.join('|')})|(${NUM})|(${WORD})`, 'g');
  const kws = kwSet(fam);
  const out: Tok[] = [];
  const push = (k: TokKind, v: string) => {
    if (!v) return;
    const last = out[out.length - 1];
    if (last && last.k === k && k === 'plain') last.v += v;
    else out.push({ k, v });
  };
  let at = 0;
  for (let m = re.exec(code); m; m = re.exec(code)) {
    push('plain', code.slice(at, m.index));
    const [all, com, str, num, word] = m;
    if (com) push('com', all);
    else if (str) push('str', all);
    else if (num) push('num', all);
    else if (word) {
      const w = fam === 'sql' ? word.toLowerCase() : word;
      if (kws.has(w)) push('kw', word);
      else if (code[re.lastIndex] === '(') push('fn', word);
      else push('plain', word);
    }
    at = re.lastIndex;
  }
  push('plain', code.slice(at));
  return out;
}
