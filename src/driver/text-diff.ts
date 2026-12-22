// The difference of two texts, line by line, in the unified form of `diff -u`: the fewest lines out and in (Myers'
// algorithm), three lines of context around each change, and the mark of a last line with no line break. What
// `diff snapshot` and `diff url` print.

/** A line that stayed, went or came. */
interface Step {
  kind: ' ' | '-' | '+';
  line: string;
}

/** A text's lines, each with its line break: a last line without one is another line than one with it. */
const linesOf = (text: string): string[] => text.match(/[^\n]*\n|[^\n]+$/g) ?? [];

/** The most lines out and in the shortest way is looked for: past it, the whole of what differs goes and comes. */
const MOST = 4000;

/** The steps from one list of lines to another, the fewest there are, those that go before those that come. */
function stepsOf(before: readonly string[], after: readonly string[]): Step[] {
  let start = 0;
  while (start < before.length && start < after.length && before[start] === after[start]) start++;
  let end = 0;
  while (end < before.length - start && end < after.length - start && before.at(-1 - end) === after.at(-1 - end)) end++;
  const a = before.slice(start, before.length - end);
  const b = after.slice(start, after.length - end);
  const same = (lines: readonly string[]): Step[] => lines.map((line) => ({ kind: ' ', line }));
  return [...same(before.slice(0, start)), ...shortest(a, b), ...same(before.slice(before.length - end))];
}

function shortest(before: readonly string[], after: readonly string[]): Step[] {
  const whole = (): Step[] => [
    ...before.map((line): Step => ({ kind: '-', line })),
    ...after.map((line): Step => ({ kind: '+', line })),
  ];
  if (before.length === 0 || after.length === 0) return whole();
  // walked from the end: of two ways as short, the one that keeps the later lines, as agent-browser's
  const a = [...before].reverse();
  const b = [...after].reverse();
  // how far into `a` each diagonal (its place in `a` less that in `b`) gets with so many steps; one row kept a step
  const middle = Math.min(MOST, a.length + b.length) + 1;
  const reach = new Int32Array(2 * middle + 1);
  const rows: Int32Array[] = [];
  for (let steps = 0; steps < middle; steps++) {
    rows.push(reach.slice(middle - steps - 1, middle + steps + 2));
    for (let line = -steps; line <= steps; line += 2) {
      const down = line === -steps || (line !== steps && at(reach, middle + line - 1) < at(reach, middle + line + 1));
      let x = down ? at(reach, middle + line + 1) : at(reach, middle + line - 1) + 1;
      while (x < a.length && x - line < b.length && a[x] === b[x - line]) x++;
      reach[middle + line] = x;
      if (x >= a.length && x - line >= b.length) return walked(a, b, rows);
    }
  }
  return whole();
}

const at = (row: Int32Array, index: number): number => row[index] ?? 0;

/** The steps back through the rows kept, from the last to the first: with the lists turned round, in their order. */
function walked(a: readonly string[], b: readonly string[], rows: readonly Int32Array[]): Step[] {
  const back: Step[] = [];
  let [x, y] = [a.length, b.length];
  for (let steps = rows.length - 1; steps >= 0; steps--) {
    const row = rows[steps] ?? new Int32Array();
    const place = (line: number) => at(row, steps + 1 + line);
    const line = x - y;
    const down = line === -steps || (line !== steps && place(line - 1) < place(line + 1));
    const fromX = steps === 0 ? 0 : down ? place(line + 1) : place(line - 1);
    const fromY = steps === 0 ? 0 : fromX - (down ? line + 1 : line - 1);
    while (x > fromX && y > fromY && a[x - 1] === b[y - 1]) {
      back.push({ kind: ' ', line: a[--x] ?? '' });
      y--;
    }
    if (steps === 0) break;
    if (down) back.push({ kind: '+', line: b[--y] ?? '' });
    else back.push({ kind: '-', line: a[--x] ?? '' });
  }
  return ordered(back);
}

/** Each run of changes with the lines that go first, as a person reads it. */
function ordered(steps: readonly Step[]): Step[] {
  const out: Step[] = [];
  let come: Step[] = [];
  for (const step of steps) {
    if (step.kind === '+') come.push(step);
    else if (step.kind === '-') out.push(step);
    else {
      out.push(...come, step);
      come = [];
    }
  }
  return [...out, ...come];
}

/** What two texts differ by. */
export interface Difference {
  /** The unified text, ending with a line break; empty when nothing differs. */
  text: string;
  additions: number;
  removals: number;
  unchanged: number;
}

const CONTEXT = 3;

/** A stretch's place in its text, as a hunk's head gives it: from which line, and how many when not one. */
const place = (from: number, count: number): string =>
  count === 1 ? `${from + 1}` : `${count === 0 ? from : from + 1},${count}`;

/** The unified difference of two texts. */
export function difference(before: string, after: string): Difference {
  const steps = stepsOf(linesOf(before), linesOf(after));
  const count = (kind: Step['kind']) => steps.filter((step) => step.kind === kind).length;
  const counts = { additions: count('+'), removals: count('-'), unchanged: count(' ') };
  const changed = steps.flatMap((step, n) => (step.kind === ' ' ? [] : [n]));
  if (changed.length === 0) return { text: '', ...counts };
  // the hunks: changes closer than their contexts meet are one
  const hunks: { from: number; to: number }[] = [];
  for (const n of changed) {
    const last = hunks.at(-1);
    if (last !== undefined && n - last.to <= 2 * CONTEXT + 1) last.to = n;
    else hunks.push({ from: n, to: n });
  }
  const out = ['--- before\n', '+++ after\n'];
  let [old, now, passed] = [0, 0, 0];
  for (const { from, to } of hunks) {
    const first = Math.max(0, from - CONTEXT);
    for (; passed < first; passed++) {
      if (steps[passed]?.kind !== '+') old++;
      if (steps[passed]?.kind !== '-') now++;
    }
    const lines = steps.slice(first, to + CONTEXT + 1);
    const ofOld = lines.filter(({ kind }) => kind !== '+').length;
    const ofNow = lines.filter(({ kind }) => kind !== '-').length;
    out.push(`@@ -${place(old, ofOld)} +${place(now, ofNow)} @@\n`);
    for (const { kind, line } of lines) {
      out.push(line.endsWith('\n') ? `${kind}${line}` : `${kind}${line}\n\\ No newline at end of file\n`);
    }
  }
  return { text: out.join(''), ...counts };
}
