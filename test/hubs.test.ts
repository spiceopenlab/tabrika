// The hubs the person saved (0.20.0): their file, which the relay and the command both write (src/relay/hubs.ts), and
// what the relay does with them (src/relay/relay-hubs.ts): the links it takes, the changes a page of the extension asks,
// and what ends as one is removed. Two hubs in memory stand for two servers, each keeping all it was sent.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, afterEach, beforeEach, describe, it } from 'node:test';
import { WebSocket } from 'ws';
import type { Event, Hub, HubChange } from '../extension/src/protocol.ts';
import { meetingPointPath } from '../src/relay/config.ts';
import {
  addHub,
  BUSY_WHY,
  FULL_WHY,
  GONE_WHY,
  HOST_WHY,
  HUBS_MAX,
  hubName,
  hubsPath,
  loadHubs,
  NAME_WHY,
  removeHub,
  renameHub,
} from '../src/relay/hubs.ts';
import { AGENT_ALPN, agentProof, sendLaterProof, spacedCode } from '../src/relay/key-proof.ts';
import { HUB_REMOVED_WHY, Relay } from '../src/relay/relay.ts';
import {
  agentConnection,
  type FrameSocket,
  type MeetingPoint,
  MeetingPointError,
  pairingKey,
  seatHash,
  seatSecret,
} from '../src/relay/remote.ts';
import {
  AUTH,
  FakeExtension,
  NO_OS_CHECK,
  openLink,
  startRelay,
  type TestRelay,
  testSigner,
  until,
} from './helpers.ts';
import { MemoryMeetingPoint } from './meeting-point.ts';

const homes: string[] = [];
after(() => {
  for (const home of homes) rmSync(home, { recursive: true, force: true });
});
function newHome(): string {
  const home = mkdtempSync(join(tmpdir(), 'tabrika-hubs-'));
  homes.push(home);
  return home;
}

const A = 'tabrika.example.com';
const B = 'personal.example.net';
/** Nothing is to be said of the list. */
const quiet = assert.fail;
const listed = (home: string): string[] => (loadHubs(home, quiet) ?? []).map(({ name, host }) => `${name} ${host}`);
const damaged = (home: string): string[] => readdirSync(home).filter((name) => name.includes('.damaged-'));

