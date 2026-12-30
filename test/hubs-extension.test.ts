// The hubs in the extension (0.20.0): who may switch one on or off in a browser profile, what a link of one that is off
// gets, what ends with a hub, the changes the home page asks, and one key for each hub. The relay's side is
// test/hubs.test.ts's; what the page shows of them is test/home-hubs.test.ts's.
import assert from 'node:assert/strict';
import { generateKeyPairSync, sign } from 'node:crypto';
import { afterEach, beforeEach, describe, it, mock } from 'node:test';
import type { HomeState } from '../extension/src/home.ts';
import {
  followHubs,
  hubHost,
  hubOn,
  hubsFrom,
  keptHubsIn,
  keyOf,
  keysPlan,
  LOCAL_HUB,
  OWN_KEY,
  OWN_KEY_FOR,
  wholeList,
} from '../extension/src/hubs.ts';
import { remoteLinkText } from '../extension/src/pairing.ts';
import type { Hub, PairingItem } from '../extension/src/protocol.ts';
import { AGENT_TAB, events, HOME, ID, OWN_TAB, PAIR, pass, settled, startWorker, type Worker } from './fake-worker.ts';
import { INVOICE, NOW, PAIRINGS, RESEARCH } from './home-parts.ts';

const hub = (letter: string, name: string, everyProfile = false): Hub => ({
  id: letter.repeat(22),
  name,
  host: `${letter.toLowerCase()}.example.net`,
  everyProfile,
});
const A = hub('A', 'Work', true);
const B = hub('B', 'Personal');
const LOCAL = 'L'.repeat(22);
/** One agent at work through each hub, and one on this computer. */
const AT_WORK: PairingItem[] = [
  { ...(PAIRINGS[0] as PairingItem), hub: A.id },
  { ...(PAIRINGS[1] as PairingItem), hub: B.id },
  { id: LOCAL, agent: 'local-bot', until: PAIRINGS[0]?.until ?? '' },
];

const CODE = 'c'.repeat(43);
const linkOf = (at: Hub, id = 'k'.repeat(22)): { id: string; url: string } => ({
  id,
  url: remoteLinkText({ id, code: CODE, agent: 'printer-bot', forMs: 3_600_000, sites: 'w:crm.example.com' }, at.host),
});

/** The person opens a link in a new tab of theirs: the browser is about to load it, then its address changes to the page
 * the extension sent the tab to, if it did. */
async function openLink(worker: Worker, url: string, id = 40): Promise<number> {
  worker.tabs.push({ id, groupId: -1, windowId: 1, url: 'about:blank' });
  worker.event('webNavigation.onBeforeNavigate').fire({ tabId: id, frameId: 0, url });
  await settled();
  const sent = worker.calls.findLast(({ name, args }) => name === 'tabs.update' && args[0] === id);
  const address = (sent?.args[1] as { url?: string } | undefined)?.url ?? url;
  worker.event('tabs.onUpdated').fire(id, { url: address }, {});
  await settled();
  return id;
}

const pairPage = (tab: number) => ({ id: ID, url: PAIR, frameId: 0, tab: { id: tab } });
const homeOf = async (worker: Worker): Promise<HomeState> => (await worker.ask({ kind: 'home' })) as HomeState;
const onHere = async (worker: Worker): Promise<Record<string, boolean>> =>
  Object.fromEntries((await homeOf(worker)).hubs.map(({ name, on }) => [name, on]));
const turn = (which: Hub, on: boolean) => ({ kind: 'homeHub', hub: which.id, on });

