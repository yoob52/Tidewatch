// 把 git diff 的输出拆成按文件、带左右行号的行

export interface FilePatch {
  path: string;
  status: 'A' | 'M' | 'D';
  rows: [number | null, number | null, 'ctx' | 'add' | 'del' | 'hunk', string][];
}

/** 把 `git diff` 的输出按文件拆开，并算出左右行号。 */
export function parsePatch(patch: string): FilePatch[] {
  const files: FilePatch[] = [];
  let cur: FilePatch | null = null;
  let a = 0;
  let b = 0;
  let inHunk = false;
  for (const line of patch.split('\n')) {
    if (line.startsWith('diff --git ')) {
      const m = / b\/(.+)$/.exec(line);
      cur = { path: m ? m[1] : line.slice(11), status: 'M', rows: [] };
      files.push(cur);
      inHunk = false;
    } else if (!cur) {
      continue;
    } else if (!inHunk && line.startsWith('new file')) {
      cur.status = 'A';
    } else if (!inHunk && line.startsWith('deleted file')) {
      cur.status = 'D';
    } else if (line.startsWith('@@')) {
      const m = /^@@ -(\d+)(?:,\d+)? \+(\d+)/.exec(line);
      a = m ? Number(m[1]) : 0;
      b = m ? Number(m[2]) : 0;
      inHunk = true;
      cur.rows.push([null, null, 'hunk', line]);
    } else if (!inHunk || line.startsWith('\\')) {
      continue;
    } else if (line.startsWith('+')) {
      cur.rows.push([null, b++, 'add', line.slice(1)]);
    } else if (line.startsWith('-')) {
      cur.rows.push([a++, null, 'del', line.slice(1)]);
    } else {
      cur.rows.push([a++, b++, 'ctx', line.slice(1)]);
    }
  }
  return files;
}
