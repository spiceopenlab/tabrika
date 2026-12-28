// Tabrika's own driver end to end, on the rig's real Chrome behind the real relay: each case of cases.ts replayed and
// compared with what agent-browser 0.45 printed for it (the goldens), and then `tabrika` itself run as an agent runs
// it, with TABRIKA_DRIVER=own: its first page, a relay that restarts, a command the driver does not have, a new
// agent's wait for the person's Allow and their no, a dialog that holds the page, and a pairing held to its sites.
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { alive, infoPath } from '../../src/driver/info.ts';
import { answer, ask, HOUR, opened, type TestRelay, taken } from '../helpers.ts';
import { CASES } from './cases.ts';
import { SURROUNDING_OURS } from './cases-a.ts';
import { FILE_OURS } from './cases-b.ts';
import { type Printed, readGolden, render } from './golden.ts';
import { replay } from './replay.ts';
import { Rig, withChrome } from './rig.ts';

/** Where the driver's text differs from agent-browser's on purpose, by case and command number. */
const OURS: Readonly<Record<string, Readonly<Record<number, Partial<Printed>>>>> = {
  ...SURROUNDING_OURS,
  ...FILE_OURS,
  // agent-browser says its own channel closed; the driver says the connection closed, the words Tabrika's CLI
  // reconnects after (src/cli/resume.ts)
  'relay-restarts': { 3: { stderr: '✗ CDP connection closed\n' } },
  // agent-browser waits on an action whose page code opened a dialog until its own read gives up, and says so; the
  // driver ends the action at once, as agent-browser's click does, and the dialog waits for the agent's answer
  'dialog-sends': Object.fromEntries(
    (
      [
        [1, 'Change the plan?'],
        [5, 'Keep this email?'],
        [9, 'Change the note?'],
        [17, 'Hovering?'],
        [21, 'Focused?'],
        [25, 'Agree?'],
      ] as const
    ).map(([n, question]) => [
      n,
      {
        status: 0,
        stdout: '✓ Done\n',
        stderr: `⚠ A JavaScript confirm dialog is blocking the page: "${question}" — use \`dialog accept\` or \`dialog dismiss\` to resolve it\n`,
      },
    ]),
  ),
  // agent-browser waits on a field whose focus opened a dialog until its own read gives up; the driver ends at once
  // and says that none of the text went in, with the dialog, so the agent answers it and runs the command again
  'focus-asks': Object.fromEntries(
    (
      [
        [1, 'Fill in the name?'],
        [7, 'Type the city?'],
      ] as const
    ).map(([n, question]) => [
      n,
      {
        status: 1,
        stdout: '',
        stderr: [
          '✗ The text was not typed: a dialog opened as the field took focus. Answer it, then run this command again.',
          `⚠ JavaScript confirm dialog is open: "${question}"`,
          '  Default prompt text: ""',
          '  Use `dialog accept [text]` or `dialog dismiss` to resolve it',
          '',
        ].join('\n'),
      },
    ]),
  ),
  // agent-browser waits for the load of a page that asks as it loads, which waits for the answer, until it gives up;
  // the driver ends once the page asks: the tab is there, and the dialog waits for the agent's answer
  'load-asks': ((): Record<number, Partial<Printed>> => {
    const blocking =
      '⚠ A JavaScript confirm dialog is blocking the page: "Stay on this page?" — use `dialog accept` or `dialog dismiss` to resolve it\n';
    const status = {
      status: 0,
      stdout: [
        '⚠ JavaScript confirm dialog is open: "Stay on this page?"',
        '  Default prompt text: ""',
        '  Use `dialog accept [text]` or `dialog dismiss` to resolve it',
        '',
      ].join('\n'),
      stderr: '',
    };
    return {
      0: { status: 0, stdout: '✓ Load asks\n  {origin}/load-asks\n', stderr: blocking },
      4: { status: 0, stdout: '{origin}/load-asks\n', stderr: blocking },
      5: status,
      8: { status: 0, stdout: '{origin}/load-asks\n', stderr: blocking },
      9: status,
      10: { status: 0, stdout: '✓ Done\n', stderr: '' },
      11: { status: 0, stdout: 'stayed\n', stderr: '' },
    };
  })(),
};

