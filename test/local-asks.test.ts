// Who is asked again (0.28.0): the relay's rule (src/relay/local-asks.ts) and the extension's (extension/src/
// local-agents.ts) together, the extension's own worker on the relay's own socket. One Allow serves every agent of a tool
// in a folder, and nothing else: each way round it opens the person's browser without a click, so each is a case here.
// So is each way round the one Allow for every agent of this computer (0.30.0): on by the person's own click, or with a
// new install (0.31.0), and by nothing else.
import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import { connect, type Socket } from 'node:net';
import { afterEach, beforeEach, describe, it } from 'node:test';
import type { HomeState } from '../extension/src/home.ts';
import { LOCAL_HUB } from '../extension/src/hubs.ts';
import type { PagePrompt } from '../extension/src/pairing.ts';
import type { Asker } from '../extension/src/protocol.ts';
import { encodeFrame, FrameReader } from '../src/relay/frames.ts';
import { Relay } from '../src/relay/relay.ts';
import { AGENT_TAB, events, ID, PAIR, settled, startWorker, type Worker } from './fake-worker.ts';
import {
  AgentClient,
  AUTH,
  bearer,
  call,
  FakeExtension,
  NO_OS_CHECK,
  post,
  scoped,
  startRelay,
  type TestRelay,
  until,
  withRelay,
} from './helpers.ts';

const CLAUDE: Asker = { tool: 'Claude Code', folder: '/w/app' };
const OTHER: Asker = { tool: 'Claude Code', folder: '/w/other' };
const CODEX: Asker = { tool: 'Codex', folder: '/w/app' };
const MINUTE = 60_000;
/** A click on the switch of This computer, the hub of this computer's own agents. */
const turn = (on: boolean) => ({ kind: 'homeHub', hub: LOCAL_HUB, on }) as const;
/** A click on the switch of the person's own tabs, on its card. */
const ownTabs = (on: boolean) => ({ kind: 'homeOwnTabs', on }) as const;

/** A browser profile with Tabrika, joined to a relay. */
class Profile {
  readonly worker: Worker;
  private readonly socket: Socket;
  /** The tabs a debugger is on, as the browser says. */
  targets: object[] = [];
  /** How many asks about local agents came. */
  asks = 0;
  /** The answers kept back until there are `count`, to reach the relay in one read. */
  private held: { count: number; frames: Buffer[] } | undefined;

  private constructor(worker: Worker, socket: Socket) {
    this.worker = worker;
    this.socket = socket;
    const reader = new FrameReader();
    socket.on('data', (chunk: Buffer) => {
      // the relay's side of the worker's link moves a test's clock too, which these tests have none of
      for (const request of reader.push(chunk) as Record<string, unknown>[]) {
        if (request.op === 'localAsk') this.asks += 1;
        worker.relay(request).catch(() => {});
      }
    });
    const { sent } = worker;
    const tell = (message: Record<string, unknown>) => {
      const { held } = this;
      if (held === undefined || !('result' in message)) return socket.write(encodeFrame(message));
      held.frames.push(encodeFrame(message));
      if (held.frames.length < held.count) return true;
      this.held = undefined;
      return socket.write(Buffer.concat(held.frames));
    };
    sent.forEach(tell);
    sent.push = (...messages) => {
      messages.forEach(tell);
      return Array.prototype.push.apply(sent, messages);
    };
  }

  /** Its next answers go out together, once there are so many. */
  holdsAnswers(count: number): void {
    this.held = { count, frames: [] };
  }

  static async open(relay: TestRelay, kept: Record<string, unknown> = {}, version = '0.28.0'): Promise<Profile> {
    const owners = { [AGENT_TAB.id]: { agent: 'tabrika-a', groupId: AGENT_TAB.groupId } };
    const target = { id: 'T7', type: 'page', tabId: AGENT_TAB.id, url: AGENT_TAB.url, title: '', attached: true };
    const targets: object[] = [target];
    const worker = await startWorker(
      { local: { owners, ...kept } },
      { 'runtime.getManifest': () => ({ version }), 'debugger.getTargets': async () => [...targets] },
    );
    const profile = await Profile.join(relay, worker);
    profile.targets = targets;
    return profile;
  }

  private static async join(relay: TestRelay, worker: Worker): Promise<Profile> {
    const socket = connect(relay.config.socketPath);
    await new Promise((done) => socket.once('connect', done));
    const profile = new Profile(worker, socket);
    await until(() => relay.relay.browserNames().length > 0, 'the browser on the relay');
    return profile;
  }

  /** The tabs that show an ask of Tabrika's, the last one opened at the end. */
  get pages(): number[] {
    return this.worker.tabs.filter(({ url }) => url === PAIR).map(({ id }) => id);
  }

  private from = (tab: number) => ({ id: ID, url: PAIR, frameId: 0, tab: { id: tab } });

  /** What an ask's page shows. */
  shows(tab = this.pages.at(-1) ?? 0): Promise<PagePrompt> {
    return this.worker.ask({ kind: 'pairPrompt' }, this.from(tab)) as Promise<PagePrompt>;
  }

  clicks(allow: boolean, tab = this.pages.at(-1) ?? 0): Promise<unknown> {
    return this.worker.ask({ kind: 'pairAnswer', allow }, this.from(tab));
  }

  /** A click on "Allow every agent on this computer", on an ask's page. */
  clicksEvery(tab = this.pages.at(-1) ?? 0): Promise<unknown> {
    return this.worker.ask({ kind: 'pairEvery' }, this.from(tab));
  }

