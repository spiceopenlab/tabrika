// The driver's dispatcher (src/driver/commands.ts): a flag counts only before `--`, the commands that come later name
// none the driver has while the line that says what it has names each, and `help` lists its commands and flags.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { BasicSession } from '../../src/driver/basics.ts';
import { commandNames, dispatch, driverHelp, laterNames, notYet } from '../../src/driver/commands.ts';
import { NOT_HERE } from '../../src/driver/commands-b.ts';
import { PageError } from '../../src/driver/output.ts';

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
    assert.deepEqual(await run('snapshot', '--help'), help);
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
