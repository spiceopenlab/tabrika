// An agent's tab that closes though neither the agent nor Tabrika closed it: the agent's next command hears of it before
// it runs, and never reads the empty tab it would get in its place. First what the relay counts and whom it tells, then
// the command itself, run against a relay and an extension of the test's own; agent-browser and launchctl are stand-ins.
// Tabrika's own driver does it on a real Chrome in test/driver/e2e.test.ts.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, it, mock } from 'node:test';
import type { Target } from '../extension/src/protocol.ts';
import { kindOf } from '../src/cli/closed-tab.ts';
import { Relay, type RelayStatus } from '../src/relay/relay.ts';
import { AGENT_TAB, settled, startWorker, type Worker } from './fake-worker.ts';
import {
  AgentClient,
  AUTH,
  answer,
  ask,
  bearer,
  CRM,
  call,
  FakeExtension,
  HOUR,
  INSTALL,
  type Link,
  NO_OS_CHECK,
  opened,
  post,
  startRelay,
  type TestRelay,
  TOKEN,
  taken,
  until,
} from './helpers.ts';

/** The agent of the local commands below, and the one that is paired. */
const LOCAL = 'tabrika-one';
const PAIRED = 'my-agent';
const PAGE = 'https://crm.example.com/';

const CLOSED = 'was closed in the browser, perhaps by the person.';
const STOPPED = `tabrika: your tab ${CLOSED} Nothing ran. \`tabrika open <url>\` opens a page again.\n`;
const NOTE = `tabrika: your tab ${CLOSED}\n`;
const NOTE_APART = `tabrika: your tab ${CLOSED} \`tabrika open <url>\` opens a page again.\n`;
const ONE_OF = `tabrika: one of your tabs ${CLOSED} \`tabrika tab list\` shows the others.\n`;

let relay: TestRelay;
let extension: FakeExtension;
/** The relay that took the first one's place, when a test restarts it. */
let second: Relay | undefined;

/** The browser connects, with these tabs open; `set` first sets how it answers. */
async function joins(tabs: Iterable<Target> = [], set: (extension: FakeExtension) => void = () => {}): Promise<void> {
  const { socketPath } = relay.config;
  extension = await FakeExtension.connect(socketPath, 'Google Chrome', undefined, 'me', undefined, INSTALL);
  for (const tab of tabs) extension.tabs.set(tab.tabId, tab);
  set(extension);
  await until(() => (second ?? relay.relay).browserNames().length === 1, 'the browser');
}

async function goes(): Promise<void> {
  extension.close();
  await until(() => (second ?? relay.relay).browserNames().length === 0, 'the browser going');
}

/** The browser goes, and comes back with these tabs open. */
async function comesBack(tabs: Iterable<Target>, set?: (extension: FakeExtension) => void): Promise<void> {
  await goes();
  await joins(tabs, set);
}

async function restartsRelay(): Promise<void> {
  await relay.relay.close();
  extension.close();
  second = new Relay(relay.config, { quietMs: 0, osCheck: NO_OS_CHECK, localHoldMs: 200 });
  await second.listen();
  await joins(extension.tabs.values());
}

/** A tab of the agent's, as the extension reports it. */
function opens(agent: string, url = PAGE): Target {
  const tab = extension.addTab(url, agent);
  extension.send({ event: 'tabCreated', target: tab });
  return tab;
}

/** A tab closes: the person closed it, or its page closed itself; `ours`, the extension did. */
function closes({ tabId }: Target, ours = false): void {
  extension.tabs.delete(tabId);
  extension.send({ event: 'tabRemoved', tabId, ...(ours ? { ours: true as const } : {}) });
}

/** What the relay tells an agent of its closed tabs, asked with these headers. */
async function told(agent: string, headers: Record<string, string> = AUTH) {
  const { status, body } = await call(relay, `/status?agent=${agent}`, { headers });
  assert.equal(status, 200, JSON.stringify(body));
  return (body as unknown as RelayStatus).agent?.closed;
}