describe('the hubs of a browser profile', () => {
  it('a hub is on here as the person chose, else as its everyProfile says; a choice goes with its hub', () => {
    assert.deepEqual([hubOn(A, {}), hubOn(B, {})], [true, false]);
    assert.deepEqual([hubOn(A, { [A.id]: false }), hubOn(B, { [B.id]: true })], [false, true]);
    const kept = { list: [A, B], on: { [A.id]: false, [B.id]: true } };
    assert.deepEqual(followHubs(kept, [B], new Map()).on, { [B.id]: true });
    // an added hub is on here only at the address the person typed
    const C = hub('C', 'Third');
    assert.deepEqual(followHubs(kept, [A, C], new Map([[C.id, C.host]])).on, { [A.id]: false, [C.id]: true });
    assert.deepEqual(followHubs(kept, [A, C], new Map([[C.id, 'other.example.net']])).on, { [A.id]: false });
  });

  it('takes from a list, and from storage, only what is a hub or a choice', () => {
    const wrong = [
      null,
      'x',
      { ...A, id: '' },
      { ...A, id: 'a b' },
      { ...A, host: 'A.example.net' },
      { ...A, host: 'a.example.net/pair' },
      { ...A, host: '127.0.0.1' },
      { ...A, name: 3 },
    ];
    assert.deepEqual(hubsFrom([...wrong, A, { ...B, host: A.host }, { ...B, id: A.id }]), [A]);
    assert.deepEqual(hubsFrom('A'), []);
    // the relay's list counts whole or not at all
    assert.deepEqual(wholeList([A, B]), [A, B]);
    assert.deepEqual(wholeList([]), []);
    for (const each of wrong) assert.equal(wholeList([A, each]), undefined);
    assert.deepEqual(keptHubsIn({ list: [A], on: { [A.id]: 'yes', [B.id]: true, 'a b': true } }), {
      list: [A],
      on: { [B.id]: true },
    });
    assert.deepEqual(keptHubsIn(undefined), { list: [], on: {} });
  });

  it('reads an address as it is typed or pasted, and nothing that is none', () => {
    for (const typed of ['a.example.net', ' A.Example.net ', 'https://a.example.net/', 'a.example.net.'])
      assert.equal(hubHost(typed), A.host, typed);
    for (const typed of ['', 'work', 'http://a.example.net', 'a.example.net/pair/x', 'a.example.net:8443', '10.0.0.1'])
      assert.equal(hubHost(typed), undefined, typed);
  });

  it('the first key stays with the hub it was made for, and with no other', () => {
    const own = `${A.id} ${A.host}`;
    assert.equal(keyOf(A, undefined), OWN_KEY);
    assert.equal(keyOf(A, own), OWN_KEY);
    assert.notEqual(keyOf(B, undefined), OWN_KEY);
    const again = { ...hub('D', 'Work again', true), host: A.host };
    for (const other of [B, { ...B, everyProfile: true }, again, { ...A, host: B.host }])
      assert.notEqual(keyOf(other, own), OWN_KEY, other.name);
    assert.deepEqual(keysPlan([OWN_KEY], undefined, [B, A]), { drop: [], ownFor: own });
    assert.deepEqual(keysPlan([OWN_KEY, OWN_KEY_FOR, keyOf(B, own)], own, [B]), { drop: [OWN_KEY, OWN_KEY_FOR] });
    assert.deepEqual(keysPlan([OWN_KEY], undefined, []), { drop: [OWN_KEY] });
  });
});