describe('the hubs file', () => {
  it('sets a damaged list aside, says so, and guesses nothing of it', () => {
    const good = { id: 'A'.repeat(22), name: 'Work', host: A, everyProfile: true };
    const list = (...hubs: unknown[]) => JSON.stringify({ v: 1, hubs });
    for (const [text, why] of [
      ['', 'it is not JSON'],
      ['{"v":1,"hubs":[', 'it is not JSON'],
      ['null', 'it is not a list of hubs'],
      ['[]', 'it is not a list of hubs'],
      [JSON.stringify({ v: '1', hubs: [good] }), 'it is not a list of hubs'],
      [list(good, null), 'an entry of it is not a hub'],
      [list(good, { ...good, id: 'short', host: B }), 'an entry of it is not a hub'],
      [list({ ...good, host: 'Tabrika.Example.com' }), 'an entry of it is not a hub'],
      [list({ ...good, host: `${A}.` }), 'an entry of it is not a hub'],
      [list({ ...good, host: `${A}/x` }), 'an entry of it is not a hub'],
      [list({ ...good, name: 'Wo‮rk' }), 'an entry of it is not a hub'],
      [list({ ...good, name: '' }), 'an entry of it is not a hub'],
      [list({ ...good, everyProfile: 'yes' }), 'an entry of it is not a hub'],
      [list(good, { ...good, id: 'B'.repeat(22) }), 'it holds one hub twice'],
      [list(good, { ...good, host: B }), 'it holds one hub twice'],
    ] as const) {
      const home = newHome();
      writeFileSync(hubsPath(home), text);
      const said: string[] = [];
      assert.deepEqual(
        loadHubs(home, (line) => said.push(line)),
        [],
        text,
      );
      const [aside = ''] = damaged(home);
      assert.match(aside, /^hubs\.json\.damaged-\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d-\d{3}Z$/);
      assert.equal(readFileSync(join(home, aside), 'utf8'), text, 'kept as it was');
      assert.deepEqual(readdirSync(home), [aside], 'and nothing else left');
      assert.deepEqual(said, [
        `${hubsPath(home)} is damaged (${why}), so no hub is read from it: it is kept as ${join(home, aside)}. Save your hubs again.`,
      ]);
      assert.deepEqual(loadHubs(home, quiet), [], 'said once');
    }
  });

  it('knows nothing, which is not none, of a list it cannot read, and leaves it there', () => {
    const home = newHome();
    mkdirSync(hubsPath(home));
    writeFileSync(meetingPointPath(home), `${A}\n`);
    const said: string[] = [];
    assert.equal(
      loadHubs(home, (line) => said.push(line)),
      undefined,
    );
    assert.equal(said.length, 1);
    assert.throws(() => addHub(home, B, undefined, quiet), /EISDIR/);
    assert.deepEqual(readdirSync(home).sort(), ['hubs.json', 'meeting-point'], 'the old address waits too');
  });

  it('refuses a hub too many, and a change of one that is gone', () => {
    const home = newHome();
    for (let at = 0; at < HUBS_MAX; at++) addHub(home, `h${at}.example.com`, undefined, quiet);
    assert.throws(() => addHub(home, A, undefined, quiet), { message: FULL_WHY });
    assert.throws(() => renameHub(home, 'C'.repeat(22), 'Work', quiet), { message: GONE_WHY });
    assert.throws(() => removeHub(home, 'C'.repeat(22), quiet), { message: GONE_WHY });
    assert.equal(loadHubs(home, quiet)?.length, HUBS_MAX);
  });

  it('reads a name as one line with nothing hidden in it, and never cuts a long one', () => {
    assert.equal(hubName('  My\n​ office‮\u0007 '), 'My office');
    assert.equal(hubName('\u{1f3e0}'.repeat(40)), '\u{1f3e0}'.repeat(40), 'characters, not halves of one');
    for (const name of ['', ' \t', '⁦⁩', 'x'.repeat(41)]) assert.equal(hubName(name), undefined);
    const long = `${'a'.repeat(50)}.example.com`;
    assert.equal(addHub(newHome(), long, undefined, quiet).hub.name, 'a'.repeat(40), 'a host that is too long a name');
  });

  it('moves the one address of before 0.20.0 in, once, wherever a stop came', () => {
    const home = newHome();
    writeFileSync(meetingPointPath(home), `${A}\n`);
    // a stop while the list was written: its draft is left, the list is not there yet
    writeFileSync(`${hubsPath(home)}.123.abcd`, '{"v":1,');
    const [first, ...rest] = loadHubs(home, quiet) ?? [];
    assert.deepEqual([first?.name, first?.host, first?.everyProfile, rest], [A, A, true, []]);
    assert.equal(existsSync(meetingPointPath(home)), false, 'gone once the list holds it');
    assert.equal(statSync(hubsPath(home)).mode & 0o777, 0o600);
    // a stop after the list was written and before the old file went
    writeFileSync(meetingPointPath(home), `${A}\n`);
    assert.deepEqual(loadHubs(home, quiet), [first], 'one hub, the same one');
    assert.equal(existsSync(meetingPointPath(home)), false);
    // 0.19.0 came back for a while and saved another
    writeFileSync(meetingPointPath(home), `${B}\n`);
    assert.deepEqual(
      loadHubs(home, quiet)?.map(({ host, everyProfile }) => [host, everyProfile]),
      [
        [A, true],
        [B, false],
      ],
    );
    writeFileSync(meetingPointPath(home), 'https://not.a.host/\n');
    const said: string[] = [];
    assert.equal(loadHubs(home, (line) => said.push(line))?.length, 2);
    assert.equal(said.length, 1);
    assert.equal(damaged(home).length, 1, 'an address that is none is kept aside too');
  });

  it("leaves a later Tabrika's list as it is: not read, not set aside, not written over", () => {
    const home = newHome();
    const text = JSON.stringify({ v: 2, hubs: [{ id: 'A'.repeat(22), name: 'Work', host: A }] });
    writeFileSync(hubsPath(home), text);
    const said: string[] = [];
    assert.equal(
      loadHubs(home, (line) => said.push(line)),
      undefined,
    );
    assert.match(said.join(), /a later Tabrika wrote it: run tabrika update/);
    assert.throws(() => addHub(home, B, 'Personal', quiet), /a later Tabrika/);
    assert.equal(readFileSync(hubsPath(home), 'utf8'), text);
    assert.deepEqual(readdirSync(home), ['hubs.json']);
  });

  it('keeps each change of several programs that write at once', async () => {
    const home = newHome();
    const code = `
      const { addHub, renameHub } = await import(process.argv[1]);
      for (let at = 0; at < 4; at++) {
        const { hub } = addHub(process.argv[2], 'h' + at + '-' + process.argv[3] + '.example.com', undefined, console.error);
        renameHub(process.argv[2], hub.id, process.argv[3] + ' ' + at, console.error);
      }`;
    const store = new URL('../src/relay/hubs.ts', import.meta.url).href;
    const programs = ['a', 'b', 'c', 'd', 'e'].map(
      (name) =>
        new Promise<string>((resolve) => {
          const child = spawn(process.execPath, ['--input-type=module', '-e', code, store, home, name]);
          let text = '';
          child.stderr.on('data', (chunk) => (text += chunk));
          child.on('close', (status) => resolve(status === 0 ? '' : text));
        }),
    );
    assert.deepEqual(await Promise.all(programs), ['', '', '', '', '']);
    const names = ['a', 'b', 'c', 'd', 'e'].flatMap((name) => [0, 1, 2, 3].map((at) => `${name} ${at}`));
    const hubs = loadHubs(home, quiet) ?? [];
    assert.deepEqual(hubs.map(({ name }) => name).sort(), names, 'none was lost');
    assert.equal(hubs.filter(({ everyProfile }) => everyProfile).length, 1, 'one was the first');
    assert.deepEqual(readdirSync(home), ['hubs.json'], 'no lock and no draft is left');
  });

  it('waits for a lock in use, frees one its holder left, and writes nothing once its own was taken', () => {
    const home = newHome();
    const lock = `${hubsPath(home)}.lock`;
    writeFileSync(lock, 'another program');
    spawn(process.execPath, ['-e', `setTimeout(() => require('node:fs').rmSync(${JSON.stringify(lock)}), 300)`]);
    const started = performance.now();
    addHub(home, A, 'Work', quiet);
    assert.ok(performance.now() - started > 250, 'not before the other was done');
    const long = new Date(Date.now() - 60_000);
    writeFileSync(lock, 'a program that stopped');
    utimesSync(lock, long, long);
    addHub(home, B, 'Personal', quiet);
    assert.deepEqual(listed(home), [`Work ${A}`, `Personal ${B}`]);
    // asleep in the middle of a change (here as it says a list is damaged), it lost its lock, and the list moved on
    const theirs = readFileSync(hubsPath(home));
    writeFileSync(hubsPath(home), 'damaged');
    addHub(home, 'third.example.com', 'Third', () => {
      writeFileSync(hubsPath(home), theirs);
      writeFileSync(lock, 'a program that stopped');
      utimesSync(lock, long, long);
    });
    assert.deepEqual(listed(home), [`Work ${A}`, `Personal ${B}`, 'Third third.example.com']);
  });
});