/** The person pairs an agent with the site of PAGE. */
async function pairs(agent = PAIRED): Promise<{ link: Link; token: string }> {
  const link = await ask(relay, { agent, sites: [CRM] });
  await opened(extension, link);
  answer(extension, link, { sites: [CRM], forMs: HOUR });
  return { link, token: String((await taken(relay, link)).token) };
}

beforeEach(async () => {
  second = undefined;
  relay = await startRelay({ localHoldMs: 200 });
  await joins();
});
afterEach(async () => {
  extension.close();
  await second?.close();
  await relay.stop();
});

describe("the agents' tabs the relay counts as closed by nobody here", () => {
  /** The number of the tab the person closes now: 1 when no other was counted since the relay started. */
  async function next(): Promise<number | undefined> {
    closes(opens('control'));
    return (await until(() => told('control'), 'the closed tab of the control')).last;
  }

  it("counts an agent's own, with how many it has left, and no tab of the person's", async () => {
    const [tab, other] = [opens(LOCAL), opens(LOCAL)];
    closes(extension.addTab(PAGE));
    assert.equal(await told(LOCAL), undefined);
    closes(tab);
    assert.deepEqual(await until(() => told(LOCAL), 'the first'), { last: 1, left: 1 });
    closes(other);
    await until(async () => (await told(LOCAL))?.last === 2, 'the second');
    assert.deepEqual(await told(LOCAL), { last: 2, left: 0 });
    assert.equal(await told('another'), undefined, "another agent's");
  });

  it('counts none the agent closes, one by one or with done', async () => {
    const agent = await AgentClient.connect(relay.url(`/devtools/browser/${LOCAL}`));
    const { targetId } = await agent.run('Target.createTarget', { url: PAGE });
    await agent.run('Target.createTarget', { url: PAGE });
    await agent.run('Target.closeTarget', { targetId });
    agent.close();
    assert.equal(extension.tabs.size, 1);
    const done = await post(relay, `/done/${LOCAL}`, undefined, AUTH);
    assert.deepEqual([done.status, done.body.closed, extension.tabs.size], [200, 1, 0]);
    assert.equal(await told(LOCAL), undefined);
    assert.equal(await next(), 1);
  });

  it('counts one the person closed after the page asked whether to leave, and stayed', async () => {
    const agent = await AgentClient.connect(relay.url(`/devtools/browser/${LOCAL}`));
    const { targetId } = await agent.run('Target.createTarget', { url: PAGE });
    await agent.attach(String(targetId));
    const tab = [...extension.tabs.values()][0];
    assert.ok(tab !== undefined);
    // the browser takes the close, and the page asks first: the tab stays
    extension.forward = async (request) => (request.op === 'closeTab' ? { result: null } : undefined);
    await agent.run('Target.closeTarget', { targetId });
    extension.event({ tabId: tab.tabId, method: 'Page.javascriptDialogClosed', params: { result: false } });
    closes(tab);
    assert.equal((await until(() => told(LOCAL), 'the closed tab')).last, 1);
    agent.close();
  });

  it('counts one the browser did not close when the agent asked', async () => {
    const agent = await AgentClient.connect(relay.url(`/devtools/browser/${LOCAL}`));
    const { targetId } = await agent.run('Target.createTarget', { url: PAGE });
    extension.failures.set('closeTab', 'Tabs cannot be edited right now');
    assert.ok((await agent.call('Target.closeTarget', { targetId })).error);
    for (const tab of extension.tabs.values()) closes(tab);
    assert.equal((await until(() => told(LOCAL), 'the closed tab')).last, 1);
    agent.close();
  });

  it('forgets them once the agent ended its session', async () => {
    closes(opens(LOCAL));
    await until(() => told(LOCAL), 'the closed tab');
    await post(relay, `/done/${LOCAL}`, undefined, AUTH);
    assert.equal(await told(LOCAL), undefined);
  });

  it('counts none the extension closes for a reason of its own', async () => {
    closes(opens(LOCAL), true);
    assert.equal(await next(), 1);
  });

  it("counts none that close with the agent's pairing, by the relay or by an extension that does not say so", async () => {
    for (const older of [false, true]) {
      const { link } = await pairs();
      const tabs = [opens(PAIRED), opens(PAIRED)];
      extension.forward = async (request) => {
        if (!older || request.op !== 'closeTabs') return undefined;
        for (const tab of tabs) closes(tab);
        return { result: null };
      };
      extension.send({ event: 'pairEnd', id: link.id });
      await until(() => extension.tabs.size === 0, 'its tabs closing');
      const ended = () => extension.sent('closeTabs').some(({ pairing }) => pairing === link.id);
      await until(ended, 'the end of the pairing');
    }
    assert.equal(await next(), 1);
  });

  it("tells a pairing of its own tabs alone, never another agent's or an earlier pairing's of its name", async () => {
    const first = await pairs();
    assert.equal(await told(PAIRED, bearer(first.token)), undefined);
    closes(opens(LOCAL));
    await until(() => told(LOCAL), "the local agent's");
    assert.equal(await told(PAIRED, bearer(first.token)), undefined);
    const other = await call(relay, `/status?agent=${LOCAL}`, { headers: bearer(first.token) });
    assert.equal(other.status, 403);

    closes(opens(PAIRED));
    assert.deepEqual(await until(() => told(PAIRED, bearer(first.token)), 'its own'), { last: 1, left: 0 });
    closes(opens(LOCAL));
    closes(opens('another'));
    await until(() => told('another'), "another agent's");
    closes(opens(PAIRED));
    await until(async () => (await told(PAIRED, bearer(first.token)))?.last !== 1, 'its second');
    const next = await told(PAIRED, bearer(first.token));
    assert.deepEqual(next, { last: 2, left: 0 }, 'its numbers say nothing of how many tabs of others closed');
    assert.equal(await told(PAIRED), undefined, "nor does a local agent hear of a pairing's");
    extension.send({ event: 'pairEnd', id: first.link.id });
    await until(() => extension.sent('closeTabs').length > 0, 'the end of the pairing');
    const again = await pairs();
    assert.equal(await told(PAIRED, bearer(again.token)), undefined);
  });

  it('makes up none when the relay restarts, and counts one that closes before any agent is back', async () => {
    const tab = opens(LOCAL);
    await restartsRelay();
    assert.equal(await told(LOCAL), undefined);
    await until(() => extension.sent('listTargets').length > 0, 'the list of its tabs');
    await told(LOCAL);
    closes(tab);
    assert.deepEqual(await until(() => told(LOCAL), 'the closed tab'), { last: 1, left: 0 });
  });

  it('counts those a browser came back without, and none when it has them all', async () => {
    const [tab, other] = [opens(LOCAL), opens(LOCAL)];
    await until(async () => (await told(LOCAL)) === undefined, 'the tabs');
    await comesBack([tab, other]);
    assert.equal(await told(LOCAL), undefined);
    await comesBack([other]);
    assert.deepEqual(await until(() => told(LOCAL), 'the closed tab'), { last: 1, left: 1 });
  });

  it('counts those a browser came back without though it left again, or failed, before it listed its tabs', async () => {
    opens(LOCAL);
    await until(async () => (await told(LOCAL)) === undefined, 'the tab');
    await comesBack([], (each) => each.hold('listTargets'));
    await until(() => extension.sent('listTargets').length > 0, 'the list asked');
    await comesBack([], (each) => each.failures.set('listTargets', 'not now'));
    await until(() => extension.sent('listTargets').length > 0, 'the list asked again');
    assert.equal(await told(LOCAL), undefined, 'not known yet');
    extension.failures.delete('listTargets');
    assert.deepEqual(await until(() => told(LOCAL), 'the closed tab'), { last: 1, left: 0 });

    // one that closes before the browser listed its tabs
    const late = opens(LOCAL);
    await until(async () => (await told(LOCAL))?.left === 1, 'the next tab');
    await comesBack([late], (each) => each.failures.set('listTargets', 'not now'));
    closes(late);
    assert.deepEqual(await until(async () => ((await told(LOCAL))?.last === 2 ? 2 : undefined), 'that one'), 2);
    extension.failures.delete('listTargets');
    assert.deepEqual(await told(LOCAL), { last: 2, left: 0 }, 'counted once');

    // one still there then, and that the agent closes itself before the browser listed its tabs, is none
    await post(relay, `/done/${LOCAL}`, undefined, AUTH);
    opens(LOCAL);
    await until(async () => (await told(LOCAL)) === undefined, 'the tab');
    const open = [...extension.tabs.values()];
    await comesBack(open, (each) => each.failures.set('listTargets', 'not now'));
    await until(() => extension.sent('listTargets').length > 0, 'the list asked');
    extension.failures.delete('listTargets');
    const agent = await AgentClient.connect(relay.url(`/devtools/browser/${LOCAL}`));
    await agent.run('Target.closeTarget', { targetId: open[0]?.targetId });
    agent.close();
    assert.equal(extension.tabs.size, 0);
    assert.equal(await told(LOCAL), undefined);
    assert.equal(await next(), 1);
  });

  it('answers without the tabs left when the browser does not list them in time', async () => {
    closes(opens(LOCAL));
    await until(() => told(LOCAL), 'the closed tab');
    const release = extension.hold('listTargets');
    const asked = performance.now();
    assert.deepEqual(await told(LOCAL), { last: 1 });
    assert.ok(performance.now() - asked < 2_000, 'while a command still waits for the answer');
    release();
  });
});

