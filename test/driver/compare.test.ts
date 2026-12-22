// What two snapshots differ by, with no browser: the unified text `diff snapshot` prints (src/driver/text-diff.ts), the
// lines `snapshot --delta` prints (delta.ts), and which last snapshot `diff snapshot` compares with (diff.ts).
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { deltaOf, type Last, sameOptions } from '../../src/driver/delta.ts';
import { DIFF, withoutRefs } from '../../src/driver/diff.ts';
import { difference } from '../../src/driver/text-diff.ts';
import type { Call, Session } from '../../src/driver/types.ts';

const numbered = (from: number, to: number, change: Record<number, string> = {}) =>
  Array.from({ length: to - from + 1 }, (_, n) => change[from + n] ?? String(from + n)).join('\n');

describe('the difference of two texts', () => {
  it('is empty for the same text, and tells the lines that go from those that come', () => {
    assert.deepEqual(difference('a\nb', 'a\nb'), { text: '', additions: 0, removals: 0, unchanged: 2 });
    assert.deepEqual(difference('a\nb\nc\n', 'a\nx\ny\nc\n'), {
      text: '--- before\n+++ after\n@@ -1,3 +1,4 @@\n a\n-b\n+x\n+y\n c\n',
      additions: 2,
      removals: 1,
      unchanged: 2,
    });
  });

  it('marks a last line with no line break, and counts one line without a comma', () => {
    assert.equal(
      difference('a', 'a\nb').text,
      '--- before\n+++ after\n@@ -1 +1,2 @@\n-a\n\\ No newline at end of file\n+a\n+b\n\\ No newline at end of file\n',
    );
    assert.equal(difference('', 'a\n').text, '--- before\n+++ after\n@@ -0,0 +1 @@\n+a\n');
  });

  it('keeps three lines around each change, and joins the changes whose lines meet', () => {
    const before = `${numbered(1, 30)}\n`;
    const { text, unchanged } = difference(before, `${numbered(1, 30, { 5: 'five', 11: 'eleven', 25: 'far' })}\n`);
    assert.deepEqual(text.match(/^@@.*$/gm), ['@@ -2,13 +2,13 @@', '@@ -22,7 +22,7 @@']);
    assert.equal(unchanged, 27);
  });
});

const last = (revision: number, lines: string[], names: Record<number, string>, options = {}): Last => ({
  revision,
  options,
  lines,
  entries: new Map(Object.entries(names).map(([n, name]) => [Number(n), { role: 'button', name, nth: 0 } as never])),
});

describe('what a snapshot says since the last one', () => {
  const lines = (first: string) => [
    `- button "${first}" [ref=e1]`,
    ...Array.from({ length: 40 }, (_, n) => `- StaticText "line ${n}"`),
  ];

  it('is what changed when that is shorter, and the whole of it when it is not or its options differ', () => {
    const before = last(1, lines('Go'), { 1: 'Go' });
    const now = last(2, lines('Gone'), { 1: 'Gone' });
    const { lines: said, data } = deltaOf(now, before);
    assert.deepEqual(JSON.parse(said.join('\n')), data);
    assert.deepEqual(data, {
      baseRevision: 1,
      changes: [{ field: 'name', op: 'replace', ref: '@e1', value: 'Gone' }],
      kind: 'delta',
      revision: 2,
      treeChange: { deleteCount: 1, lines: ['- button "Gone" [ref=e1]'], startLine: 0 },
    });
    assert.deepEqual(deltaOf(now, before, true).lines, now.lines);
    assert.deepEqual(deltaOf(now, undefined).lines, now.lines);
    assert.deepEqual(deltaOf(now, { ...before, options: { compact: true } }).lines, now.lines);
    assert.deepEqual(deltaOf({ ...before, revision: 2 }, before).lines, ['unchanged (revision 2)']);
  });

  it('holds options that say the same for the same', () => {
    assert.equal(sameOptions({}, { interactive: false }), true);
    assert.equal(sameOptions({ depth: 3 }, { depth: 2 }), false);
  });
});

describe('diff snapshot', () => {
  it('leaves the refs out of a line, wherever they stand in it', () => {
    assert.equal(
      withoutRefs(['- heading "A" [level=1, ref=e1]', '- link "B" [ref=e12]', '- checkbox "C" [ref=e3, checked]']),
      '- heading "A" [level=1]\n- link "B"\n- checkbox "C" [checked]',
    );
  });

  it('refuses the words agent-browser refuses, before it asks the page anything', async () => {
    const session = { tabs: { current: () => assert.fail('no tab is asked for') } } as unknown as Session;
    const said = async (words: string[], flags: [string, string | true][] = []) => {
      const call: Call = { name: 'diff', words, flags: new Map(flags), cwd: '/' };
      const { status, stderr } = await DIFF.run(call, session);
      assert.equal(status, 1);
      return stderr;
    };
    assert.match(await said([]), /^Missing arguments for: diff\n/);
    assert.match(await said(['x']), /^Unknown subcommand: x\nValid options: snapshot, screenshot, url\n/);
    assert.match(await said(['snapshot'], [['--full', true]]), /^Unknown flag: --full\n/);
    assert.match(await said(['snapshot'], [['-d', 'x']]), /^--depth expects an integer/);
    assert.match(await said(['screenshot']), /^Missing arguments for: diff screenshot\n/);
    for (const threshold of ['x', '1.1', '-1', '']) {
      const flags: [string, string][] = [
        ['-b', 'a.png'],
        ['-t', threshold],
      ];
      assert.match(await said(['screenshot'], flags), /^Invalid threshold value: /, threshold);
    }
    assert.match(await said(['url', 'a']), /^Missing arguments for: diff url\n/);
    assert.match(await said(['url', 'a', 'b'], [['--full', true]]), /^--full only applies to the screenshot diff/);
  });
});