  /** Whether this profile allows every agent of this computer, as it is kept. */
  get every(): unknown {
    return this.worker.stored.local.localEvery;
  }

  /** What this profile keeps of the agents on this computer. */
  get kept() {
    const { localAgents = {}, localAskers = [], localStopped = [] } = this.worker.stored.local;
    return { names: localAgents, askers: localAskers as Asker[], stopped: localStopped };
  }

  /** A click in the icon's menu on the item with this title. */
  async menu(title: RegExp): Promise<void> {
    const items = this.worker.calls.filter(({ name }) => name === 'contextMenus.create').map(({ args }) => args[0]);
    const item = (items as { id: string; title: string }[]).findLast((each) => title.test(each.title));
    assert.ok(item, `an item ${title}`);
    this.worker.event('contextMenus.onClicked').fire({ menuItemId: item.id });
    await settled();
  }

  /** Its asks end with their tabs, so that none waits for its 2 minutes past the test. */
  async close(): Promise<void> {
    for (const tab of this.pages) this.worker.event('tabs.onRemoved').fire(tab, {});
    await settled();
    this.socket.removeAllListeners('data');
    this.socket.destroy();
  }
}

/** One try to connect: its client, or the number it was refused with. */
function knock(relay: TestRelay, path: string): Promise<AgentClient | number> {
  return AgentClient.connect(relay.url(`/devtools/browser/${path}`)).catch(
    (error: Error) => Number(/response: (\d+)/.exec(error.message)?.[1]) || Promise.reject(error),
  );
}

const tell = (relay: TestRelay, agent: string, asker: Asker | null, headers: Record<string, string> = AUTH) =>
  post(relay, `/asker/${agent}`, { asker }, headers);

