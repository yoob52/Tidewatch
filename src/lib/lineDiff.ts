// PRD 两版之间的逐行对比：标出新版里新增的行，以及每处被删掉的旧行该插在新版哪一行前面
import { diffArrays } from 'diff';

export interface LineDiff {
  /** 新版里新增 / 改过的行号（从 0 起）；空行不算。 */
  added: Set<number>;
  /** 键是新版行号：这些旧行在它前面被删掉了；键等于总行数表示删在末尾。 */
  removed: Map<number, string[]>;
}

export function lineDiff(prev: string, next: string): LineDiff {
  const a = prev.split('\n');
  const b = next.split('\n');
  const added = new Set<number>();
  const removed = new Map<number, string[]>();
  let at = 0;
  for (const part of diffArrays(a, b, { comparator: (l, r) => l.trimEnd() === r.trimEnd() })) {
    if (part.added) {
      part.value.forEach((l, k) => {
        if (l.trim()) added.add(at + k);
      });
      at += part.value.length;
    } else if (part.removed) {
      const gone = part.value.filter((l) => l.trim());
      if (gone.length) removed.set(at, [...(removed.get(at) ?? []), ...gone]);
    } else {
      at += part.value.length;
    }
  }
  return { added, removed };
}