describe('the closed tabs the extension reports', () => {
  beforeEach(() => mock.timers.enable({ apis: ['setTimeout'] }));
  afterEach(() => mock.timers.reset());

  it('says which it closed itself, and not one the person or the relay closed', async () => {
    const worker: Worker = await startWorker(
      {},
      {
        'tabs.remove': async (tabId: number) => {
          worker.tabs.splice(0, worker.tabs.length, ...worker.tabs.filter(({ id }) => id !== tabId));
          worker.event('tabs.onRemoved').fire(tabId, {});
        },
      },
    );
    const said = () => worker.sent.filter(({ event }) => event === 'tabRemoved');
    const agent = 'research-bot';
    const pairing = 'P'.repeat(22);
    await worker.list([{ id: pairing, agent, until: new Date(Date.now() + HOUR).toISOString() }]);
    await worker.request({ op: 'closeTabs', pairing });
    await settled();
    assert.deepEqual(said(), [{ event: 'tabRemoved', tabId: AGENT_TAB.id, ours: true }]);
    // the same number again, as a later tab may have it
    worker.event('tabs.onRemoved').fire(AGENT_TAB.id, {});
    await worker.request({ op: 'closeTab', tabId: 12 });
    await settled();
    assert.deepEqual(said().slice(1), [
      { event: 'tabRemoved', tabId: AGENT_TAB.id },
      { event: 'tabRemoved', tabId: 12 },
    ]);
  });
});