describe('once per tool and folder, the relay and the extension together', () => {
  let now = Date.parse('2027-01-04T09:00:00Z');
  let relay: TestRelay;
  let profile: Profile;
  const clients: AgentClient[] = [];

  const start = async (kept: Record<string, unknown> = {}, version?: string): Promise<void> => {
    relay = await startRelay({ clock: () => now, localHoldMs: 400 });
    profile = await Profile.open(relay, kept, version);
  };
  beforeEach(() => {
    now = Date.parse('2027-01-04T09:00:00Z');
  });
  afterEach(async () => {
    for (const client of clients.splice(0)) client.close();
    await profile.close();
    await relay.stop();
  });

  /** An agent says what it works for and connects, as the command does: served, or the number it is refused with. */
  const works = async (agent: string, asker: Asker | null, query = ''): Promise<AgentClient | number> => {
    assert.equal((await tell(relay, agent, asker)).status, 200);
    const got = await knock(relay, `${agent}${query}`);
    if (typeof got !== 'number') clients.push(got);
    return got;
  };
  const served = async (agent: string, asker: Asker | null, query = ''): Promise<AgentClient> => {
    const got = await works(agent, asker, query);
    assert.ok(typeof got !== 'number', `${agent} is served, not ${String(got)}`);
    return got;
  };
  /** The first agent of an asker is asked about, and the person clicks Allow. */
  const allows = async (agent: string, asker: Asker | null, query = ''): Promise<void> => {
    const before = profile.pages.length;
    assert.equal(await works(agent, asker, query), 503);
    assert.equal(profile.pages.length, before + 1, 'its page opened');
    assert.equal(await profile.clicks(true), true);
    await settled();
  };
  const ended = (client: AgentClient): Promise<string> =>
    new Promise((resolve) => client.ws.once('close', (_code, why) => resolve(String(why))));

  it('serves every agent of a tool in a folder once the person allowed one', async () => {
    await start();
    await allows('tabrika-a', CLAUDE);
    assert.deepEqual(profile.kept, { names: {}, askers: [CLAUDE], stopped: [] }, 'the asker is kept, not the name');
    await served('tabrika-a', CLAUDE);
    const second = await served('tabrika-b', CLAUDE);
    assert.ok(await second.run('Target.getTargets'));
    assert.equal(profile.pages.length, 1, 'no page for the second');
  });

  it('asks for another tool, another folder, or none, and answers 503 meanwhile', async () => {
    await start();
    await allows('tabrika-a', CLAUDE);
    for (const [agent, asker] of [
      ['tabrika-c', CODEX],
      ['tabrika-d', OTHER],
      ['tabrika-e', null],
      ['tabrika-f', { tool: 'Claude Code', folder: '/w/app/src' }],
      ['tabrika-g', { tool: 'Claude Code', folder: '/w/APP' }],
    ] as const) {
      const before = profile.pages.length;
      assert.equal(await works(agent, asker), 503, agent);
      assert.equal(profile.pages.length, before + 1, `a page for ${agent}`);
      const { asker: about, agent: name } = await profile.shows();
      assert.deepEqual([about, name], [asker ?? undefined, agent]);
      await profile.clicks(false);
      await settled();
    }
    assert.deepEqual(profile.kept.askers, [CLAUDE]);
  });

  it("never opens the person's own tabs by a folder: every tab is asked, and kept, by name", async () => {
    await start();
    await allows('tabrika-a', CLAUDE);
    assert.equal(await works('tabrika-b', CLAUDE, '?tabs=all'), 503);
    const { state, agent, asker } = await profile.shows();
    assert.deepEqual([state, agent, asker], ['local-all', 'tabrika-b', undefined]);
    await profile.clicks(true);
    await settled();
    assert.deepEqual(profile.kept.names, { 'tabrika-b': { all: true } });
    await served('tabrika-b', CLAUDE, '?tabs=all');
    const before = profile.pages.length;
    assert.equal(await works('tabrika-c', CLAUDE, '?tabs=all'), 503, 'another agent of the folder is asked');
    assert.equal(profile.pages.length, before + 1);
  });

  it('holds back every agent of what the person refused for 10 minutes, with no page', async () => {
    await start();
    assert.equal(await works('tabrika-a', CLAUDE), 503);
    await profile.clicks(false);
    await settled();
    now += 9 * MINUTE;
    assert.equal(await works('tabrika-b', CLAUDE), 403);
    assert.equal(await works('tabrika-b', CLAUDE, '?tabs=all'), 403, 'every tab too');
    assert.equal(profile.pages.length, 1, 'no page at 9 minutes');
    const { agent } = (await call(relay, '/status?agent=tabrika-b', { headers: AUTH })).body as {
      agent: { word: unknown };
    };
    assert.deepEqual(agent.word, { own: 'refused', all: 'refused', asker: 'Claude Code in app' });
    assert.equal(await works('tabrika-c', OTHER), 503, 'another folder is not held back');
    await profile.clicks(false);
    now += MINUTE;
    assert.equal(await works('tabrika-b', CLAUDE), 503);
    assert.equal(profile.pages.length, 3, 'the page opens at 10 minutes');
  });

  it('opens one page for two agents at once, and gives both its answer', async () => {
    await start();
    assert.deepEqual(await Promise.all([works('tabrika-a', CLAUDE), works('tabrika-b', CLAUDE)]), [503, 503]);
    assert.equal(profile.pages.length, 1);
    const both = [works('tabrika-a', CLAUDE), works('tabrika-b', CLAUDE)];
    await profile.clicks(true);
    for (const got of await Promise.all(both)) assert.equal(typeof got, 'object', 'served by the one click');
    assert.deepEqual(await Promise.all([works('codex-a', CODEX), works('codex-b', CODEX)]), [503, 503]);
    assert.equal(profile.pages.length, 2);
    await profile.clicks(false);
    await settled();
    assert.deepEqual(await Promise.all([works('codex-a', CODEX), works('codex-b', CODEX)]), [403, 403]);
    assert.equal(profile.pages.length, 2);
  });

  it("never serves one agent by another's own name while both wait", async () => {
    await start({ localAgents: { 'tabrika-a': { all: false } } });
    profile.holdsAnswers(2);
    const one = works('tabrika-a', CLAUDE);
    await until(() => profile.asks === 1 || undefined, 'the first ask');
    const two = works('tabrika-b', CLAUDE);
    assert.equal(typeof (await one), 'object', 'its own name is kept');
    assert.equal(await two, 503, 'nobody allowed it, nor the folder');
    assert.deepEqual(profile.kept.askers, []);
  });

  it('checks a name again once it works in another folder, for another tool or for none; its tabs stay', async () => {
    await start();
    await allows('tabrika-a', CLAUDE);
    for (const next of [OTHER, CODEX, null]) {
      const client = await served('tabrika-a', CLAUDE);
      const closed = ended(client);
      const told = await tell(relay, 'tabrika-a', next);
      assert.deepEqual([told.status, told.body], [200, { ended: 1 }]);
      assert.match(await closed, /works for another tool or folder now; its next connection is checked again/);
      const before = profile.pages.length;
      assert.equal(await works('tabrika-a', next), 503);
      assert.equal(profile.pages.length, before + 1, 'asked');
      await profile.clicks(false);
      await settled();
      assert.ok(
        profile.worker.tabs.some(({ id }) => id === AGENT_TAB.id),
        'its tab stays open',
      );
    }
    const back = await served('tabrika-a', CLAUDE);
    const { targetInfos } = (await back.run('Target.getTargets')) as { targetInfos: { url: string }[] };
    assert.deepEqual(
      targetInfos.map(({ url }) => url),
      [AGENT_TAB.url],
      'and is its own again',
    );
  });

  it('goes on with no word when a name tells the same again', async () => {
    await start();
    await allows('tabrika-a', CLAUDE);
    const client = await served('tabrika-a', CLAUDE);
    assert.deepEqual((await tell(relay, 'tabrika-a', { ...CLAUDE })).body, { ended: 0 });
    assert.ok(await client.run('Target.getTargets'), 'its connection stays');
    assert.equal(profile.pages.length, 1);
  });

  it('an ask answered after its agent moved on serves nothing it was not about', async () => {
    await start();
    assert.equal(await works('tabrika-a', CLAUDE), 503);
    const waits = knock(relay, 'tabrika-a');
    await settled();
    await tell(relay, 'tabrika-a', OTHER);
    await profile.clicks(true);
    assert.equal(await waits, 503, 'the folder it left was allowed, not the one it is in');
    assert.equal(await works('tabrika-a', OTHER), 503);
    assert.equal(profile.pages.length, 2, 'which is asked');
  });

  it('knows what each agent told, and whom the person stopped, after the relay restarts', async () => {
    await start();
    await allows('tabrika-a', CLAUDE);
    await served('tabrika-b', CLAUDE);
    await tell(relay, 'tabrika-s', CLAUDE);
    const kept = { ...profile.worker.stored.local, localStopped: ['tabrika-s'] };
    await profile.close();
    await relay.relay.close();
    const again = new Relay(relay.config, { quietMs: 0, osCheck: NO_OS_CHECK, clock: () => now, localHoldMs: 400 });
    await again.listen();
    const { home } = relay.config;
    const stop = () => again.close().then(() => rmSync(home, { recursive: true, force: true }));
    relay = { ...relay, relay: again, stop };
    profile = await Profile.open(relay, kept);
    const back = await knock(relay, 'tabrika-b');
    assert.ok(typeof back !== 'number', 'served, telling nothing again');
    clients.push(back);
    assert.equal(profile.pages.length, 0);
    assert.equal(await knock(relay, 'tabrika-s'), 503, 'a stopped one is asked');
    assert.deepEqual((await profile.shows()).asker, undefined, 'by its name');
    await profile.clicks(false);
    await settled();
    assert.ok(typeof (await works('tabrika-b', CLAUDE)) !== 'number', 'and its Refuse stops no other');
  });

  it('serves a name allowed before 0.28.0 with no page, wherever it works', async () => {
    await start({ localAgents: { 'tabrika-old': { all: false } } });
    for (const asker of [CLAUDE, OTHER, CODEX, null]) await served('tabrika-old', asker);
    assert.equal(profile.pages.length, 0);
    assert.equal(await works('tabrika-new', CLAUDE), 503, 'its folder is not allowed by it');
    await served('tabrika-old', CLAUDE);
    await profile.clicks(false);
    await settled();
    await served('tabrika-old', CLAUDE); // nor is it held back by a Refuse of its folder
    assert.equal(await works('tabrika-new', CLAUDE), 403);
  });

  it('keeps 200 askers, and past them drops the one unused longest', async () => {
    const at = (n: number): Asker => ({ tool: 'Claude Code', folder: `/w/${n}` });
    await start({ localAskers: Array.from({ length: 200 }, (_, n) => at(n)) });
    await served('tabrika-a', at(0)); // used now: the next one is the oldest
    await settled();
    await allows('tabrika-b', CLAUDE);
    assert.equal(profile.kept.askers.length, 200);
    assert.deepEqual([profile.kept.askers[0], ...profile.kept.askers.slice(-2)], [at(2), at(0), CLAUDE]);
    assert.equal(await works('tabrika-c', at(1)), 503, 'the one that went asks again');
    await served('tabrika-d', at(0));
  });

  it('ends every agent of what the person forgets, and the next one asks', async () => {
    await start();
    await allows('tabrika-a', CLAUDE);
    const both = [await served('tabrika-a', CLAUDE), await served('tabrika-b', CLAUDE)];
    await allows('codex-a', CODEX);
    const other = await served('codex-a', CODEX);
    const closed = Promise.all(both.map(ended));
    await profile.menu(/^Forget Claude Code in app: it asks again before it uses this browser$/);
    for (const why of await closed) assert.match(why, /the person forgot Claude Code in app/);
    assert.ok(await other.run('Target.getTargets'), 'another tool goes on');
    const before = profile.pages.length;
    assert.equal(await works('tabrika-b', CLAUDE), 503);
    assert.equal(profile.pages.length, before + 1);
  });

  it('asks a stopped agent by its name, whatever is kept, and no other of its folder', async () => {
    await start({ localAgents: { 'by-name': { all: true } } });
    await allows('tabrika-a', CLAUDE);
    const [stopped, other] = [await served('tabrika-a', CLAUDE), await served('tabrika-b', CLAUDE)];
    const byName = await served('by-name', null);
    const stop = async (agent: string, client: AgentClient): Promise<void> => {
      const closed = ended(client);
      await stopIn(profile, agent);
      assert.match(await closed, new RegExp(`the person stopped ${agent}`));
    };
    await stop('tabrika-a', stopped);
    assert.ok(await other.run('Target.getTargets'), 'the other goes on');
    assert.equal(await works('tabrika-a', CLAUDE), 503);
    const shown = await profile.shows();
    assert.deepEqual([shown.state, shown.agent, shown.asker], ['local', 'tabrika-a', undefined]);
    await profile.clicks(false);
    await settled();
    assert.equal(await works('tabrika-a', CLAUDE), 403, 'refused by its name');
    await served('tabrika-c', CLAUDE); // and the folder still serves the others
    assert.ok(await other.run('Target.getTargets'));
    now += 10 * MINUTE;
    await allows('tabrika-a', CLAUDE);
    assert.deepEqual(profile.kept, { names: { 'by-name': { all: true } }, askers: [CLAUDE], stopped: [] });
    assert.deepEqual((await profile.shows()).asker, CLAUDE, 'back in its folder, as its page says');
    await served('tabrika-a', CLAUDE);

    await stop('by-name', byName);
    assert.equal(await works('by-name', null), 503, 'one kept by its name is asked too');
    await profile.clicks(true);
    await settled();
    assert.deepEqual(profile.kept.names, { 'by-name': { all: false } }, 'every tab is not allowed again by it');
    assert.equal(await works('by-name', null, '?tabs=all'), 503);
  });

  it('lets a stopped agent end its session and read its downloads, and one never allowed do neither', async () => {
    await start({ localStopped: ['tabrika-a', 'stranger'], localAskers: [CLAUDE] });
    await tell(relay, 'tabrika-a', CLAUDE);
    await tell(relay, 'stranger', OTHER);
    assert.equal((await call(relay, '/downloads/tabrika-a', { headers: AUTH })).status, 200);
    assert.equal((await call(relay, '/downloads/stranger', { headers: AUTH })).status, 403);
    assert.equal((await post(relay, '/done/stranger', undefined, AUTH)).status, 403);
    assert.equal((await post(relay, '/done/tabrika-a', undefined, AUTH)).status, 200);
    assert.equal(profile.pages.length, 0, 'nobody is asked');
    assert.equal(await works('tabrika-a', CLAUDE), 503, 'and it is stopped still');
  });

  it('serves no stopped agent to a relay older than 0.28.0, which asks without `ending`', async () => {
    await start({ localStopped: ['tabrika-a'], localAgents: { 'tabrika-a': { all: false } } });
    const { worker } = profile;
    const older = (agent: string) => worker.request({ op: 'localAsk', agent, all: false, ask: false });
    assert.equal(await older('tabrika-a'), false);
    assert.equal(profile.pages.length, 0);
  });

  it('asks everyone again when whom the person stopped cannot be read', async () => {
    await start({ localStopped: 'tabrika-a', localAgents: { 'tabrika-a': { all: false } }, localAskers: [CLAUDE] });
    assert.equal(await works('tabrika-a', CLAUDE), 503);
    assert.equal(profile.pages.length, 1);
  });

  describe('every agent on this computer (0.30.0)', () => {
    const HOME_FOLDER: Asker = { tool: 'Codex', folder: '/Users/someone' };
    const BACK = /^Switch off This computer: each agent asks first$/;
    const home = (on: boolean): Promise<unknown> => profile.worker.ask(turn(on));

    it('serves any tool, folder and name, or none, from the click on, with no page', async () => {
      await start({}, '0.30.0');
      assert.equal(await works('tabrika-a', CLAUDE), 503);
      assert.equal((await profile.shows()).every, 'offered');
      const waits = knock(relay, 'tabrika-a');
      await settled();
      assert.equal(await profile.clicksEvery(), true);
      const first = await waits;
      assert.ok(typeof first !== 'number', 'the click answers the ask it was on');
      clients.push(first);
      const { state, every } = await profile.shows();
      assert.deepEqual([state, every, profile.every], ['allowed', 'given-tabs', true]);
      assert.deepEqual(profile.kept, { names: {}, askers: [], stopped: [] }, 'neither the folder nor the name is kept');
      for (const [agent, asker] of [
        ['tabrika-a', OTHER],
        ['tabrika-b', CLAUDE],
        ['codex-a', HOME_FOLDER],
        ['some-script', null],
      ] as const)
        await served(agent, asker);
      await served('tabrika-c', OTHER, '?tabs=all'); // the page said that it gives those too (0.32.0)
      assert.equal(profile.pages.length, 1, 'no page for any of them');
    });

    it("on since before 0.32.0, still asks about the person's own tabs, by name, until they give them there", async () => {
      await start({ localEvery: true }, '0.32.0');
      await served('tabrika-a', CLAUDE);
      assert.equal(await works('tabrika-a', CLAUDE, '?tabs=all'), 503);
      const { state, agent, every } = await profile.shows();
      assert.deepEqual([state, agent, every], ['local-all', 'tabrika-a', 'offered']);
      await profile.clicks(false);
      await settled();
      assert.equal(await works('tabrika-a', CLAUDE, '?tabs=all'), 403);
      await served('tabrika-a', CLAUDE); // its own tabs still are
      assert.equal(await works('tabrika-b', CLAUDE, '?tabs=all'), 503);
      assert.equal(await profile.clicksEvery(), true);
      await settled();
      assert.deepEqual([(await profile.shows()).state, (await profile.shows()).every], ['allowed', 'given-tabs']);
      await served('tabrika-b', CLAUDE, '?tabs=all');
      await served('tabrika-a', CLAUDE, '?tabs=all'); // its Refuse is over, as every other one
    });

    it("gives the person's own tabs with it, takes back those alone, and ends who has them by nothing else", async () => {
      const kept = { localAgents: { 'by-name': { all: true } }, localStopped: ['halted'] };
      await start(kept, '0.32.0');
      assert.equal(await profile.worker.ask(ownTabs(true)), 'gone', 'not while This computer is off');
      assert.equal(await home(true), 'done');
      const named = await served('by-name', null, '?tabs=all');
      const wide = await served('tabrika-a', CLAUDE, '?tabs=all');
      const narrow = await served('tabrika-b', OTHER);
      assert.equal(await works('halted', null, '?tabs=all'), 503, 'one they stopped asks all the same');
      await profile.clicks(false);
      await settled();
      const closed = ended(wide);
      assert.equal(await profile.worker.ask(ownTabs(false)), 'done');
      assert.match(await closed, /the person took back the use of their own tabs in .*; it asks again/);
      for (const other of [named, narrow]) assert.ok(await other.run('Target.getTargets'), 'goes on');
      assert.deepEqual([profile.every, await profile.worker.ask(ownTabs(false))], [true, 'gone']);
      assert.equal(await works('tabrika-a', CLAUDE, '?tabs=all'), 503, 'asked, by its name');
      await profile.clicks(false);
      await settled();
      assert.equal(await works('tabrika-a', CLAUDE, '?tabs=all'), 403);
      // This computer off and on again keeps that choice; the switch itself drops the Refuse
      for (const on of [false, true]) assert.equal(await home(on), 'done');
      assert.equal(await works('tabrika-a', CLAUDE, '?tabs=all'), 403);
      assert.equal(await profile.worker.ask(ownTabs(true)), 'done');
      await settled();
      await served('tabrika-a', CLAUDE, '?tabs=all');
      assert.equal(await works('halted', null, '?tabs=all'), 403);
    });

    it('shows whoever sees every tab as at work, though no tab is its own, and a Stop there ends it', async () => {
      await start({ localEvery: true, localOwnTabs: true }, '0.32.0');
      const home = async (): Promise<unknown[]> => {
        const { working } = (await profile.worker.ask({ kind: 'home' })) as HomeState;
        return working.map((each) => each.kind === 'local' && [each.agent, each.all, each.kept]);
      };
      const lists = (...agents: string[]) =>
        until(
          async () => JSON.stringify(await home()) === JSON.stringify(agents.map((agent) => [agent, true, true])),
          `${agents.join(', ') || 'nobody'} at work`,
        );
      await served('tabrika-b', OTHER);
      assert.deepEqual(await home(), [], 'one that sees only its own tabs, and has none');
      const first = await served('tabrika-a', CLAUDE, '?tabs=all');
      const again = await served('tabrika-a', CLAUDE, '?tabs=all');
      const script = await served('some-script', null, '?tabs=all');
      await lists('some-script', 'tabrika-a');
      first.close();
      await settled();
      await lists('some-script', 'tabrika-a');
      const closed = ended(script);
      assert.equal(await profile.worker.ask({ kind: 'homeStopLocal', agent: 'some-script' }), 'done');
      await closed;
      await lists('tabrika-a');
      again.close();
      await lists();
    });

    it("answers an open ask for the person's own tabs once they give them to every agent", async () => {
      await start({ localEvery: true }, '0.32.0');
      const waits = knock(relay, 'tabrika-a?tabs=all');
      await until(() => profile.pages.length === 1 || undefined, 'its page');
      assert.equal(await profile.worker.ask(ownTabs(true)), 'done');
      const first = await waits;
      assert.ok(typeof first !== 'number', 'the ask is answered');
      clients.push(first);
      assert.equal((await profile.shows()).every, 'given-tabs');
    });

    it('still asks about an agent the person stopped, before or since, and its own Allow works as before', async () => {
      await start({ localEvery: true, localStopped: ['halted'] }, '0.30.0');
      const [agent, other] = [await served('tabrika-a', CLAUDE), await served('tabrika-b', CLAUDE)];
      const closed = ended(agent);
      await stopIn(profile, 'tabrika-a'); // it has a Stop, though nothing else is kept of it
      assert.match(await closed, /the person stopped tabrika-a.*; it asks again/);
      assert.ok(await other.run('Target.getTargets'), 'the others go on');
      for (const [name, asker] of [
        ['tabrika-a', CLAUDE],
        ['halted', null],
      ] as const) {
        const before = profile.pages.length;
        assert.equal(await works(name, asker), 503, name);
        assert.equal(profile.pages.length, before + 1, `a page for ${name}`);
        const shown = await profile.shows();
        assert.deepEqual([shown.agent, shown.asker, shown.every], [name, undefined, undefined]);
        assert.equal(await profile.clicksEvery(), false);
        assert.equal(await home(true), 'gone', 'it is on already');
        assert.equal((await profile.shows()).state, 'local', 'and still waits');
        await profile.clicks(false);
        await settled();
        assert.equal(await works(name, asker), 403, 'a Refuse of one that was stopped holds');
      }
      now += 10 * MINUTE;
      await allows('halted', null);
      await served('halted', null);
      assert.deepEqual(profile.kept, { names: { halted: { all: false } }, askers: [], stopped: ['tabrika-a'] });
    });

    it('turned on, answers what waits behind another ask, and holds nobody back for what was refused before', async () => {
      await start({ localStopped: ['halted'] }, '0.30.0');
      for (const [agent, asker, query] of [
        ['some-script', null, ''],
        ['tabrika-a', CLAUDE, ''],
        ['halted', null, ''],
        ['tabrika-z', OTHER, '?tabs=all'],
      ] as const) {
        assert.equal(await works(agent, asker, query), 503, agent);
        await profile.clicks(false);
        await settled();
        assert.equal(await works(agent, asker, query), 403, agent);
      }
      assert.equal(await works('tabrika-y', OTHER, '?tabs=all'), 503, 'its page is open');
      assert.equal(await works('codex-a', CODEX), 503, 'and this one waits behind it');
      const pages = profile.pages.length;
      assert.equal(await home(true), 'done');
      await settled();
      const word = async (agent: string): Promise<unknown> => {
        const { body } = await call(relay, `/status?agent=${agent}`, { headers: AUTH });
        return (body as { agent: { word?: { own?: unknown } } }).agent.word?.own;
      };
      assert.deepEqual([await word('some-script'), await word('halted')], [undefined, 'refused']);
      await served('some-script', null);
      await served('tabrika-a', CLAUDE);
      await served('codex-a', CODEX);
      assert.equal(await works('halted', null), 403, 'but one they stopped');
      await served('tabrika-z', OTHER, '?tabs=all'); // with the person's own tabs (0.32.0)
      assert.deepEqual([(await profile.shows()).state, (await profile.shows()).every], ['allowed', 'given-tabs']);
      assert.equal(profile.pages.length, pages);
    });

    it('turned off, ends those it alone let in, and no other, and the next one asks', async () => {
      const kept = { localAskers: [CLAUDE], localAgents: { 'by-name': { all: false } } };
      await start({ ...kept, localEvery: true }, '0.30.0');
      const others = [await served('tabrika-a', CLAUDE), await served('by-name', OTHER)];
      const alone = [await served('tabrika-b', OTHER), await served('some-script', null)];
      const closed = Promise.all(alone.map(ended));
      await profile.menu(BACK);
      for (const why of await closed)
        assert.match(why, /no longer allows every agent on this computer.*; it asks again/);
      for (const other of others) assert.ok(await other.run('Target.getTargets'), 'goes on');
      assert.equal(profile.every, false);
      assert.equal(await home(false), 'gone', 'it is off already');
      assert.equal(await works('tabrika-b', OTHER), 503);
      assert.deepEqual([profile.pages.length, (await profile.shows()).asker], [1, OTHER], 'asked, as before');
      await served('tabrika-c', CLAUDE);
    });

    it('goes on for a tool in a folder the person forgets, whose agents are told no more than that', async () => {
      await start({ localAskers: [CLAUDE], localEvery: true }, '0.30.0');
      const closed = ended(await served('tabrika-a', CLAUDE));
      await profile.menu(/^Forget Claude Code in app$/);
      const why = await closed;
      assert.match(why, /the person forgot Claude Code in app/);
      assert.doesNotMatch(why, /asks again/);
      assert.deepEqual(profile.kept.askers, []);
      await served('tabrika-a', CLAUDE);
      assert.equal(profile.pages.length, 0);
    });

    it('counts for nothing on the page of an agent stopped since, whatever that page still shows', async () => {
      await start({}, '0.30.0');
      assert.equal(await works('codex-a', CODEX), 503);
      profile.worker.stored.local.localStopped = ['codex-a'];
      assert.equal((await profile.shows()).every, 'offered');
      assert.equal(await profile.clicksEvery(), false);
      assert.deepEqual([(await profile.shows()).state, profile.every], ['local', undefined]);
      const other = { op: 'localAsk', agent: 'some-script', all: false, ask: false };
      assert.equal(await profile.worker.request(other), false, 'and nobody is let in');
    });

    it('serves nobody on an answer from before it was turned off', async () => {
      await start({ localEvery: true }, '0.30.0');
      const working = await served('some-script', null);
      const closed = ended(working);
      assert.equal((await tell(relay, 'tabrika-a', CLAUDE)).status, 200);
      const { asks } = profile;
      profile.holdsAnswers(2); // its yes reaches the relay after the switch did, with the word on the one at work
      const waits = knock(relay, 'tabrika-a');
      await until(() => profile.asks > asks || undefined, 'its ask');
      assert.equal(await home(false), 'done');
      assert.equal(await waits, 503);
      await closed;
      assert.equal(profile.pages.length, 0, 'the yes was from before');
      assert.equal(await works('tabrika-a', CLAUDE), 503);
      assert.equal(profile.pages.length, 1, 'and now they are asked');
    });

    it('is turned on by no web page, no other extension, and no tab an agent drives', async () => {
      await start({}, '0.30.0');
      assert.equal(await works('tabrika-a', CLAUDE), 503);
      const { worker } = profile;
      const [page = 0] = profile.pages;
      const tab = { id: page };
      const homePage = PAIR.replace('pair.html', 'home.html');
      const forged = [
        { id: ID, url: 'https://evil.example/page/pair.html', frameId: 0, tab },
        { id: 'another', url: PAIR, frameId: 0, tab },
        { id: ID, url: PAIR, frameId: 3, tab },
        { id: ID, url: homePage, frameId: 0, tab },
      ];
      for (const sender of forged)
        assert.equal(await worker.ask({ kind: 'pairEvery' }, sender), 'dropped', JSON.stringify(sender));
      for (const sender of [...forged.slice(0, 3), { id: ID, url: PAIR, frameId: 0, tab }])
        assert.equal(await worker.ask(turn(true), sender), 'dropped', JSON.stringify(sender));
      for (const on of ['true', 1, undefined]) assert.equal(await worker.ask({ ...turn(true), on }), 'dropped');
      // the tab of the ask's own page, and one of the home page's, once an agent holds them or a debugger is on them
      const own = worker.tabs.find(({ id }) => id === page);
      assert.ok(own);
      worker.tabs.push({ id: 90, groupId: -1, windowId: 1, url: homePage });
      const inTab = { id: ID, url: homePage, frameId: 0, tab: { id: 90 } };
      const tried = async (how: string): Promise<void> => {
        assert.equal(await profile.clicksEvery(page), false, how);
        assert.notEqual(await worker.ask(turn(true), inTab), 'done', how);
      };
      const { owners } = worker.stored.local;
      const agent = { agent: 'tabrika-a', groupId: AGENT_TAB.groupId };
      const groups = (groupId: number) => {
        for (const each of [own, worker.tabs.at(-1)]) if (each !== undefined) each.groupId = groupId;
      };
      worker.stored.local.owners = { ...(owners as object), [page]: agent, 90: agent };
      groups(AGENT_TAB.groupId);
      await tried('in its own tab');
      worker.stored.local.owners = owners;
      groups(-1);
      profile.targets.push({ tabId: page, attached: true }, { tabId: 90, attached: true });
      await tried('debugged');
      profile.targets.splice(-2);
      assert.equal(profile.every ?? false, false);
      assert.equal((await profile.shows()).state, 'local', 'and the ask still waits');
      assert.equal(await profile.clicksEvery(page), true, "the person's own click does");
    });

    it('is off for anything kept but the very word, and for everyone when whom they stopped cannot be read', async () => {
      await start({}, '0.30.0');
      const { local } = profile.worker.stored;
      const asks = () => profile.worker.request({ op: 'localAsk', agent: 'tabrika-a', all: false, ask: false });
      for (const kept of ['true', 1, {}, [true], null]) {
        local.localEvery = kept;
        assert.equal(await asks(), false, JSON.stringify(kept));
      }
      local.localEvery = true;
      assert.equal(await asks(), true, 'and a relay older than 0.30.0 is answered all the same');
      local.localStopped = 'halted';
      assert.equal(await works('tabrika-a', CLAUDE), 503);
      assert.equal(profile.pages.length, 1);
    });

    it('is on from a new install, for one that asked before too, and turned off asks each one (0.31.0)', async () => {
      await start({}, '0.31.0');
      const waits = knock(relay, 'some-script');
      await until(() => profile.pages.length === 1 || undefined, 'its page');
      profile.worker.event('runtime.onInstalled').fire({ reason: 'install' });
      const first = await waits;
      assert.ok(typeof first !== 'number', 'the ask that came first is answered');
      clients.push(first);
      const other = await served('tabrika-a', CLAUDE);
      await served('codex-a', HOME_FOLDER);
      assert.equal(profile.pages.length, 1);
      await served('tabrika-c', CLAUDE, '?tabs=all'); // the person's own tabs too (0.32.0)
      assert.equal(profile.pages.length, 1);
      const closed = ended(other);
      assert.equal(await home(false), 'done');
      await closed;
      assert.equal(await works('tabrika-b', OTHER), 503);
    });

    it('leaves an extension older than 0.30.0 as it was: a name the person refused is held back, unasked', async () => {
      await start();
      await profile.close();
      await until(() => relay.relay.browserNames().length === 0 || undefined, 'the browser gone');
      const older = await FakeExtension.connect(relay.config.socketPath, 'Google Chrome', '0.29.0');
      try {
        await until(() => relay.relay.browserNames().length > 0, 'the older one');
        older.localAnswer = false;
        assert.equal(await works('some-script', null), 403);
        older.localAnswer = true;
        const { length } = older.sent('localAsk');
        assert.equal(await works('some-script', null), 403);
        assert.equal(older.sent('localAsk').length, length);
      } finally {
        older.close();
      }
    });
  });

  it('tells an older extension nothing of it, and asks it by name', async () => {
    await start();
    await profile.close();
    await until(() => relay.relay.browserNames().length === 0 || undefined, 'the browser gone');
    const older = await FakeExtension.connect(relay.config.socketPath, 'Google Chrome', '0.27.9');
    try {
      await until(() => relay.relay.browserNames().length > 0, 'the older one');
      await served('tabrika-a', CLAUDE);
      await served('tabrika-b', CLAUDE);
      assert.deepEqual(older.personAsked, [
        { agent: 'tabrika-a', all: false },
        { agent: 'tabrika-b', all: false },
      ]);
      older.localAnswer = false;
      assert.equal(await works('tabrika-c', CLAUDE), 403);
      older.localAnswer = true;
      await served('tabrika-d', CLAUDE); // a Refuse holds back that name alone
      assert.ok(older.sent('localAsk').every((request) => !('asker' in request)));
    } finally {
      older.close();
    }
  });
});