describe('the background with hubs', () => {
  beforeEach(() => {
    mock.timers.enable({ apis: ['setTimeout', 'Date'], now: NOW });
    mock.method(console, 'warn', () => {});
  });
  afterEach(() => {
    mock.timers.reset();
    mock.restoreAll();
  });

  it('refuses a link of a hub that is off here, naming it, and nothing connects; where it is on, it pairs (AT5)', async () => {
    const p2 = await startWorker();
    await p2.list([], [A, B]);
    const link = linkOf(B);
    const tab = await openLink(p2, link.url);
    assert.deepEqual(events(p2, 'pairOpened'), [], 'the relay hears nothing of it, so the hub does not either');
    const shown = (await p2.ask({ kind: 'pairPrompt' }, pairPage(tab))) as Record<string, unknown>;
    assert.deepEqual(shown.hubOff, { name: 'Personal', host: B.host });
    assert.ok(!JSON.stringify([shown, p2.sent]).includes(CODE), "the link's code is kept nowhere");
    for (const message of [
      { kind: 'pairAnswer', allow: true },
      { kind: 'pairCode', typed: '123456' },
      { kind: 'pairDifferent' },
      { kind: 'pairCancel' },
    ])
      assert.equal(await p2.ask(message, pairPage(tab)), false, `${message.kind} answers nothing`);
    assert.deepEqual(events(p2, 'pairAnswer'), []);
    // the button opens the home page on that hub, in the person's tab at the home page
    assert.equal(await p2.ask({ kind: 'pairHub' }, pairPage(tab)), true);
    const front = p2.calls.findLast(({ name }) => name === 'tabs.update')?.args;
    assert.deepEqual(front, [OWN_TAB.id, { active: true, url: `${HOME}#hub=${B.id}` }]);

    const p1 = await startWorker();
    await p1.list([], [A, B]);
    assert.equal(await p1.ask(turn(B, true)), 'done');
    const same = await openLink(p1, link.url);
    const [opened, ...more] = events(p1, 'pairOpened');
    assert.deepEqual([opened?.tabId, opened?.id, more], [same, link.id, []]);
    assert.deepEqual(await onHere(p1), { Work: true, Personal: true });
  });

  it('a link that loaded before it could be swapped is refused too, and a host that is not saved is left alone', async () => {
    const worker = await startWorker();
    await worker.list([], [A, B]);
    worker.tabs.push({ id: 41, groupId: -1, windowId: 1, url: 'about:blank' });
    worker.event('tabs.onUpdated').fire(41, { url: linkOf(B).url }, {});
    await settled();
    const moved = worker.calls.filter(({ name }) => name === 'tabs.update').map(({ args }) => args);
    assert.deepEqual(moved, [[41, { url: PAIR }]]);
    const strange = linkOf(hub('E', 'Not saved')).url;
    await openLink(worker, strange, 42);
    assert.ok(!worker.calls.some(({ name, args }) => name === 'tabs.update' && args[0] === 42));
    assert.deepEqual(events(worker, 'pairOpened'), []);
  });

  it('only the home page of this profile switches a hub, or changes the list', async () => {
    const worker = await startWorker();
    await worker.list(AT_WORK, [A, B]);
    const before = worker.sent.length;
    const page = { id: ID, url: HOME, frameId: 0, tab: OWN_TAB };
    const asked = [
      turn(B, true),
      turn(A, false),
      { kind: 'hubAdd', name: 'x', host: 'x.example.net' },
      { kind: 'hubRemove', hub: A.id },
    ];
    for (const [who, sender] of Object.entries({
      'a web page': { ...page, url: 'https://crm.example.com/' },
      'a web page that names ours': { ...page, url: `https://crm.example.com/#${HOME}` },
      'a frame': { ...page, frameId: 2 },
      'another page of ours': { ...page, url: PAIR },
      "an agent's tab": { ...page, tab: AGENT_TAB },
      'another extension': { ...page, id: 'another' },
    }))
      for (const message of asked) {
        const answer = await worker.ask(message, sender);
        assert.ok(answer === 'dropped' || answer === null, `${who}: ${message.kind}`);
      }
    // nor does the relay, whatever it sends
    await worker.request({ op: 'homeHub', hub: B.id, on: true });
    await worker.request({ op: 'hubChanged', ask: 'made up', hub: B.id });
    assert.deepEqual(await onHere(worker), { Work: true, Personal: false });
    assert.ok(!worker.sent.slice(before).some(({ event }) => event !== undefined));
    // a message that is not whole is dropped
    for (const message of [
      { kind: 'homeHub', hub: B.id },
      { kind: 'homeHub', on: true },
      { kind: 'hubAdd', name: 'x' },
    ])
      assert.equal(await worker.ask(message, page), 'dropped');
    assert.equal(await worker.ask(turn(hub('E', 'Gone'), true)), 'gone');
  });

  it('This computer is no hub of the list: a message with its id moves its own switch, and nothing else (0.31.0)', async () => {
    const worker = await startWorker();
    await worker.list(AT_WORK, [A, B]);
    const before = [worker.sent.length, structuredClone(worker.stored.local.hubs)] as const;
    for (const message of [
      { kind: 'hubRename', hub: LOCAL_HUB, name: 'Mine' },
      { kind: 'hubRemove', hub: LOCAL_HUB },
      { kind: 'deviceInvite', hub: LOCAL_HUB },
      { kind: 'deviceNewAgents', hub: LOCAL_HUB, on: true },
    ])
      assert.equal(await worker.ask(message), 'gone', message.kind);
    assert.deepEqual(
      [worker.sent.length, worker.stored.local.hubs, worker.stored.local.localEvery],
      [...before, undefined],
    );
    for (const on of [true, false]) {
      assert.equal(await worker.ask({ kind: 'homeHub', hub: LOCAL_HUB, on }), 'done');
      assert.deepEqual([worker.stored.local.localEvery, worker.stored.local.hubs], [on, before[1]]);
      assert.deepEqual(await onHere(worker), { Work: true, Personal: false }, 'the others stay as they were');
    }
    // the relay hears the switch alone: no pairing ends with it, and its id is never sent
    assert.deepEqual(
      worker.sent.slice(before[0]).filter(({ event }) => event !== undefined),
      [
        { event: 'localEvery', on: true, tabs: true },
        { event: 'localEvery', on: false },
      ],
    );
    // a relay that lists one under its id is not believed
    await worker.request({ op: 'pairings', port: 9333, list: [], hubs: [A, { ...B, id: LOCAL_HUB }] });
    const { hubs, unread } = await homeOf(worker);
    assert.deepEqual([hubs, unread, worker.stored.local.localEvery], [[], true, false]);
  });

  it("switching a hub off ends its pairings here as Stop does, and leaves the other hubs' and this computer's", async () => {
    const worker = await startWorker({ local: { hubs: { list: [A, B], on: { [B.id]: true } } } });
    await worker.list(AT_WORK, [A, B]);
    assert.equal(worker.badge(), '•');
    assert.equal(await worker.ask(turn(B, false)), 'done');
    assert.deepEqual(events(worker, 'pairEnd'), [{ event: 'pairEnd', id: INVOICE }]);
    assert.equal(await worker.ask(turn(B, false)), 'gone', 'it is off already');
    // Stop all stops the others, whatever each came through
    await worker.list(
      AT_WORK.filter(({ id }) => id !== INVOICE),
      [A, B],
    );
    assert.equal(await worker.ask({ kind: 'homeStopAll' }), 'done');
    assert.deepEqual(
      events(worker, 'pairEnd').map(({ id }) => id),
      [INVOICE, LOCAL, RESEARCH],
    );
  });

  it('a hub switched off with its link open: the link is refused, the page says so, and nothing on it answers', async () => {
    const worker = await startWorker({ local: { hubs: { list: [A, B], on: { [B.id]: true } } } });
    await worker.list([], [A, B]);
    const link = linkOf(B);
    const other = linkOf(A, 'm'.repeat(22));
    const tab = await openLink(worker, link.url);
    const kept = await openLink(worker, other.url, 43);
    const prompt = { op: 'pairPrompt', agent: 'printer-bot', host: B.host, askedForMs: 3_600_000 };
    const sites = [{ host: 'crm.example.com', write: true }];
    await worker.request({ ...prompt, tabId: tab, link: link.id, state: 'waiting-agent', sites });
    await worker.request({ ...prompt, tabId: kept, link: other.id, state: 'waiting-agent', sites });
    assert.equal(await worker.ask(turn(B, false)), 'done');
    assert.deepEqual(events(worker, 'pairAnswer'), [{ event: 'pairAnswer', id: link.id, code: CODE, allow: false }]);
    // the relay's words for that link come too late to put its card back
    await worker.request({ ...prompt, tabId: tab, link: link.id, state: 'new', sites, card: { calls: 'printer-bot' } });
    const shown = async (at: number) => (await worker.ask({ kind: 'pairPrompt' }, pairPage(at))) as { state: string };
    assert.deepEqual(await shown(tab), {
      tabId: tab,
      link: '',
      state: 'unknown',
      hubOff: { name: 'Personal', host: B.host },
    });
    assert.equal(await worker.ask({ kind: 'pairAnswer', allow: true }, pairPage(tab)), false);
    assert.equal((await shown(kept)).state, 'waiting-agent', "the other hub's link waits on");
    // an Allow that crossed the switch made a pairing: it ends with the relay's next list
    await worker.list([{ ...(AT_WORK[1] as PairingItem) }], [A, B]);
    assert.deepEqual(events(worker, 'pairEnd'), [{ event: 'pairEnd', id: INVOICE }]);
  });

  it('two profiles choose apart; a choice outlives the relay, and goes only with its hub', async () => {
    const one = await startWorker();
    await one.list([], [A, B]);
    await one.ask(turn(A, false));
    await one.ask(turn(B, true));
    const two = await startWorker();
    await two.list([], [A, B]);
    assert.deepEqual(await onHere(two), { Work: true, Personal: false });

    // the first profile again, its worker started anew: the relay is away, then lists again
    const again = await startWorker({ local: structuredClone(one.stored.local) });
    assert.deepEqual(await onHere(again), { Work: false, Personal: true }, 'as last known');
    await again.list([], [A, B]);
    await again.closeLink();
    assert.deepEqual(await onHere(again), { Work: false, Personal: true });
    assert.equal(await again.ask(turn(A, true)), 'done', 'the switch is of this browser alone');
    await again.ask(turn(A, false));
    // a relay that names no hub, older or unable to read them, changes no choice
    await pass(2_000);
    await again.list([]);
    await again.list([], undefined, A.host);
    await again.list([], [A, B]);
    assert.deepEqual(await onHere(again), { Work: false, Personal: true });
    // a list that shrank, then grew back with the same hub: its choice went with it
    await again.list([], [A]);
    await again.list([], [A, B]);
    assert.deepEqual(await onHere(again), { Work: false, Personal: false });
  });

  it('a list the relay could not read, or that is not all hubs, takes no link and loses nothing kept here', async () => {
    const worker = await startWorker();
    await worker.list([], [A, B]);
    await worker.ask(turn(A, false));
    await worker.ask(turn(B, true));
    const list = { op: 'pairings', port: 9333, list: [] };
    for (const [at, unread] of [{ hubsUnread: true }, { hubs: [A, { ...B, host: 'B/x' }] }].entries()) {
      await worker.request({ ...list, ...unread });
      const given = await homeOf(worker);
      assert.deepEqual([given.hubs, given.unread, given.older], [[], true, undefined]);
      const before = events(worker, 'pairOpened').length;
      await openLink(worker, linkOf(B, String(at).repeat(22)).url, 60 + at);
      assert.equal(events(worker, 'pairOpened').length, before);
      assert.equal(await worker.ask({ kind: 'hubAdd', name: 'x', host: 'c.example.net' }), 'gone');
      await worker.list([], [A, B]);
      assert.deepEqual(await onHere(worker), { Work: false, Personal: true });
    }
  });

  it('a hub added from this page is on here, even when the page was closed; a failure says why', async () => {
    const worker = await startWorker();
    await worker.list([], [A]);
    const adding = worker.ask({ kind: 'hubAdd', name: 'Personal', host: `https://${B.host}/` });
    await settled();
    const [asked] = events(worker, 'hubChange');
    assert.deepEqual(asked?.change, { add: { name: 'Personal', host: B.host } });
    assert.ok(!JSON.stringify(asked).includes(A.host) && !JSON.stringify(asked).includes(A.id), 'no other hub in it');
    // a Stop does not wait for it
    await worker.list(AT_WORK.slice(0, 1), [A]);
    assert.equal(await worker.ask({ kind: 'homeStop', pairing: RESEARCH }), 'done');
    // the relay lists it, then answers, whether or not anyone still waits
    await worker.list([], [A, B]);
    assert.deepEqual(await onHere(worker), { Work: true, Personal: true });
    await worker.request({ op: 'hubChanged', ask: asked?.ask, hub: B.id });
    assert.equal(await adding, 'done');

    const failing = worker.ask({ kind: 'hubAdd', name: 'Third', host: 'c.example.net' });
    await settled();
    const ask = events(worker, 'hubChange').at(-1)?.ask;
    await worker.request({ op: 'hubChanged', ask: 'another', why: 'not yours' });
    await worker.request({ op: 'hubChanged', ask, why: 'c.example.net did not answer.‮\n' });
    assert.deepEqual(await failing, { why: 'c.example.net did not answer.' });
    // the relay stopped under a change: the page is told, and a rename goes by the id
    const renaming = worker.ask({ kind: 'hubRename', hub: B.id, name: 'Home' });
    await settled();
    assert.deepEqual(events(worker, 'hubChange').at(-1)?.change, { rename: { id: B.id, name: 'Home' } });
    await worker.closeLink();
    assert.match(((await renaming) as { why: string }).why, /stopped before it answered/);
    assert.equal(await worker.ask({ kind: 'hubRemove', hub: B.id }), 'down');
  });

  it('a relay that never answers a change lets the page go on after a minute', async () => {
    const worker = await startWorker();
    await worker.list([], [A]);
    const adding = worker.ask({ kind: 'hubRemove', hub: A.id });
    await settled();
    await pass(60_000);
    assert.match(((await adding) as { why: string }).why, /did not answer/);
  });

  it('an older relay: one hub, on, whose links open; none of its list can be changed', async () => {
    const worker = await startWorker();
    const remote = { ...(PAIRINGS[0] as PairingItem), fingerprint: 'p'.repeat(43) };
    await worker.list([remote, AT_WORK[2] as PairingItem], undefined, A.host);
    const given = await homeOf(worker);
    assert.deepEqual(given.hubs, [{ id: '', name: A.host, host: A.host, on: true }]);
    assert.equal(given.older, true);
    assert.deepEqual(
      Object.fromEntries(given.working.map((each) => [each.agent, each.kind === 'paired' && each.hub])),
      { 'research-bot': '', 'local-bot': undefined },
      'the remote agent under it, the other on this computer',
    );
    await openLink(worker, linkOf(A).url);
    assert.equal(events(worker, 'pairOpened').length, 1);
    for (const message of [
      { kind: 'homeHub', hub: '', on: false },
      { kind: 'hubAdd', name: 'x', host: B.host },
      { kind: 'hubRename', hub: '', name: 'x' },
      { kind: 'hubRemove', hub: '' },
    ])
      assert.equal(await worker.ask(message), 'gone', message.kind);
    assert.deepEqual(events(worker, 'hubChange'), []);
  });

  it('an older relay takes no link of the hub the person switched off here', async () => {
    const worker = await startWorker();
    await worker.list([], [A, B]);
    await worker.ask(turn(A, false));
    await worker.list([], undefined, A.host);
    assert.deepEqual(await onHere(worker), { [A.host]: false });
    await openLink(worker, linkOf(A).url);
    assert.deepEqual(events(worker, 'pairOpened'), []);
  });

  describe('one key for each hub', () => {
    const VALUE = Buffer.alloc(32, 7);
    const agent = generateKeyPairSync('ec', { namedCurve: 'P-256' });
    const proof = {
      key: agent.publicKey.export({ type: 'spki', format: 'der' }).toString('base64url'),
      sig: sign('sha256', Buffer.concat([Buffer.from('tabrika-keys/1agent'), VALUE]), {
        key: agent.privateKey,
        dsaEncoding: 'ieee-p1363',
      }).toString('base64url'),
    };
    let links = 0;
    /** The key this profile shows an agent of a hub: the person opens its link, and the relay asks for the signature. */
    async function keyShown(worker: Worker, at: Hub): Promise<string> {
      links += 1;
      const link = linkOf(at, String(links).padStart(22, 'k'));
      await openLink(worker, link.url, 100 + links);
      const signed = await signing(worker, link.id);
      assert.ok('key' in signed, JSON.stringify(signed));
      return signed.key;
    }
    const signing = (worker: Worker, link: string) =>
      worker.request({
        op: 'signExporter',
        link,
        value: VALUE.toString('base64url'),
        agent: proof,
        calls: 'printer-bot',
      }) as Promise<{ key: string } | { error: string }>;
    const both = { local: { hubs: { list: [A, B], on: { [B.id]: true } } } };

    it('no two hubs see the same key, and the first one sees the key made before 0.20.0', async () => {
      // the key a worker of 0.19.0 left: one for the profile
      const old = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign', 'verify']);
      const spki = Buffer.from(await crypto.subtle.exportKey('spki', old.publicKey)).toString('base64url');
      const worker = await startWorker({ ...both, keys: new Map([[OWN_KEY, old]]) });
      await worker.list([], [B, A]);
      const [first, second] = [await keyShown(worker, A), await keyShown(worker, B)];
      assert.equal(first, spki, 'the agents known before stay known');
      assert.notEqual(second, first);
      assert.deepEqual([await keyShown(worker, A), await keyShown(worker, B)], [first, second], 'the same each time');
      // and in the worker that comes after it
      const again = await startWorker({ ...both, keys: worker.keys });
      await again.list([], [A, B]);
      assert.deepEqual([await keyShown(again, B), await keyShown(again, A)], [second, first]);
    });

    it('a hub that was removed has no key left, and starts with a new one when it is added again', async () => {
      const worker = await startWorker(both);
      await worker.list([], [A, B]);
      const [first, second] = [await keyShown(worker, A), await keyShown(worker, B)];
      await worker.list([], [A]);
      assert.deepEqual([...worker.keys.keys()].sort(), [OWN_KEY, OWN_KEY_FOR]);
      const back = { ...hub('F', 'Personal'), host: B.host };
      await worker.list([], [A, back]);
      await worker.ask(turn(back, true));
      const third = await keyShown(worker, back);
      assert.ok(third !== first && third !== second);
      // the first hub's too, though its key was the one made before 0.20.0
      await worker.list([], [back]);
      assert.ok(!worker.keys.has(OWN_KEY));
      const anew = { ...hub('G', 'Work', true), host: A.host };
      await worker.list([], [back, anew]);
      assert.ok(![first, second, third].includes(await keyShown(worker, anew)));
      // a relay that names no hub drops none, nor does a list that is not all hubs, or that it could not read
      const kept = [...worker.keys.keys()];
      await worker.list([]);
      await worker.list([], [back, { ...anew, host: 'not a host' }]);
      await worker.request({ op: 'pairings', port: 9333, list: [], hubsUnread: true });
      assert.deepEqual([...worker.keys.keys()], kept);
    });

    it("no other hub's key is shown for a link the person did not open here, or whose hub is off or gone", async () => {
      const worker = await startWorker();
      await worker.list([], [A, B]);
      const off = linkOf(B, 'x'.repeat(22));
      await openLink(worker, off.url, 90);
      for (const link of [off.id, 'never-opened'])
        assert.match(((await signing(worker, link)) as { error: string }).error, /no card of this profile/);
      const open = linkOf(A, 'y'.repeat(22));
      await openLink(worker, open.url, 91);
      // the relay swaps the hosts of the two hubs, then drops the first: the link's own host decides
      await worker.list(
        [],
        [
          { ...A, host: B.host },
          { ...B, host: A.host },
        ],
      );
      assert.match(((await signing(worker, open.id)) as { error: string }).error, /off here/);
      await worker.list([], [B]);
      assert.match(((await signing(worker, open.id)) as { error: string }).error, /off here/);
      assert.equal(worker.keys.size, 0, 'and no key was made for it');
    });

    it('an agent is saved with the hub its first link came through, and known through any', async () => {
      const worker = await startWorker(both);
      await worker.list([], [A, B]);
      const allowed = async (at: Hub, id: string, state: string, name?: string): Promise<void> => {
        const link = linkOf(at, id.repeat(22));
        const tab = await openLink(worker, link.url, id.charCodeAt(0));
        const signed = (await signing(worker, link.id)) as { verdict?: { kind: string } };
        assert.equal(signed.verdict?.kind, state === 'known' ? 'saved' : 'unsaved');
        const card = { calls: 'printer-bot', ...(state === 'new' ? { matched: true } : { name: 'Printer' }) };
        const sites = [{ host: 'crm.example.com', write: true }];
        const prompt = { op: 'pairPrompt', tabId: tab, link: link.id, agent: 'printer-bot', sites, card };
        await worker.request({ ...prompt, state, askedForMs: 3_600_000 });
        const answer = { grant: { sites, forMs: 3_600_000 }, typed: '123456', name };
        assert.equal(await worker.ask({ kind: 'pairAnswer', allow: true, ...answer }, pairPage(tab)), true);
        await worker.request({ ...prompt, state: 'allowed' });
      };
      await allowed(B, 'n', 'new', 'Printer');
      await allowed(A, 'o', 'known');
      const { known } = await homeOf(worker);
      assert.deepEqual(
        known.map((each) => each.kind === 'key' && [each.name, each.hub]),
        [['Printer', B.id]],
      );
      // its hub is gone: it shows under the first
      await worker.list([], [A]);
      const [left] = (await homeOf(worker)).known;
      assert.equal(left?.kind === 'key' && left.hub, A.id);
    });
  });
});