/** The system's number for a refused connection differs; the words do not. */
const sameOs = (text: string): string => text.replace(/\(os error \d+\)/g, '(os error N)');

const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));

describe("Tabrika's own driver prints agent-browser's text", withChrome, () => {
  let rig: Rig;
  before(async () => {
    rig = await Rig.start({ relay: { localHoldMs: 300, localAskMs: 60_000 } });
  });
  after(() => rig?.stop());

  for (const each of CASES) {
    it(`for the case ${each.name}`, async () => {
      const golden = readGolden(each.name);
      assert.ok(golden !== undefined, `no golden for ${each.name}: run scripts/driver-golden.ts`);
      const expected = golden.map((printed, n) => ({ ...printed, ...OURS[each.name]?.[n] }));
      const ours = await replay(rig, each);
      assert.equal(sameOs(render(ours)), sameOs(render(expected)));
    });
  }
});

describe('tabrika on its own driver', withChrome, () => {
  let rig: Rig;
  let origin: string;
  /** The pid an agent's host file names, while there is one. */
  const hostPid = (agent: string): number | undefined => {
    try {
      return Number((JSON.parse(readFileSync(infoPath(rig.home, agent), 'utf8')) as { pid?: unknown }).pid);
    } catch {
      return undefined;
    }
  };
  before(async () => {
    rig = await Rig.start({ relay: { localHoldMs: 200, localAskMs: 60_000 } });
    origin = rig.fixtures.url('');
  });
  after(() => rig?.stop());

  it('opens a page and says its title and address (AT8)', async () => {
    const opened = await rig.cli(['open', `${origin}/form`]);
    assert.deepEqual(opened, { code: 0, stdout: `✓ Sign up\n  ${origin}/form\n`, stderr: '' });
    assert.deepEqual(await rig.cli(['get', 'url']), { code: 0, stdout: `${origin}/form\n`, stderr: '' });
  });

  it('keeps the same tab when the relay restarts between commands, and says what it lacks (AT17)', async () => {
    const agent = 'drv-restart';
    assert.equal((await rig.cli(['open', `${origin}/form`], agent)).code, 0);
    const before = rig.bridge.tabs().map(({ targetId }) => targetId);
    await rig.restartRelay();
    assert.deepEqual(await rig.cli(['get', 'title'], agent), { code: 0, stdout: 'Sign up\n', stderr: '' });
    assert.deepEqual(
      rig.bridge.tabs().map(({ targetId }) => targetId),
      before,
    );
    assert.deepEqual(await rig.cli(['chat', 'hello'], agent), {
      code: 1,
      stdout: '',
      stderr: "✗ chat is not in Tabrika's own driver\n",
    });
  });

  it('says that the person closed its tab, before it reads an empty one, and goes on while it has another', async () => {
    const agent = 'drv-closed';
    const closed = 'was closed in the browser, perhaps by the person.';
    const mine = () => rig.bridge.tabs().filter((tab) => tab.agent === `tabrika-${agent}`);
    const closes = (targetId = '') => rig.chrome.cdp.send('Target.closeTarget', { targetId });
    assert.equal((await rig.cli(['open', `${origin}/form`], agent)).code, 0);
    await closes(mine()[0]?.targetId);
    assert.deepEqual(await rig.cli(['get', 'url'], agent), {
      code: 3,
      stdout: '',
      stderr: `tabrika: your tab ${closed} Nothing ran. \`tabrika open <url>\` opens a page again.\n`,
    });
    assert.deepEqual(mine(), [], 'no empty tab took its place');
    assert.equal((await rig.cli(['open', `${origin}/form`], agent)).stderr, '');

    // a second tab that closes itself, as a sign-in window does
    assert.equal((await rig.cli(['tab', 'new', `${origin}/confirm`], agent)).code, 0);
    await closes(mine().find(({ url }) => url.endsWith('/confirm'))?.targetId);
    assert.deepEqual(await rig.cli(['get', 'url'], agent), {
      code: 0,
      stdout: `${origin}/form\n`,
      stderr: `tabrika: one of your tabs ${closed} \`tabrika tab list\` shows the others.\n`,
    });

    // a command that needs no page says it, as it leaves an empty tab for the next: `read` takes the page apart in one,
    // and a session that was stopped begins with one
    const told = `tabrika: your tab ${closed} \`tabrika open <url>\` opens a page again.\n`;
    await closes(mine()[0]?.targetId);
    const read = await rig.cli(['read', `${origin}/form`], agent);
    assert.deepEqual([read.code, read.stderr], [0, told]);
    assert.deepEqual(await rig.cli(['get', 'url'], agent), { code: 0, stdout: 'about:blank\n', stderr: '' });
    assert.equal((await rig.cli(['close'], agent)).stderr, '');
    await closes(mine()[0]?.targetId);
    const session = await rig.cli(['session'], agent);
    assert.deepEqual([session.code, session.stderr], [0, told]);
    assert.deepEqual(await rig.cli(['get', 'url'], agent), { code: 0, stdout: 'about:blank\n', stderr: '' });
    assert.equal((await rig.cli(['done'], agent)).code, 0);
  });

  it("lists the driver's commands at tabrika help, where agent-browser's own help cannot run", async () => {
    const help = await rig.cli(['help']);
    assert.equal(help.code, 0, help.stderr);
    assert.match(help.stdout, /^tabrika: drive your own browser/);
    const own = help.stdout.slice(help.stdout.indexOf("Tabrika's own driver:"));
    assert.match(own, /\n\nAre you an AI agent\? Run tabrika(?:\.cmd)? --skill\n$/);
    assert.match(own, /^Tabrika's own driver: agent-browser 0\.45's commands/);
    assert.match(own, /^ {2}snapshot \[-i\] \[-c\] \[-d <n>\] \[-s <css>\]/m);
    assert.match(own, /\bpdf <path>/);
    // a command's own --help gives its place in that list, with no driver started for it
    const snapshot = await rig.cli(['snapshot', '--help'], 'drv-help');
    assert.deepEqual({ code: snapshot.code, stderr: snapshot.stderr }, { code: 0, stderr: '' });
    assert.match(snapshot.stdout, /^ {2}snapshot \[-i\]/);
    assert.ok(own.includes(`\n${snapshot.stdout}`), snapshot.stdout);
    assert.equal(hostPid('tabrika-drv-help'), undefined);
  });

  it('fills in a text that is -h or --help, as any other', async () => {
    const agent = 'drv-dash';
    assert.equal((await rig.cli(['open', `${origin}/form`], agent)).code, 0);
    for (const text of ['-h', '--help']) {
      const filled = await rig.cli(['fill', '[name=email]', text], agent);
      assert.deepEqual(filled, { code: 0, stdout: '✓ Done\n', stderr: '' });
      const value = await rig.cli(['get', 'value', '[name=email]'], agent);
      assert.deepEqual(value, { code: 0, stdout: `${text}\n`, stderr: '' });
    }
  });

  it('leaves a page held by a dialog alone until the dialog is answered (AT13)', async () => {
    const agent = 'drv-dialog';
    assert.equal((await rig.cli(['open', `${origin}/confirm`], agent)).code, 0);
    await rig.cli(['eval', "setTimeout(() => document.querySelector('#ask').click(), 50); 1"], agent);
    await sleep(300);
    const held = await rig.cli(['get', 'title'], agent);
    assert.equal(held.code, 1);
    assert.match(held.stderr, /JavaScript confirm dialog is open: "Delete it\?"/);
    assert.match(held.stderr, /Use `dialog accept \[text\]` or `dialog dismiss` to resolve it/);
    assert.deepEqual(await rig.cli(['dialog', 'accept'], agent), { code: 0, stdout: '✓ Done\n', stderr: '' });
    assert.deepEqual(await rig.cli(['get', 'title'], agent), { code: 0, stdout: 'yes\n', stderr: '' });
  });

  it('waits for the person to allow a new name, then runs the command; a no is said as such (AT20)', async () => {
    rig.extension.localAnswer = undefined;
    try {
      // the relay holds the connection, then answers 503 while the browser asks; the CLI tries again, then says so
      const waits = await rig.cli(['get', 'url'], 'drv-new');
      assert.equal(waits.code, 1, waits.stderr);
      assert.match(waits.stderr, /^tabrika: allow tabrika-drv-new in the browser: it asks the person/);
      // its host stays: another command of the agent may be waiting on it for the same click
      const host = hostPid('tabrika-drv-new');
      assert.ok(host !== undefined && alive(host), 'the host stays for the next command');
      rig.extension.answerLocal(true);
      assert.deepEqual(await rig.cli(['get', 'url'], 'drv-new'), { code: 0, stdout: 'about:blank\n', stderr: '' });
      assert.equal(hostPid('tabrika-drv-new'), host, 'the same host ran it');

      rig.extension.localAnswer = false;
      const refused = await rig.cli(['get', 'url'], 'drv-no');
      assert.notEqual(refused.code, 0);
      assert.match(refused.stderr, /^tabrika: the person did not allow tabrika-drv-no in the browser/);
    } finally {
      rig.extension.localAnswer = true;
      rig.extension.answerLocal(true);
    }
  });

  it('holds a paired agent to its sites, through its token file (AT22)', async () => {
    const folder = mkdtempSync(join(tmpdir(), 'tabrika-paired-'));
    try {
      const relay: TestRelay = {
        relay: rig.relay,
        config: rig.config,
        url: (path) => `ws://127.0.0.1:${rig.config.port}${path}`,
        stop: async () => {},
      };
      const site = { host: '127.0.0.1', write: false };
      const link = await ask(relay, { agent: 'pair-1', sites: [site] });
      await opened(rig.extension, link);
      answer(rig.extension, link, { sites: [site], forMs: HOUR });
      const token = String((await taken(relay, link)).token);
      const tokenFile = join(folder, 'pairing.json');
      const file = { v: 1, relay: `http://127.0.0.1:${rig.config.port}`, pairing: link.id, token, agent: 'pair-1' };
      writeFileSync(tokenFile, `${JSON.stringify(file)}\n`, { mode: 0o600 });
      const paired = { TABRIKA_TOKEN_FILE: tokenFile };

      const works = await rig.cli(['open', `${origin}/form`], 'pair-1', paired, folder);
      assert.deepEqual(works, { code: 0, stdout: `✓ Sign up\n  ${origin}/form\n`, stderr: '' });
      // its clicks go through the relay's checks of a pairing: a world of the driver's own in the page, the element
      // resolved there. A form it sends on a Read site is held by the extension's rules, which this rig's stand-in
      // extension does not apply; test/grant-rules.test.ts ("lets a Read site get only GET, HEAD and OPTIONS from and to
      // the tabs, and no socket") holds those rules, and so a Read site gets no POST
      assert.equal((await rig.cli(['snapshot', '-i'], 'pair-1', paired, folder)).code, 0);
      assert.deepEqual(await rig.cli(['click', '@e3'], 'pair-1', paired, folder), {
        code: 0,
        stdout: '✓ Done\n',
        stderr: '',
      });
      const elsewhere = await rig.cli(['open', 'https://example.com/'], 'pair-1', paired, folder);
      assert.equal(elsewhere.code, 1);
      assert.match(elsewhere.stderr, /^✗ tabrika: pair-1 may not open example\.com/);
      assert.equal((await rig.cli(['done'], 'pair-1', paired, folder)).code, 0);
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  });
  it("runs an agent's first commands side by side, and again after the relay restarts, none ending another's host", async () => {
    const agent = 'drv-many';
    const evals = (from: number) => Promise.all([0, 1, 2, 3].map((n) => rig.cli(['eval', `${from + n} + 1`], agent)));
    const answers = (from: number) => [1, 2, 3, 4].map((n) => ({ code: 0, stdout: `${from + n}\n`, stderr: '' }));
    assert.deepEqual(await evals(10), answers(10));
    // a command still at work on the host, while another finds the connection noted as an older one, as a command
    // that read the note before the first one wrote it does
    const slow = rig.cli(['eval', 'new Promise((done) => setTimeout(() => done(41 + 1), 3000))'], agent);
    await sleep(1500);
    writeFileSync(join(rig.home, 'agents', 'tabrika-drv-many.connected'), 'an older connection');
    assert.deepEqual(await rig.cli(['eval', '1 + 1'], agent), { code: 0, stdout: '2\n', stderr: '' });
    assert.deepEqual(await slow, { code: 0, stdout: '42\n', stderr: '' });
    await rig.restartRelay();
    assert.deepEqual(await evals(20), answers(20));
    assert.deepEqual(await evals(30), answers(30));
    assert.equal((await rig.cli(['done'], agent)).code, 0);
  });
});
