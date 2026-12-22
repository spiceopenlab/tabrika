// `batch` and `--json` without a browser (src/driver/batch-json.ts, json.ts): a command written on one line read as a
// shell reads it, how a batch says each answer and stops, and the JSON of any command's answer, a new one's included.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { parse } from '../../src/driver/args.ts';
import type { BasicSession } from '../../src/driver/basics.ts';
import { batchCommand, dataOf, shellWords } from '../../src/driver/batch-json.ts';
import { asAnswer, errorOf, inJson } from '../../src/driver/json.ts';
import { failed, printed, refused } from '../../src/driver/output.ts';

const session = {
  tabs: { waiting: () => undefined, current: async () => ({ where: async () => ({ title: 'A', url: 'http://a/' }) }) },
} as unknown as BasicSession;

const batch = batchCommand(async ([name, ...words]) => {
  if (name === 'say') return { ...printed(words.join(' ')), data: { said: words.join(' ') } };
  return name === 'fail' ? failed('no') : refused(`Unknown command: ${name}`);
});
const run = (argv: string[], stdin?: string) =>
  batch.run({ ...parse(['batch', ...argv], batch.flags), ...(stdin === undefined ? {} : { stdin }) }, session);

describe('a command on one line', () => {
  it('is read as a shell reads it, and never run by one', () => {
    const cases: [string, string[]][] = [
      ['open  https://a.example/ ', ['open', 'https://a.example/']],
      [`fill "#a b" 'c "d"'`, ['fill', '#a b', 'c "d"']],
      ['fill @e1 ""', ['fill', '@e1', '']],
      ['find text "un closed', ['find', 'text', 'un closed']],
      ['a"b c"d', ['ab cd']],
      ['a\\ b "c\\"d" "\\d+"', ['a b', 'c"d', '\\d+']],
      ['get title && rm $HOME `x`', ['get', 'title', '&&', 'rm', '$HOME', '`x`']],
      ['  ', []],
    ];
    for (const [line, words] of cases) assert.deepEqual(shellWords(line), words, line);
  });
});

describe('batch', () => {
  it('says each answer after a blank line, its errors on stderr, and fails when one did', async () => {
    assert.deepEqual(await run(['say one', 'fail', 'nope', 'say two']), {
      status: 1,
      stdout: 'one\n\n\ntwo\n',
      stderr: '✗ no\n✗ Command 3: Unknown command: nope\n',
    });
    assert.deepEqual(await run(['--bail', 'say one', 'fail', 'say two']), {
      status: 1,
      stdout: 'one\n\n',
      stderr: '✗ no\n',
    });
  });

  it('gives a list with --json, each with its command or its place', async () => {
    const { stdout, status } = await run(['--json', 'say one', 'fail', 'nope']);
    assert.equal(status, 1);
    assert.deepEqual(JSON.parse(stdout), [
      { command: ['say', 'one'], error: null, result: { said: 'one' }, success: true },
      { command: ['fail'], error: 'no', result: null, success: false },
      { command: ['nope'], error: 'Unknown command: nope', success: false },
    ]);
    const { stdout: placed } = await run(['--json', '--omit-command', 'say one']);
    assert.deepEqual(JSON.parse(placed), [{ index: 0, error: null, result: { said: 'one' }, success: true }]);
  });

  it('reads a list of lists of words from stdin, and says so when it is none', async () => {
    assert.equal((await run([], '[["say","a b"],[],["say","c"]]')).stdout, 'a b\n\nc\n');
    assert.equal((await run(['', ' ', 'say x'])).stdout, '\nx\n');
    for (const stdin of ['', '{"a":1}', '["say one"]', '[["say",1]]']) {
      const { status, stderr } = await run([], stdin);
      assert.equal(status, 1, stdin);
      assert.match(stderr, /^✗ Invalid JSON input: .*\. Expected an array of string arrays\.\n$/, stdin);
    }
    assert.deepEqual(await run([], '[]'), { status: 0, stdout: '', stderr: '' });
  });

  it('runs neither a batch in it, nor an end to every session', async () => {
    const { stderr, status } = await run(['batch "say one"', 'close --all', 'session']);
    assert.equal(status, 1);
    assert.match(stderr, /^✗ Not yet implemented: batch\n✗ Command 2: close --all is only supported outside a batch\n/);
    assert.match(stderr, /✗ Command 3: Unknown command: session\n$/);
  });
});

describe('--json', () => {
  it('says what went well, what failed and what was refused as agent-browser does', () => {
    const line = (output: Parameters<typeof asAnswer>[0]) => asAnswer(output).stdout;
    assert.equal(
      line({ ...printed('x'), data: { b: 1, a: [{ d: 1, c: 2 }] } }),
      '{"success":true,"data":{"a":[{"c":2,"d":1}],"b":1},"error":null}\n',
    );
    assert.equal(line(failed('not here')), '{"success":false,"data":null,"error":"not here"}\n');
    assert.equal(
      line(refused('Unknown command: x')),
      '{"error":"Unknown command: x","success":false,"type":"unknown_command"}\n',
    );
    assert.deepEqual(errorOf(refused('Missing arguments for: get', 'Usage: x')).type, 'missing_arguments');
    assert.equal(errorOf(failed('not_editable: no field')).code, 'not_editable');
    // a page's text in it holds no character that acts
    assert.equal(
      line({ ...printed(''), data: { text: 'a\u202eb\u009b' } }),
      '{"success":true,"data":{"text":"a\\u202eb\\u009b"},"error":null}\n',
    );
    assert.deepEqual(inJson(['get', 'url'], failed('no')), failed('no'));
    assert.equal(inJson(['get', 'url', '--json'], failed('no')).status, 1);
  });

  it("reads a command's text back into its fields, and gives the text of one it does not know", async () => {
    const data = (argv: string[], text: string) => dataOf(parse(argv), printed(text), session);
    const cases: [string[], string, unknown][] = [
      [['get', 'text', 'h1'], 'Hi', { origin: 'http://a/', text: 'Hi' }],
      [['get', 'count', 'li'], '3', { count: 3, selector: 'li' }],
      [['get', 'box', 'h1'], 'x: 8\ny: 21.5\nwidth: 100\nheight: 37', { x: 8, y: 21.5, width: 100, height: 37 }],
      [['is', 'visible', 'h1'], 'true', { origin: 'http://a/', visible: true }],
      [['click', '@e1'], '✓ Done', { clicked: '@e1' }],
      [['mouse', 'move', '10', '20'], '✓ Done', { moved: true, x: 10, y: 20 }],
      [['pdf', 'a.pdf'], '✓ PDF saved to /tmp/a.pdf', { path: '/tmp/a.pdf' }],
      [['eval', 'undefined'], 'undefined', { origin: 'http://a/', result: null, unserializable: 'undefined' }],
      [['a-new-one', 'x'], 'what it said', { text: 'what it said' }],
      [['a-new-one', 'x'], '✓ Done', { done: true }],
    ];
    for (const [argv, text, expected] of cases) assert.deepEqual(await data(argv, text), expected, argv.join(' '));
  });
});
