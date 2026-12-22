// The driver's dispatcher (src/driver/commands.ts): a flag counts only before `--`, the commands that come later name
// none the driver has while the line that says what it has names each, and `help` lists its commands and flags.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { BasicSession } from '../../src/driver/basics.ts';
import { commandNames, dispatch, driverHelp, laterNames } from '../../src/driver/commands.ts';

/** A session whose page gives back the script it is asked to run. */
const session = {
  agent: 'drv-1',
  end() {},
  tabs: { waiting: () => undefined, current: async () => ({ evaluate: async (script: string) => script }) },
} as unknown as BasicSession;
const run = (...argv: string[]) => dispatch(argv, { session, cwd: '/' });

describe("the driver's commands", () => {
  it('read --json and --help only before --: after it they are words', async () => {
    const json = await run('eval', '--json', '1');
    assert.equal(json.status, 1);
    assert.match(json.stderr, /^✗ --json is not in Tabrika's own driver yet \(0\.26\.0\); it has: /);
    assert.deepEqual(await run('eval', '--', '--json'), { status: 0, stdout: '"--json"\n', stderr: '' });
    assert.deepEqual(await run('eval', '--', '--help'), { status: 0, stdout: '"--help"\n', stderr: '' });
  });

  it('say which release brings a command the driver lacks, and name each command it has', async () => {
    assert.deepEqual(
      laterNames().filter((name) => commandNames().includes(name)),
      [],
    );
    const pdf = await run('pdf', 'a.pdf');
    assert.equal(pdf.status, 1);
    const has = /; it has: (.*)\n$/.exec(pdf.stderr)?.[1]?.split(', ');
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

  it('list each command and its flags at help, --help and -h, and what comes later', async () => {
    const help = await run('help');
    assert.equal(help.status, 0);
    assert.equal(help.stderr, '');
    for (const name of commandNames()) assert.match(help.stdout, new RegExp(`(^|[\\s(;|])${name}\\b`, 'm'), name);
    for (const flag of ['-i', '-c', '-d', '-s', '--by', '--clear', '--text', '--timeout', '--full', '-b', '--stdin']) {
      assert.ok(help.stdout.includes(` ${flag}`) || help.stdout.includes(`[${flag}`), flag);
    }
    assert.match(help.stdout, /0\.26\.0: .*\bpdf\b/s);
    // what `tabrika` runs itself is never said to come later
    const later = help.stdout.slice(help.stdout.indexOf('0.26.0:'));
    for (const name of ['download', 'install', 'mcp']) assert.doesNotMatch(later, new RegExp(`\\b${name}\\b`), name);
    assert.equal(help.stdout, `${driverHelp().join('\n')}\n`);
    assert.deepEqual(await run('--help'), help);
    assert.deepEqual(await run('-h'), help);
    assert.deepEqual(await run('snapshot', '--help'), help);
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