/** Everything a hub was sent, in clear or sealed. */
const all = (hub: MemoryMeetingPoint): string =>
  `${hub.heard.join('\n')}\n${hub.passed.map((sent) => Buffer.concat(sent).toString('latin1')).join('\n')}`;

describe('the relay with two hubs', () => {
  const GRANT = { sites: [{ host: 'example.com', write: false }], forMs: 8 * 3_600_000 };
  let hubs: Map<string, MeetingPoint>;
  let a: MemoryMeetingPoint;
  let b: MemoryMeetingPoint;
  let relay: TestRelay;
  let notices: string[];
  let open: FakeExtension[];
  const at = (host: string): MeetingPoint =>
    hubs.get(host) ??
    Object.assign(new MemoryMeetingPoint(host), {
      create: () => Promise.reject(new MeetingPointError(0, `the meeting point ${host} did not answer: ENOTFOUND`)),
    });

  beforeEach(async () => {
    [a, b] = [new MemoryMeetingPoint(A), new MemoryMeetingPoint(B)];
    hubs = new Map([
      [A, a],
      [B, b],
    ]);
    notices = [];
    open = [];
    relay = await startRelay({ meetingPoint: at, keyAskMs: 200, notify: (text) => notices.push(text) });
  });

  afterEach(async () => {
    for (const extension of open) extension.close();
    await relay.stop();
  });

  async function profile(name: string, version = '0.20.0'): Promise<FakeExtension> {
    const install = name.padEnd(22, 'x');
    const link = relay.config.socketPath;
    const extension = await FakeExtension.connect(link, 'Brave', version, name, undefined, install);
    open.push(extension);
    await until(() => extension.sent('pairings')[0], 'the relay taking the browser');
    return extension;
  }

  const save = (host: string, name: string): Hub => addHub(relay.config.home, host, name, quiet).hub;
  const both = (): [Hub, Hub] => [save(A, 'Work'), save(B, 'Personal')];
  const told = (extension: FakeExtension) => extension.sent('pairings').at(-1);
  const hostsTold = (extension: FakeExtension) => told(extension)?.hubs?.map(({ host }) => host);
  let asks = 0;
  /** A change asked by a page of `extension`, and its answer. */
  async function change(extension: FakeExtension, asked: HubChange) {
    const ask = `ask ${++asks}`;
    extension.send({ event: 'hubChange', ask, change: asked });
    const answer = await until(() => extension.sent('hubChanged').find((each) => each.ask === ask), 'the answer', 3000);
    return { hub: answer.hub, why: answer.why };
  }
  /** `tabrika meeting-point` after it changed the list. */
  const tell = () => fetch(`http://127.0.0.1:${relay.config.port}/meeting-point`, { method: 'POST', headers: AUTH });

  /** A link of `hub` opened in `extension`, its agent's key proved: on its `new` card, with the code. */
  async function card(hub: MemoryMeetingPoint, extension: FakeExtension, agent: string, tabId = 7) {
    const link = await openLink(hub, extension, { agent, tabId });
    await link.page('waiting-agent');
    const signer = testSigner();
    const socket = await link.connect(AGENT_ALPN);
    const { code } = await agentProof(socket, signer, () => false);
    const key = pairingKey(socket);
    socket.end();
    await link.page('new');
    return { ...link, hub, signer, key, typed: spacedCode(code) };
  }

  /** That link allowed, and its agent at work: its connection to the browser, through the hub. */
  async function working(hub: MemoryMeetingPoint, extension: FakeExtension, agent: string, tabId = 7) {
    const link = await card(hub, extension, agent, tabId);
    const { id, code, typed, key, signer } = link;
    extension.send({ event: 'pairAnswer', id, code, allow: true, grant: GRANT, typed });
    await link.page('allowed');
    const seat = seatSecret(key, 'agent');
    await hub.reseat(id, link.agentSeat, seatHash(seat));
    const socket = await until(
      () => agentConnection(hub, id, seat, 'pairing', key, AGENT_ALPN).catch(() => undefined),
      'a connection with the pairing key',
      3000,
    );
    await sendLaterProof(socket, signer);
    const ws = new WebSocket(`ws://relay/devtools/browser/${agent}`, { createConnection: () => socket });
    await new Promise((resolve, reject) => ws.once('open', resolve).once('error', reject));
    const { targetId } = extension.addTab('https://example.com/', agent);
    return { ...link, ws, targetId, seat };
  }

  const gone = (hub: MemoryMeetingPoint, id: string) =>
    until(() => hub.heard.find((line) => line.startsWith(`end ${id} `)), 'the end of its room', 3000);
  const live = (extension: FakeExtension) => told(extension)?.list.map(({ agent }) => agent);

  // ---- refusals ----------------------------------------------------------------------------------------------------

  it('takes no link of a hub that is not saved, says which, and connects to nothing', async () => {
    save(A, 'Work');
    const p1 = await profile('p1');
    const link = await openLink(b, p1, { agent: 'personal-bot' });
    const before = b.heard.length; // the agent's own room
    const shown = await link.page('unknown');
    assert.equal(shown.why, `tabrika: ${B} is not a hub saved on this computer`);
    assert.deepEqual([b.heard.length, a.heard], [before, []], 'no hub heard of it');
    assert.deepEqual(told(p1)?.list, []);
  });

  it('refuses each change it cannot make, in one plain sentence, and changes nothing', async () => {
    const [work] = both();
    const p1 = await profile('p1');
    hubs.set(
      'website.example.com',
      Object.assign(new MemoryMeetingPoint(), {
        create: () => Promise.reject(new MeetingPointError(404, 'the meeting point said 404: undefined')),
      }),
    );
    const before = readFileSync(hubsPath(relay.config.home), 'utf8');
    for (const [asked, why] of [
      [{ add: { name: '', host: 'c.example.com' } }, NAME_WHY],
      [{ add: { name: 'x'.repeat(41), host: 'c.example.com' } }, NAME_WHY],
      [{ add: { name: 'Third', host: 'https://c.example.com' } }, HOST_WHY],
      [{ add: { name: 'Third', host: 'c.example.com' } }, 'c.example.com did not answer.'],
      [
        { add: { name: 'Third', host: 'website.example.com' } },
        'website.example.com answered, but not as a Tabrika hub.',
      ],
      [{ rename: { id: 'C'.repeat(22), name: 'Third' } }, GONE_WHY],
      [{ rename: { id: work.id, name: '‮' } }, NAME_WHY],
      [{ remove: { id: '0' } }, GONE_WHY],
    ] as [HubChange, string][]) {
      assert.deepEqual(await change(p1, asked), { hub: undefined, why }, JSON.stringify(asked));
    }
    for (const asked of [undefined, null, {}, 'add', { add: 1 }, { remove: { id: 1 } }]) {
      const { hub, why } = await change(p1, asked as unknown as HubChange);
      assert.equal(hub, undefined);
      assert.match(why ?? '', /^[A-Z][^\n]*\.$/);
    }
    assert.equal(readFileSync(hubsPath(relay.config.home), 'utf8'), before);
    assert.deepEqual([a.heard, b.heard], [[], []], 'and no saved hub heard of it');
  });

  it('takes no change with no name of its own, nor from an extension older than 0.20.0', async () => {
    const [work] = both();
    const remove: HubChange = { remove: { id: work.id } };
    const [p1, old] = [await profile('p1'), await profile('p2', '0.19.0')];
    for (const ask of ['', 'x'.repeat(201), 7, undefined])
      p1.send({ event: 'hubChange', ask, change: remove } as unknown as Event);
    old.send({ event: 'hubChange', ask: 'mine', change: remove });
    await change(p1, { rename: { id: work.id, name: 'Office' } });
    assert.equal(p1.sent('hubChanged').length, 1, 'the one it answers');
    assert.deepEqual(old.sent('hubChanged'), []);
    assert.deepEqual(listed(relay.config.home), [`Office ${A}`, `Personal ${B}`]);
  });

  it('gives an extension of 0.19.0 the first hub alone, as before, and takes a link of that one only', async () => {
    both();
    const old = await profile('p1', '0.19.0');
    const link = await openLink(b, old, { agent: 'personal-bot', tabId: 8 });
    assert.equal((await link.page('unknown')).why, `tabrika: ${B} is not a hub saved on this computer`);
    await working(a, old, 'work-bot');
    assert.deepEqual(live(old), ['work-bot']);
    for (const request of old.sent('pairings')) {
      assert.equal(request.meetingPoint, A);
      const words = JSON.stringify(request);
      for (const word of ['hub', B, 'Work', 'Personal']) assert.ok(!words.includes(word), word);
    }
  });

  // ---- what works --------------------------------------------------------------------------------------------------

  it('moves the address of before 0.20.0 in as it starts, and tells the extension of it as a hub', async () => {
    await relay.relay.close();
    writeFileSync(meetingPointPath(relay.config.home), `${A}\n`);
    const again = new Relay(relay.config, { quietMs: 0, meetingPoint: at, osCheck: NO_OS_CHECK });
    try {
      const [hub, ...rest] = JSON.parse(readFileSync(hubsPath(relay.config.home), 'utf8')).hubs as Hub[];
      assert.deepEqual([hub?.name, hub?.host, hub?.everyProfile, rest], [A, A, true, []]);
      assert.equal(existsSync(meetingPointPath(relay.config.home)), false);
      await again.listen();
      const p1 = await profile('p1');
      assert.deepEqual(told(p1)?.hubs, [hub]);
      assert.equal(told(p1)?.meetingPoint, undefined);
    } finally {
      await again.close();
    }
  });

  it('adds, renames and removes as a page asks, and every browser hears the new list first', async () => {
    const [p1, p2] = [await profile('p1'), await profile('p2')];
    assert.deepEqual(told(p1)?.hubs, [], 'none saved');
    // two asks at once, from two browsers: both are kept, whichever server answers first
    const [first, second] = await Promise.all([
      change(p1, { add: { name: ' Work ', host: 'Tabrika.Example.com.' } }),
      change(p2, { add: { name: 'Personal', host: B } }),
    ]);
    const saved = loadHubs(relay.config.home, quiet) ?? [];
    assert.deepEqual(new Set(saved.map(({ id }) => id)), new Set([first.hub, second.hub]));
    assert.deepEqual(
      saved.map(({ everyProfile }) => everyProfile),
      [true, false],
      'the second is off until it is switched on',
    );
    for (const each of [p1, p2]) await until(() => told(each)?.hubs?.length === 2, 'the list');
    const named = (list: readonly Hub[] = []) => list.some(({ id }) => id === first.hub);
    const listedAt = p1.requests.findIndex((each) => each.op === 'pairings' && named(each.hubs));
    const answeredAt = p1.requests.findIndex(({ op }) => op === 'hubChanged');
    assert.ok(listedAt !== -1 && listedAt < answeredAt, 'the list came before the answer');
    // the same host again is the same hub, under its new name
    assert.deepEqual(await change(p2, { add: { name: 'Office', host: A } }), { hub: first.hub, why: undefined });
    const renamed = await change(p1, { rename: { id: second.hub ?? '', name: 'Home' } });
    assert.deepEqual(renamed, { hub: undefined, why: undefined });
    assert.deepEqual(
      new Set(told(p2)?.hubs?.map(({ name, host }) => `${name} ${host}`)),
      new Set([`Office ${A}`, `Home ${B}`]),
    );
    await change(p1, { remove: { id: first.hub ?? '' } });
    assert.deepEqual(hostsTold(p2), [B]);
    const checks = a.heard.map((line) => line.split(' ')[0]);
    assert.deepEqual(
      checks,
      ['create', 'end', 'create', 'end'],
      'a check is a room made and ended; a removal, nothing',
    );
  });

  it('keeps no removal waiting for a new hub that does not answer, and takes a few changes at once', async () => {
    const [work] = both();
    const p1 = await profile('p1');
    const answers: (() => void)[] = [];
    const silent = new MemoryMeetingPoint();
    silent.create = () =>
      new Promise((_, reject) => answers.push(() => reject(new MeetingPointError(0, 'no answer in time'))));
    hubs.set('silent.example.com', silent);
    const add = (): Promise<{ why: string | undefined }> =>
      change(p1, { add: { name: 'Third', host: 'silent.example.com' } });
    const adds = [add(), add(), add(), add()];
    await until(() => answers.length === 4, 'the checks of the new hub');
    assert.equal((await change(p1, { remove: { id: work.id } })).why, undefined);
    assert.deepEqual(hostsTold(p1), [B]);
    adds.push(add());
    await until(() => answers.length === 5, 'a fifth check');
    assert.equal((await add()).why, BUSY_WHY, 'a sixth is not taken');
    for (const answer of answers) answer();
    for (const { why } of await Promise.all(adds)) assert.equal(why, 'silent.example.com did not answer.');
    assert.deepEqual(hostsTold(p1), [B]);
  });

  it('gives a change up at once while another program holds the list, and serves on', async () => {
    const [work] = both();
    const p1 = await profile('p1');
    const lock = `${hubsPath(relay.config.home)}.lock`;
    writeFileSync(lock, 'another program');
    const started = performance.now();
    assert.equal((await change(p1, { remove: { id: work.id } })).why, BUSY_WHY);
    assert.ok(performance.now() - started < 2000, 'the relay did not wait out the other program');
    rmSync(lock);
    assert.equal((await change(p1, { remove: { id: work.id } })).why, undefined);
  });

  it("ends what came through a removed hub, waiting or at work, and leaves the other hub's agents alone", async () => {
    const [work, personal] = both();
    const [p1, p2] = [await profile('p1'), await profile('p2')];
    const mine = await working(a, p1, 'work-bot', 7);
    const other = await working(b, p1, 'personal-bot', 8);
    const card1 = await card(a, p2, 'late-bot', 9);
    const silent = await openLink(a, p2, { agent: 'silent-bot', tabId: 10 });
    await silent.page('waiting-agent');
    const waits = await card(b, p2, 'other-bot', 11);
    assert.deepEqual(
      told(p1)?.list.map(({ agent, hub }) => [agent, hub]),
      [
        ['work-bot', work.id],
        ['personal-bot', personal.id],
      ],
    );
    const cut = new Promise((resolve) => mine.ws.once('close', resolve));
    await change(p1, { remove: { id: work.id } });
    await cut;
    await until(() => p1.sent('closeTabs').some(({ pairing }) => pairing === mine.id), 'its tabs closing');
    await until(() => ![...p1.tabs.values()].some(({ targetId }) => targetId === mine.targetId), 'its tab closed');
    await until(() => live(p1)?.join() === 'personal-bot', 'the list without it');
    for (const { id } of [mine, card1, silent]) await gone(a, id);
    for (const link of [card1, silent]) assert.equal((await link.page('unknown')).why, HUB_REMOVED_WHY);
    // an Allow of the card that was open pairs nothing
    p2.send({ event: 'pairAnswer', id: card1.id, code: card1.code, allow: true, grant: GRANT, typed: card1.typed });
    // the other hub's agent works on, and its waiting link can still be allowed
    const answered = new Promise((resolve) => other.ws.once('message', (data) => resolve(JSON.parse(data.toString()))));
    other.ws.send(JSON.stringify({ id: 1, method: 'Target.getTargets' }));
    assert.equal(((await answered) as { id: number }).id, 1);
    p2.send({ event: 'pairAnswer', id: waits.id, code: waits.code, allow: true, grant: GRANT, typed: waits.typed });
    await waits.page('allowed');
    await until(() => live(p2)?.join() === 'other-bot', 'the other hub pairing alone');
    assert.deepEqual(
      b.heard.filter((line) => line.startsWith('end ')),
      [],
    );
    assert.deepEqual(
      notices.filter((text) => text.includes('ended')),
      [
        "Tabrika: work-bot's pairing with Brave (p1) ended: its hub is not saved on this computer any more. Its tabs close.",
      ],
      'said once, of the one that had access',
    );
    other.ws.close();
  });

  it('ends them as `tabrika meeting-point --off` tells it, and a link whose room it was asking about too', async () => {
    const [work] = both();
    const p1 = await profile('p1');
    const mine = await working(a, p1, 'work-bot');
    // the hub answers about the next link's room only once it was removed
    const control = a.control.bind(a);
    let answer = () => {};
    a.control = (id, secret): Promise<FrameSocket> =>
      new Promise<void>((resolve) => (answer = resolve)).then(() => control(id, secret));
    const late = await openLink(a, p1, { agent: 'late-bot', tabId: 9 });
    await new Promise((resolve) => setTimeout(resolve, 100));
    removeHub(relay.config.home, work.id, quiet);
    assert.deepEqual(await (await tell()).json(), { meetingPoint: B, hubs: [B] });
    answer();
    assert.equal((await late.page('unknown')).why, `tabrika: ${A} is not a hub saved on this computer`);
    await gone(a, mine.id);
    await until(() => live(p1)?.length === 0, 'no pairing left');
    assert.deepEqual(hostsTold(p1), [B]);
  });

  it('ends at its start a pairing whose hub was removed meanwhile, but none while the list cannot be read', async () => {
    const [work] = both();
    const p1 = await profile('p1');
    const mine = await working(a, p1, 'work-bot', 7);
    const other = await working(b, p1, 'personal-bot', 8);
    for (const { ws } of [mine, other]) ws.on('error', () => {});
    await relay.relay.close();
    const path = hubsPath(relay.config.home);
    const list = readFileSync(path);
    const pairings = join(relay.config.home, 'pairings.json');
    const states = () =>
      (JSON.parse(readFileSync(pairings, 'utf8')) as { pairings: { agent: string; state: string }[] }).pairings.map(
        ({ agent, state }) => `${agent} ${state}`,
      );
    rmSync(path);
    mkdirSync(path);
    const options = {
      quietMs: 0,
      meetingPoint: at,
      osCheck: NO_OS_CHECK,
      notify: (text: string) => notices.push(text),
    };
    const unread = new Relay(relay.config, options);
    try {
      await unread.listen();
      const heard = told(await profile('p1'));
      const said = [heard?.hubs, heard?.hubsUnread];
      assert.deepEqual(said, [undefined, true], 'the browser hears that, not that there is none');
    } finally {
      await unread.close();
    }
    assert.deepEqual(states(), ['work-bot allowed', 'personal-bot allowed']);
    rmSync(path, { recursive: true });
    writeFileSync(path, list);
    removeHub(relay.config.home, work.id, quiet);
    const again = new Relay(relay.config, options);
    try {
      assert.deepEqual(states(), ['work-bot ended', 'personal-bot allowed']);
      await again.listen();
      await gone(a, mine.id);
      const back = await profile('p1');
      await until(() => back.sent('closeTabs').some(({ pairing }) => pairing === mine.id), 'its tabs closing');
      assert.deepEqual(live(back), ['personal-bot']);
    } finally {
      await again.close();
    }
  });

  it('sends a hub nothing of another: not its host, its name, its id, its agents, nor how many there are', async () => {
    const [work, personal] = both();
    const p1 = await profile('p1');
    await working(a, p1, 'work-bot', 7);
    const other = await working(b, p1, 'personal-bot', 8);
    await change(p1, { rename: { id: personal.id, name: 'Private life' } });
    await change(p1, { add: { name: 'Work again', host: A } });
    await change(p1, { remove: { id: personal.id } });
    await gone(b, other.id);
    await change(p1, { remove: { id: work.id } });
    const heard = all(a);
    for (const word of [B, 'personal', 'Personal', 'Private life', personal.id, work.id, 'Work', other.id, other.seat])
      assert.ok(!heard.includes(word), word);
    // what it is sent has one shape, whatever else is saved
    const shapes = a.heard.map((line) => line.replace(/[A-Za-z0-9_-]{22,}/g, '…').replace(/\d{13}/, 'until'));
    assert.deepEqual([...new Set(shapes)].sort(), [
      'close 1000 checked',
      'close 1000 done',
      'close 1000 stopped',
      'connection … … …',
      'control … …',
      'create … … …',
      'end … …',
      'reseat … … …',
      'text {"confirm":until}',
    ]);
  });
});
