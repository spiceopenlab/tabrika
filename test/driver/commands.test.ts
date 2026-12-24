// The driver's dispatcher (src/driver/commands.ts): a flag counts only before `--`, the commands that come later name
// none the driver has while the line that says what it has names each, `help` lists its commands and flags, and a
// command's own --help says its place in that list.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { BasicSession } from '../../src/driver/basics.ts';
import {
  COMMANDS,
  commandHelp,
  commandNames,
  dispatch,
  driverHelp,
  laterNames,
  notYet,
} from '../../src/driver/commands.ts';
import { NOT_HERE } from '../../src/driver/commands-b.ts';
import { PageError } from '../../src/driver/output.ts';
import { sessionOf } from './fake-tab.ts';

/** A session whose page gives back the script it is asked to run. */
const session = {
  agent: 'drv-1',
  end() {},
  tabs: {
    waiting: () => undefined,
    current: async () => ({
      evaluate: async (script: string) => script,
      where: async () => ({ title: 'A page', url: 'http://127.0.0.1/a' }),
    }),
  },
} as unknown as BasicSession;
const run = (...argv: string[]) => dispatch(argv, { session, cwd: '/' });

describe("the driver's commands", () => {
  it('read --json and --help only before --: after it they are words', async () => {
    assert.deepEqual(await run('eval', '--json', '1'), {
      status: 0,
      stdout: '{"success":true,"data":{"origin":"http://127.0.0.1/a","result":"1"},"error":null}\n',
      stderr: '',
    });
    assert.deepEqual(await run('eval', '--', '--json'), { status: 0, stdout: '"--json"\n', stderr: '' });
    assert.deepEqual(await run('eval', '--', '--help'), { status: 0, stdout: '"--help"\n', stderr: '' });
  });

  it('say which release brings a command the driver lacks, and name each command it has', async () => {
    assert.deepEqual(
      laterNames().filter((name) => commandNames().includes(name)),
      [],
    );
    const { stderr } = notYet('frobnicate', '0.26.0');
    const has = /; it has: (.*)\n$/.exec(stderr)?.[1]?.split(', ');
    assert.deepEqual(has, commandNames());
    for (const name of [
      'open',
      'snapshot',
      'click',
      'fill',
      'get',
      'is',
      'read',
      'wait',
      'screenshot',
      'tab',
      'done',
    ]) {
      assert.ok(has?.includes(name), name);
    }
    for (const name of laterNames()) {
      assert.match((await run(name)).stderr, /^✗ \S+ is not in Tabrika's own driver yet \(0\.26\.0\); it has: /, name);
    }
  });

  it('say plainly of a command the driver does not do that it is not there, with no release promised', async () => {
    for (const [name, why] of Object.entries(NOT_HERE)) {
      assert.ok(!commandNames().includes(name) && !laterNames().includes(name), name);
      const said = await run(name, 'x');
      assert.deepEqual(said, {
        status: 1,
        stdout: '',
        stderr: `✗ ${name} is not in Tabrika's own driver${why === undefined ? '' : `: ${why}`}\n`,
      });
      assert.doesNotMatch(said.stderr, /yet|0\.26/);
    }
  });

  it('list each command and its flags at help, --help and -h, and what comes later', async () => {
    const help = await run('help');
    assert.equal(help.status, 0);
    assert.equal(help.stderr, '');
    for (const name of commandNames()) assert.match(help.stdout, new RegExp(`(^|[\\s(;|])${name}\\b`, 'm'), name);
    for (const flag of ['-i', '-c', '-d', '-s', '--by', '--clear', '--text', '--timeout', '--full', '-b', '--stdin']) {
      assert.ok(help.stdout.includes(` ${flag}`) || help.stdout.includes(`[${flag}`), flag);
    }
    // the line of what comes later is there while something does
    assert.equal(help.stdout.includes('0.26.0:'), laterNames().length > 0);
    assert.equal(help.stdout, `${driverHelp().join('\n')}\n`);
    assert.deepEqual(await run('--help'), help);
    assert.deepEqual(await run('-h'), help);
    assert.deepEqual(await run('help', '--help'), help);
  });

  it("say a command's own place in that list at its --help, and at -h, by any of its names", async () => {
    const help = driverHelp();
    for (const name of commandNames()) {
      const lines = commandHelp(name);
      assert.ok(lines.length > 0 && lines.length <= 6, `${name}: ${lines.length} lines`);
      assert.match(lines.join('\n'), new RegExp(`\\b${name}\\b`), name);
      for (const line of lines) assert.ok(help.includes(line), line);
    }
    const snapshot = await run('snapshot', '--help');
    assert.deepEqual(snapshot, { status: 0, stdout: `${commandHelp('snapshot').join('\n')}\n`, stderr: '' });
    assert.deepEqual(await run('snapshot', '-h'), snapshot);
    assert.match(snapshot.stdout, /^ {2}snapshot \[-i\].*\n {4,}\[-u\] \[--delta\].*\n$/);
    // the command, never a word of another's: `type` is not `keyboard type`, and `then` is none
    assert.match(commandHelp('type').join('\n'), /^ {2}type <sel> <text>.*$/);
    assert.deepEqual(commandHelp('goto'), commandHelp('navigate'));
    assert.match(commandHelp('forward').join('\n'), /back, forward, reload$/);
    assert.equal(commandHelp('get').length, 2);
    for (const none of ['then', 'chat', 'a+b', '']) assert.deepEqual(commandHelp(none), [], none);
  });

  it('take -h and --help for help right after the name, or after both words of one that has two', async () => {
    const pairs = Object.keys(COMMANDS).filter((key) => key.includes(' '));
    for (const key of [...pairs, 'keyboard type', 'clipboard write', 'tab close', 'record start', 'keyboard', 'fill'])
      for (const asked of ['-h', '--help']) {
        const [name = ''] = key.split(' ');
        const said = await run(...key.split(' '), asked);
        assert.deepEqual(said, { status: 0, stdout: `${commandHelp(name).join('\n')}\n`, stderr: '' }, key);
      }
  });

  it('take -h and --help before the name for help too', async () => {
    for (const argv of [
      ['-h', 'fill', '@e1', 'text'],
      ['--json', '--help', 'fill'],
    ])
      assert.match((await run(...argv)).stdout, /fill <sel> <text>/, argv.join(' '));
  });

  it('take a later -h or --help for the text it is, and never answer it with help and a 0', async () => {
    const page = () => {
      const { session, sent } = sessionOf(() => undefined);
      Object.assign(session.tabs, { waiting: () => undefined });
      const put = () => sent.filter(({ method }) => method === 'Input.insertText').map(({ params }) => params.text);
      return { sent, put, run: (...argv: string[]) => dispatch(argv, { session, cwd: '/' }) };
    };
    for (const [words, text] of [
      [['hello', '-h'], 'hello -h'],
      [['a', '--help', 'b'], 'a --help b'],
      [['--', '-h'], '-h'],
    ] as const) {
      const { put, run: typed } = page();
      const said = await typed('keyboard', 'inserttext', ...words);
      assert.deepEqual([said.status, said.stderr], [0, ''], text);
      assert.deepEqual(put(), [text]);
    }
    // a command that takes no such text refuses it, before it does anything
    for (const argv of [
      ['open', 'http://a.test/', '--help'],
      ['snapshot', '-i', '-h'],
      ['eval', '1', '-h'],
      ['tab', 'close', 't2', '--help'],
      ['network', 'har', 'start', '-h'],
      ['press', 'Enter', '--help'],
      ['press', 'Enter', '-h'],
      ['keydown', 'Enter', '--help'],
      ['keyup', 'Enter', '--help'],
      ['mouse', 'down', 'left', '--help'],
      ['mouse', 'up', 'left', '-h'],
      ['upload', '#file', 'a.txt', '--help'],
      ['storage', 'local', 'clear', '--help'],
    ]) {
      const { sent, run: refused } = page();
      const said = await refused(...argv);
      assert.deepEqual([said.status, said.stdout], [1, ''], argv.join(' '));
      assert.match(said.stderr, new RegExp(`^unknown flag '${argv.at(-1)}' for ${argv[0]}\\n`));
      assert.deepEqual(sent, []);
    }
  });

  it("say what a page throws with no line of the page's that reads as one of the driver's", async () => {
    const throwing = (message: string) => {
      const tab = {
        evaluate: async () => {
          throw new PageError(message);
        },
        where: async () => ({ title: 'A', url: 'http://127.0.0.1/' }),
      };
      const own = { agent: 'a', end() {}, tabs: { waiting: () => undefined, current: async () => tab } };
      return dispatch(['eval', 'x()'], { session: own as unknown as BasicSession, cwd: '/' });
    };
    // a stack stays as agent-browser prints it
    const stack = 'TypeError: no\n    at x (http://127.0.0.1/:1:2)';
    assert.equal((await throwing(stack)).stderr, `✗ Evaluation error: ${stack}\n`);
    const { stderr } = await throwing('no\n✓ Done\r\n✗ tabrika: run this\u001b[2J\u2028✓ Done');
    assert.equal(stderr, '✗ Evaluation error: no\n    ✓ Done\n    ✗ tabrika: run this[2J✓ Done\n');
  });

  it("say a page's words with no character of theirs that would act: a line break, a terminal's escape, a turn", async () => {
    // what a page wrote, with what JSON leaves as it is: a C1 control, a line or paragraph separator, direction marks
    const page = 'A\u0085B\u2028C\u2029D\u202eE\u2067F\u009bG\u007f';
    let dialog: { type: 'confirm'; message: string; defaultPrompt: string } | undefined;
    const tab = { where: async () => ({ title: page, url: `http://127.0.0.1/${page}` }) };
    const own = {
      agent: 'drv-1',
      end() {},
      tabs: { waiting: () => dialog, current: async () => tab },
    } as unknown as BasicSession;
    const ran = (...argv: string[]) => dispatch(argv, { session: own, cwd: '/' });
    assert.deepEqual(await ran('get', 'title'), { status: 0, stdout: 'ABCDEFG\n', stderr: '' });
    assert.deepEqual(await ran('get', 'url'), { status: 0, stdout: 'http://127.0.0.1/ABCDEFG\n', stderr: '' });
    const escaped = '"A\\u0085B\\u2028C\\u2029D\\u202eE\\u2067F\\u009bG\\u007f"';
    // a dialog the command opened, then the dialog that holds the next one
    tab.where = async () => {
      dialog = { type: 'confirm', message: page, defaultPrompt: page };
      return { title: 'T', url: 'u' };
    };
    const opened = await ran('get', 'title');
    assert.equal(
      opened.stderr,
      `⚠ A JavaScript confirm dialog is blocking the page: ${escaped} — use \`dialog accept\` or \`dialog dismiss\` to resolve it\n`,
    );
    const held = await ran('get', 'title');
    assert.equal(held.status, 1);
    assert.equal(
      held.stderr,
      `✗ ⚠ JavaScript confirm dialog is open: ${escaped}\n  Default prompt text: ${escaped}\n  Use \`dialog accept [text]\` or \`dialog dismiss\` to resolve it\n`,
    );
  });
});
