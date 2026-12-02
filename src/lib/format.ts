// 时长、Token、花费、时间戳和本地日期的格式化；不依赖界面，方便单测

export function fmtDur(seconds: number): string {
  const s = Math.max(0, Math.round(seconds));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const x = s % 60;
  const mm = String(m).padStart(2, '0');
  const ss = String(x).padStart(2, '0');
  return h ? `${h}:${mm}:${ss}` : `${mm}:${ss}`;
}

export function fmtTok(n: number): string {
  return n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `${(n / 1e3).toFixed(1)}k` : String(n);
}

export function fmtCost(v: number | null | undefined): string {
  return v == null ? '—' : `$ ${v.toFixed(v > 0 && v < 0.01 ? 4 : 2)}`;
}

/** 库里的时间是 UTC（`YYYY-MM-DD HH:MM:SS` 或 ISO）。 */
export function parseTs(ts: string | null | undefined): number | null {
  if (!ts) return null;
  const iso = ts.includes('T') ? ts : `${ts.replace(' ', 'T')}Z`;
  const n = Date.parse(iso);
  return Number.isNaN(n) ? null : n;
}

export function runSeconds(r: { started_at: string | null; finished_at: string | null }, now = Date.now()): number {
  const a = parseTs(r.started_at);
  if (a == null) return 0;
  return ((parseTs(r.finished_at) ?? now) - a) / 1000;
}

/** 本地日期 YYYY-MM-DD；和统计里按本地时间分天的口径一致（toISOString 是 UTC 日期，东八区凌晨会错一天）。 */
export function localDay(d: Date = new Date()): string {
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}