describe('what a command is to the page of its agent', () => {
  it('knows the commands that open one, those that leave it alone, and a batch by its commands', async () => {
    const kinds = {
      opens: [
        ...['open x.example', 'goto x.example', '--json navigate x.example'],
        ...['tab new', 'tab new x.example', 'tab --label mail new x.example'],
      ],
      apart: [
        ...['session', 'session list', 'close', 'skills', 'tab', 'tab list', 'tab --json'],
        ...['read https://x.example/', 'read --timeout 5000 https://x.example/', 'read x.example --llms index'],
      ],
      drives: [
        ...['get url', 'snapshot -i', 'click @e1', 'tab close', 'tab 2', 'batch', 'wait 100', 'download'],
        ...['read', 'read --filter x', 'read --timeout 5000', 'read --llms index', 'read --outline'],
      ],
    };
    for (const [kind, lines] of Object.entries(kinds))
      for (const line of lines) assert.equal(await kindOf(line.split(' ')), kind, line);
  });

  it('goes through a batch until a command opens a page or drives it', async () => {
    const kinds = {
      opens: [
        ['open https://x.example/', 'get url'],
        ['--bail', 'tab new', 'get url'],
        ['session list', 'read https://x.example/', '', 'open https://x.example/', 'get url'],
      ],
      apart: [['session list', 'read "https://x.example/"'], ['tab list']],
      drives: [
        ['get url', 'open https://x.example/'],
        ['read https://x.example/', 'get url'],
        ['session list', 'snapshot'],
        ['tab list', 'get url'],
        ['read --filter "a word"'],
        ['--bail'],
      ],
    };
    for (const [kind, batches] of Object.entries(kinds))
      for (const batch of batches) assert.equal(await kindOf(['batch', ...batch]), kind, batch.join(' | '));
  });
});