/** A Stop on the home page, on an agent that drives its tab. */
async function stopIn(profile: Profile, agent: string): Promise<void> {
  const { worker } = profile;
  const owners = worker.stored.local.owners as Record<string, { agent: string; groupId: number }>;
  worker.stored.local.owners = { ...owners, [AGENT_TAB.id]: { agent, groupId: AGENT_TAB.groupId } };
  await worker.relay({ id: 999_999, op: 'attach', tabId: AGENT_TAB.id }).catch(() => {});
  assert.equal(await worker.ask({ kind: 'homeStopLocal', agent }), 'done');
  await settled();
  assert.deepEqual(events(worker, 'forgetLocal').at(-1), { event: 'forgetLocal', agent, stop: true });
}

describe('who may tell what an agent works for', () => {
  it("a pairing's token may not, for its own name or another's, nor may its name be told of", () =>
    withRelay({}, async (ctx) => {
      const { relay } = ctx;
      const { token } = await scoped(ctx); // my-agent, paired
      for (const agent of ['my-agent', 'tabrika-a']) {
        const refused = await tell(relay, agent, CLAUDE, bearer(token));
        assert.equal(refused.status, 403, agent);
      }
      assert.deepEqual((await tell(relay, 'my-agent', CLAUDE)).body, { ended: 0 });
      assert.equal((await tell(relay, 'tabrika-a', CLAUDE, {})).status, 404, 'nor anyone with no token');
      assert.equal((await tell(relay, 'tabrika-a', CLAUDE, { ...AUTH, origin: 'https://a.example' })).status, 404);
      assert.equal((await call(relay, '/asker/tabrika-a', { headers: AUTH })).status, 404, 'a GET sets nothing');
    }));

  it('anything but a tool of the table and a whole path is none', async () => {
    const relay = await startRelay({ localHoldMs: 400 });
    const extension = await FakeExtension.connect(relay.config.socketPath, 'Google Chrome', '0.28.0');
    try {
      await until(() => relay.relay.browserNames().length > 0, 'the extension');
      const asked = async (body: unknown): Promise<unknown> => {
        assert.equal((await post(relay, '/asker/tabrika-a', body, AUTH)).status, 200);
        (await AgentClient.connect(relay.url('/devtools/browser/tabrika-a'))).close();
        return extension.sent('localAsk').at(-1)?.asker;
      };
      assert.deepEqual(await asked({ asker: { ...CLAUDE, more: 1 } }), CLAUDE);
      for (const wrong of [{ asker: { tool: 'Any', folder: '/w' } }, { asker: { ...CLAUDE, folder: 'w' } }, {}, null]) {
        await asked({ asker: CLAUDE });
        assert.equal(await asked(wrong), undefined, JSON.stringify(wrong));
      }
    } finally {
      extension.close();
      await relay.stop();
    }
  });
});
