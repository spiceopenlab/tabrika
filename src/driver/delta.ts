// What changed since the last snapshot of a tab: `snapshot --delta` prints only that, in agent-browser 0.45's JSON
// (test/driver/golden/b-delta.txt), when it is shorter than the whole text, and the whole text when it is not, when the
// options differ, or when there is nothing to compare with. The last snapshot is kept with its options for each tab,
// which `diff snapshot` compares with too.
import { escaped } from './output.ts';
import type { RefEntry } from './refs.ts';
import type { Read, SnapshotOptions } from './snapshot.ts';
import type { Tab } from './types.ts';

/** The last snapshot of a tab. */
export interface Last {
  revision: number;
  options: SnapshotOptions;
  lines: readonly string[];
  entries: ReadonlyMap<number, RefEntry>;
}

const kept = new WeakMap<Tab, Last>();

/** The last snapshot of this tab, if any. */
export const lastOf = (tab: Tab): Last | undefined => kept.get(tab);

/** Keeps a snapshot as the tab's last one, and gives the one before it. */
export function keepLast(tab: Tab, read: Read, options: SnapshotOptions): { now: Last; before: Last | undefined } {
  const before = kept.get(tab);
  const now = { revision: (before?.revision ?? 0) + 1, options, lines: read.lines, entries: read.entries };
  kept.set(tab, now);
  return { now, before };
}

/** Options as one text, the same for the same options: a snapshot is compared with one taken alike. */
export function sameOptions(a: SnapshotOptions, b: SnapshotOptions): boolean {
  const all = ({ interactive, compact, depth, selector, urls }: SnapshotOptions) =>
    JSON.stringify([interactive === true, compact === true, depth ?? null, selector ?? null, urls === true]);
  return all(a) === all(b);
}

/** The refs a text shows, by number: what its lines name, of all the page has. */
function shown({ lines, entries }: Last): Map<number, RefEntry> {
  const refs = new Map<number, RefEntry>();
  for (const line of lines) {
    const n = Number(/ref=e(\d+)[,\]]/.exec(line)?.[1]);
    const entry = entries.get(n);
    if (entry !== undefined) refs.set(n, entry);
  }
  return refs;
}

type Change =
  | { op: 'remove'; ref: string }
  | { field: 'role' | 'name'; op: 'replace'; ref: string; value: string }
  | { node: { name: string; role: string }; op: 'add'; ref: string };

/** What changed among the refs: those gone, then those with another role or name, and those new. */
function changesOf(before: ReadonlyMap<number, RefEntry>, now: ReadonlyMap<number, RefEntry>): Change[] {
  const changes: Change[] = [];
  const sorted = (refs: ReadonlyMap<number, RefEntry>) => [...refs].sort(([a], [b]) => a - b);
  for (const [n] of sorted(before)) if (!now.has(n)) changes.push({ op: 'remove', ref: `@e${n}` });
  for (const [n, { role, name }] of sorted(now)) {
    const was = before.get(n);
    if (was === undefined) changes.push({ node: { name, role }, op: 'add', ref: `@e${n}` });
    else {
      if (was.role !== role) changes.push({ field: 'role', op: 'replace', ref: `@e${n}`, value: role });
      if (was.name !== name) changes.push({ field: 'name', op: 'replace', ref: `@e${n}`, value: name });
    }
  }
  return changes;
}

/** The one stretch of lines that differs: how many go, from where, and what comes in their place. */
function treeChange(before: readonly string[], now: readonly string[]) {
  let start = 0;
  while (start < before.length && start < now.length && before[start] === now[start]) start++;
  let end = 0;
  while (end < before.length - start && end < now.length - start && before.at(-1 - end) === now.at(-1 - end)) end++;
  return {
    deleteCount: before.length - start - end,
    lines: now.slice(start, now.length - end),
    startLine: start,
  };
}

/** A tab's snapshot since the one before: its text as `snapshot --delta` prints it, and what `--json` says. */
export function deltaOf(now: Last, before: Last | undefined, full = false): { lines: string[]; data: unknown } {
  const refs = Object.fromEntries(
    [...shown(now)].sort(([a], [b]) => a - b).map(([n, { name, role }]) => [`e${n}`, { name, role }]),
  );
  const whole = {
    lines: [...now.lines],
    data: { kind: 'full', refs, revision: now.revision, tree: now.lines.join('\n') },
  };
  if (full || before === undefined || !sameOptions(now.options, before.options)) return whole;
  const base = { baseRevision: before.revision };
  const tree = treeChange(before.lines, now.lines);
  const changes = changesOf(shown(before), shown(now));
  if (tree.deleteCount === 0 && tree.lines.length === 0 && changes.length === 0) {
    return {
      lines: [`unchanged (revision ${now.revision})`],
      data: { ...base, kind: 'unchanged', revision: now.revision },
    };
  }
  const delta = { ...base, changes, kind: 'delta', revision: now.revision, treeChange: tree };
  const text = JSON.stringify(delta, null, 2);
  return text.length < whole.data.tree.length ? { lines: text.split('\n').map(escaped), data: delta } : whole;
}