const skip = process.platform === 'win32' ? 'a stand-in on PATH is a shell script' : false;
describe('the next command of an agent whose tab was closed', { skip }, () => {
  const CLI = join(import.meta.dirname, '..', 'src', 'cli', 'main.ts');
  let folder: string;
  let commands: string;

  beforeEach(() => {
    const cache = join(import.meta.dirname, '..', 'node_modules', '.cache');
    mkdirSync(cache, { recursive: true });
    folder = realpathSync.native(mkdtempSync(join(cache, 'tabrika-closed-')));
    commands = join(folder, 'commands');
    mkdirSync(join(folder, 'bin'));
    // `cut` there: its command fails once, as when the tab goes under it
    const standIn = `#!/bin/sh
cd '${folder}' || exit 9
echo "$*" >> commands
case "$*" in
  "session list") [ -f running ] && cat running; exit 0;;
  *" close") rm -f running; exit 0;;
esac
echo "$2" > running
case "$*" in *"tab keep live"*) exit 0;; esac
if [ -f cut ]; then
  touch waits
  while [ -f cut ]; do sleep 0.05; done
  echo "✗ Target closed" >&2
  exit 1
fi
echo about:blank
`;
    writeFileSync(join(folder, 'bin', 'agent-browser'), standIn, { mode: 0o755 });
    writeFileSync(join(folder, 'bin', 'launchctl'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
    writeFileSync(join(relay.config.home, 'token'), `${TOKEN}\n`, { mode: 0o600 });
    writeFileSync(join(relay.config.home, 'update-checked'), ''); // just now: no update starts in the background
  });
  afterEach(() => rmSync(folder, { recursive: true, force: true }));

  /** Runs `tabrika` as the agent, or as another set in `more`; `node`: options for Node before it. */
  function runs(args: string[], more: Record<string, string> = {}, node: string[] = []) {
    const env = {
      ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^(TABRIKA_|AGENT_BROWSER_)/.test(name))),
      ...{ TABRIKA_AGENT: 'one', TABRIKA_DRIVER: 'agent-browser' },
      ...{ TABRIKA_HOME: relay.config.home, TABRIKA_PORT: String(relay.config.port) },
      PATH: `${join(folder, 'bin')}:${process.env.PATH}`,
      ...more,
    };
    return new Promise<{ code: unknown; stdout: string; stderr: string }>((resolve) => {
      const options = { cwd: folder, env, timeout: 60_000 };
      execFile(process.execPath, [...node, CLI, ...args], options, (error, stdout, stderr) =>
        resolve({ code: error === null ? 0 : error.code, stdout, stderr }),
      );
    });
  }
  const tabrika = (...args: string[]) => runs(args);
  const ran = { code: 0, stdout: 'about:blank\n', stderr: '' };
  const stopped = { code: 3, stdout: '', stderr: STOPPED };
  /** The file of the closings this agent was told of. */
  const record = () => join(relay.config.home, 'agents', `${LOCAL}.closed`);
  /** Node's timers a hundred times faster: a command that waits half a minute for a browser waits 300 ms. */
  const fast = [
    '--import',
    'data:text/javascript,const set = setTimeout; globalThis.setTimeout = (run, ms, ...more) => set(run, ms / 100, ...more);',
  ];

  it('does not run on an empty tab: it says so once, and the page is opened again', async () => {
    const tab = opens(LOCAL);
    assert.deepEqual(await tabrika('get', 'url'), ran);
    writeFileSync(commands, '');
    closes(tab);
    assert.deepEqual(await tabrika('get', 'url'), stopped);
    assert.equal(readFileSync(commands, 'utf8'), '', 'agent-browser was not even started');
    assert.deepEqual(await tabrika('get', 'url'), ran, 'said once');
    assert.deepEqual(await tabrika('open', PAGE), ran);
    closes(opens(LOCAL));
    assert.deepEqual(await tabrika('download', '@e1', 'here'), stopped, 'and again for the next one');
  });

  it('runs a command that opens a page, with a note, and so a batch that opens one before it uses it', async () => {
    for (const args of [
      ['open', PAGE],
      ['goto', PAGE],
      ['navigate', PAGE],
      ['tab', 'new'],
      ['batch', 'session list', `open ${PAGE}`, 'get url'],
    ]) {
      closes(opens(LOCAL));
      assert.deepEqual(await tabrika(...args), { ...ran, stderr: NOTE }, args.join(' '));
      assert.deepEqual(await tabrika('get', 'url'), ran, 'said once');
    }
    for (const args of [
      ['batch', 'get url', `open ${PAGE}`],
      ['batch', `read ${PAGE}`, 'get url'],
      ['read', '--timeout', '5000'],
    ]) {
      closes(opens(LOCAL));
      assert.deepEqual(await tabrika(...args), stopped, args.join(' '));
    }
  });

  it('runs a command that needs no page, and says it there: the empty tab it may leave hides that from the next', async () => {
    for (const args of [['session', 'list'], ['read', PAGE], ['tab', 'list'], ['close'], ['batch', `read ${PAGE}`]]) {
      closes(opens(LOCAL));
      const said = await tabrika(...args);
      assert.deepEqual([said.code, said.stderr], [0, NOTE_APART], args.join(' '));
      const empty = opens(LOCAL, 'about:blank'); // what the session begins with
      assert.deepEqual(await tabrika('get', 'url'), ran, 'said once');
      extension.tabs.delete(empty.tabId);
      extension.send({ event: 'tabRemoved', tabId: empty.tabId, ours: true });
    }
  });

  it("goes on when the agent has another tab, as when a site's sign-in window closes itself", async () => {
    opens(LOCAL);
    closes(opens(LOCAL, 'https://crm.example.com/sign-in'));
    assert.deepEqual(await tabrika('get', 'url'), { ...ran, stderr: ONE_OF });
    assert.deepEqual(await tabrika('get', 'url'), ran, 'said once');
  });

  it('ends its session as ever with done, after which nothing is said', async () => {
    closes(opens(LOCAL));
    await tabrika('get', 'url');
    closes(opens(LOCAL));
    const done = await tabrika('done');
    assert.deepEqual([done.code, done.stderr], [0, '']);
    assert.equal(existsSync(record()), false);
    assert.deepEqual(await tabrika('get', 'url'), ran);
  });

  it('tells nothing of an earlier session, ended while no browser was there', async () => {
    closes(opens(LOCAL));
    assert.deepEqual(await tabrika('get', 'url'), stopped);
    opens(LOCAL);
    await until(async () => (await told(LOCAL))?.left === 1, 'the next tab');
    await goes();
    const done = await runs(['done'], {}, fast);
    assert.deepEqual([done.code, done.stderr], [0, '']);
    assert.equal(existsSync(record()), false);
    await joins();
    assert.deepEqual(
      await tabrika('get', 'url'),
      ran,
      'neither the tab told before, nor the one gone with the browser',
    );
    closes(opens(LOCAL));
    assert.deepEqual(await tabrika('get', 'url'), stopped, 'but the next one');
  });

  it('is told of the first one after its session was ended for it', async () => {
    closes(opens(LOCAL));
    assert.deepEqual(await tabrika('get', 'url'), stopped);
    await post(relay, `/done/${LOCAL}`, undefined, AUTH); // the file of what it was told stays
    assert.deepEqual(await tabrika('get', 'url'), ran);
    closes(opens(LOCAL));
    assert.deepEqual(await tabrika('get', 'url'), stopped);
  });

  it('is told of it once where the times of files run ahead of the clock', async () => {
    closes(opens(LOCAL));
    assert.deepEqual(await tabrika('get', 'url'), stopped);
    const ahead = new Date(Date.now() + HOUR);
    utimesSync(record(), ahead, ahead);
    assert.deepEqual(await tabrika('get', 'url'), ran);
  });

  it('is told of it by a relay that restarted before, and after', async () => {
    closes(opens(LOCAL));
    assert.deepEqual(await tabrika('get', 'url'), stopped);
    const tab = opens(LOCAL);
    await restartsRelay();
    assert.deepEqual(await tabrika('get', 'url'), ran, 'nothing is made up');
    closes(tab);
    assert.deepEqual(await tabrika('get', 'url'), stopped, 'the first one of that relay');
  });

  it('is told of it by each of two commands begun together', async () => {
    closes(opens(LOCAL));
    assert.deepEqual(await Promise.all([tabrika('get', 'url'), tabrika('get', 'title')]), [stopped, stopped]);
    assert.deepEqual(await tabrika('get', 'url'), ran);
  });

  it('is not run again on an empty tab when the last one closes under it', async () => {
    const tab = opens(LOCAL);
    assert.deepEqual(await tabrika('get', 'url'), ran);
    writeFileSync(join(folder, 'cut'), '');
    const cut = tabrika('get', 'url');
    await until(() => existsSync(join(folder, 'waits')), 'the command at work');
    closes(tab);
    rmSync(join(folder, 'cut'));
    assert.deepEqual(await cut, {
      code: 3,
      stdout: '',
      stderr: STOPPED.replace('Nothing ran.', 'This command was cut off.'),
    });
    assert.deepEqual(await tabrika('get', 'url'), ran, 'said once');
  });

  it('works for a paired agent, through its token file, of its own tabs alone', async () => {
    const file = join(folder, 'pairing.json');
    const paired = { TABRIKA_TOKEN_FILE: file, TABRIKA_HOME: join(folder, 'home') };
    const pairsAgain = async () => {
      const { link, token } = await pairs();
      const text = { v: 1, relay: `http://127.0.0.1:${relay.config.port}`, pairing: link.id, token, agent: PAIRED };
      writeFileSync(file, `${JSON.stringify(text)}\n`, { mode: 0o600 });
      return link.id;
    };
    const id = await pairsAgain();
    const tab = opens(PAIRED);
    closes(opens(LOCAL));
    assert.deepEqual(await runs(['get', 'url'], paired), ran, "not the local agent's");
    closes(tab);
    assert.deepEqual(await runs(['get', 'url'], paired), stopped);
    assert.deepEqual(await runs(['open', PAGE], paired), ran, 'said once');
    // a new pairing of the same name, in the same folder: its first one is not the first one told before
    extension.send({ event: 'pairEnd', id });
    await until(() => extension.sent('closeTabs').length > 0, 'the end of the pairing');
    await pairsAgain();
    assert.deepEqual(await runs(['get', 'url'], paired), ran);
    closes(opens(PAIRED));
    assert.deepEqual(await runs(['get', 'url'], paired), stopped);
  });

  it('goes on as before with a relay older than 0.28.2, which says nothing', async () => {
    const older = createServer(async (req, res) => {
      const { port } = relay.config;
      const { authorization = '' } = req.headers;
      const reply = await fetch(`http://127.0.0.1:${port}${req.url}`, {
        method: req.method ?? 'GET',
        headers: { authorization },
      });
      const body = (await reply.json()) as RelayStatus;
      if (req.url?.startsWith('/status')) delete body.agent?.closed;
      res.writeHead(reply.status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
    });
    await new Promise<void>((resolve) => older.listen(0, '127.0.0.1', resolve));
    try {
      closes(opens(LOCAL));
      const { port } = older.address() as AddressInfo;
      assert.deepEqual(await runs(['get', 'url'], { TABRIKA_PORT: String(port) }), ran);
    } finally {
      older.closeAllConnections();
      await new Promise((resolve) => older.close(resolve));
    }
  });
});
