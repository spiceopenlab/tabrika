// An Allow from a device (0.22.0) as a browser profile takes it: the relay passes it on, and the profile decides it from
// what it holds itself. Every wrong one here is what a relay, a hub or a page could send, signed or not; each test names
// the rule that refuses it. The pairing that follows is test/device-listed.test.ts's, what the passkey's answer must be
// test/webauthn.test.ts's, and what the home page shows of all this test/home-allow-view.test.ts's.
import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it, mock } from 'node:test';
import { toBase64url } from '../extension/src/bytes.ts';
import { NONCES_MAX } from '../extension/src/device-grants.ts';
import type { PairGrant } from '../extension/src/protocol.ts';
import {
  A,
  ASK,
  B,
  CRM,
  channel,
  DOCS,
  FakeAgent,
  GRANT,
  HOUR,
  LINK,
  linkId,
  listed,
  type Other,
  Profile,
  phone,
  Rig,
} from './device-allow-rig.ts';
import { FakePasskey } from './fake-passkey.ts';
import { events, HOME, PAIR, settled } from './fake-worker.ts';
import { NOW } from './home-parts.ts';

const MINUTE = 60_000;
const refused = (why: string) => ({ taken: false, why });
const TAKEN = { taken: true };

beforeEach(() => {
  mock.timers.enable({ apis: ['setTimeout', 'Date'], now: NOW });
  mock.method(console, 'warn', () => {});
});
afterEach(() => {
  mock.timers.reset();
  mock.restoreAll();
});

describe('an Allow from a device', () => {
  it('starts the pairing the relay then lists, held to what the passkey signed, and saves the new agent (AT9)', async () => {
    const rig = await Rig.start();
    const opened = (await rig.opens()) as { key: string; sig: string; verdict: object; newAgents: boolean };
    assert.deepEqual([opened.verdict, opened.newAgents], [{ kind: 'unsaved' }, true]);
    assert.ok(opened.key !== '' && opened.sig !== '');
    assert.deepEqual(await rig.allows(), TAKEN);
    assert.deepEqual([rig.holds, rig.saved], [[], []], 'nothing before the relay recorded it');
    const until = new Date(rig.at + HOUR).toISOString();
    await rig.lists([await rig.item()]);
    assert.deepEqual(rig.holds, [{ id: LINK, sites: ASK.sites, until, writeAllowed: [CRM] }]);
    assert.deepEqual([rig.saved, rig.lost, rig.told], [['Research'], [], []]);
    assert.ok(events(rig.worker, 'grantHeld').some(({ id }) => id === LINK));
  });

  it('gives a known agent what the person kept, with no name and no switch', async () => {
    const rig = await Rig.start();
    await rig.opens();
    await rig.allows();
    await rig.lists([await rig.item()]);
    await rig.lists();
    await rig.profile.click({ kind: 'deviceNewAgents', hub: A.id, on: false });
    const link = linkId('m');
    const { verdict, newAgents } = (await rig.opens(link)) as { verdict: { kind: string }; newAgents: boolean };
    assert.deepEqual([verdict.kind, newAgents], ['saved', false]);
    const grant: PairGrant = { sites: [{ host: CRM, write: false }], forMs: 15 * MINUTE };
    assert.deepEqual(await rig.allows({ link, grant, name: undefined }), TAKEN);
    const [until, later] = [0, 500].map((ms) => new Date(rig.at + 15 * MINUTE + ms).toISOString());
    await rig.lists([await rig.item({ id: link, sites: grant.sites, until: later ?? '' })]);
    assert.deepEqual(rig.holds, [{ id: link, sites: grant.sites, until, writeAllowed: [] }]);
  });

  it('answers for no device this profile does not hold, nor one whose hub is off here', async () => {
    const rig = await Rig.start();
    await rig.opens();
    const nonce = await rig.nonce();
    const all: [string, Record<string, unknown>][] = [
      ['deviceEntered', {}],
      ['deviceNonce', { link: LINK }],
    ];
    const other = new FakePasskey();
    // the relay lists it, with its key: that gives this profile nothing to check an answer with
    rig.devices.push(listed(phone(2, other), { mine: true }));
    await rig.lists();
    for (const of of [
      { credential: other.credential },
      { hub: B.id },
      { hub: 'E'.repeat(22) },
      { credential: 'x' },
      { hub: undefined },
    ]) {
      for (const [op, more] of all)
        assert.match(((await rig.asks(op, { ...more, ...of })) as { error: string }).error, /holds no such device/);
      assert.ok('error' in ((await rig.opens(linkId('z'), of)) as object));
    }
    const by = { credential: other.credential };
    assert.ok('error' in (await rig.allows({ nonce, by: other, channel: by, passed: by })));
    // its devices are forgotten with it, and count for nothing even where that could not be written
    const { local } = (rig.worker.chrome as { storage: { local: { set(items: object): Promise<void> } } }).storage;
    const { set } = local;
    local.set = (items) => ('devices' in items ? Promise.reject(new Error('the disk is full')) : set(items));
    await rig.profile.click({ kind: 'homeHub', hub: A.id, on: false });
    assert.equal(rig.profile.held.length, 1);
    for (const [op, more] of all) assert.ok('error' in ((await rig.asks(op, more)) as object), `${op}, its hub off`);
    assert.ok('error' in ((await rig.opens()) as object));
    assert.ok('error' in (await rig.allows({ nonce: await freshNonce() })));
    assert.deepEqual(rig.worker.stored.session.deviceAllows, undefined);
  });

  it('takes no Allow whose text is of another device, hub, room, channel, link or agent, nor one that was altered', async () => {
    const rig = await Rig.start();
    await rig.opens();
    const wrong: Record<string, Other> = {
      "another device's passkey": { by: new FakePasskey() },
      "another device's name in the text": { channel: { credential: new FakePasskey().credential } },
      'another hub’s page': { channel: { host: B.host } },
      'another computer’s room': { channel: { room: toBase64url(new Uint8Array(16).fill(9)) } },
      'another relay': { channel: { key: toBase64url(new Uint8Array(32).fill(9)) } },
      'another channel': { passed: { h: channel(8) } },
      'no channel': { passed: { h: undefined } },
      'a link other than the one signed': { signed: { link: linkId('m') } },
      'another agent’s name': { signed: { agent: 'invoice-helper' } },
      'another agent’s key': { signed: { agentKey: await new FakeAgent().fingerprint } },
      'another browser’s number': { signed: { nonce: await freshNonce() } },
      'a site added': { signed: { grant: { ...GRANT, sites: [{ host: CRM, write: true }] } } },
      'more access than was signed': {
        signed: { grant: { sites: ASK.sites.map((site) => ({ ...site, write: false })), forMs: HOUR } },
      },
      'a longer time': { signed: { grant: { ...GRANT, forMs: 15 * MINUTE } } },
      'a tick nobody made': { signed: { grant: ASK } },
      'another name': { signed: { name: 'Halo' } },
      'an answer that is none': { passed: { assertion: { client: 'x', auth: 'x', sig: 'x' } } },
      'no answer': { passed: { assertion: undefined } },
      'nobody at the device': { answer: { flags: 0x01 } },
    };
    for (const [what, other] of Object.entries(wrong))
      assert.deepEqual(await rig.allows(other), refused('passkey'), what);
    assert.deepEqual(rig.worker.stored.session.deviceAllows, undefined, 'nothing was kept of any');
    assert.deepEqual(await rig.allows(), TAKEN, 'and the right one counts still');
  });

  it('keeps its own count of the passkey, and takes no answer from before it', async () => {
    const rig = await Rig.start();
    await rig.opens();
    rig.passkey.count = 7;
    assert.deepEqual(await rig.allows(), TAKEN);
    assert.equal(rig.profile.held[0]?.count, 7);
    for (const count of [7, 3, 0]) assert.deepEqual(await rig.allows({ answer: { count } }), refused('passkey'));
    const again = await rig.restarted();
    await again.opens();
    assert.deepEqual(await again.allows(), refused('passkey'), 'over a restart too');
    assert.deepEqual(await again.allows({ answer: { count: 8 } }), TAKEN);
    // two at once with one count: the second counted nothing on
    const link = linkId('m');
    await again.opens(link);
    const both = [LINK, link].map((each) => again.allows({ link: each, answer: { count: 9 } }));
    assert.deepEqual((await Promise.all(both)).map((each) => 'taken' in each && each.taken).sort(), [false, true]);
    // a wrong answer moves it nowhere
    await again.allows({ answer: { count: 90 }, signed: { name: 'Halo' } });
    assert.equal(again.profile.held[0]?.count, 9);
  });
});

describe('a number of this browser’s', () => {
  it('is good once: of two Allows with one, only the first counts, and one refused has spent it', async () => {
    const rig = await Rig.start();
    await rig.opens();
    const nonce = await rig.nonce();
    const both = await Promise.all([rig.allows({ nonce }), rig.allows({ nonce })]);
    assert.deepEqual(
      both.map((each) => JSON.stringify(each)).sort(),
      [refused('late'), TAKEN].map((each) => JSON.stringify(each)).sort(),
    );
    assert.deepEqual(await rig.allows({ nonce }), refused('late'));
    const spent = await rig.nonce();
    assert.deepEqual(await rig.allows({ nonce: spent, name: undefined }), refused('name'));
    assert.deepEqual(await rig.allows({ nonce: spent }), refused('late'));
  });

  it('is good for 2 minutes, for its own link and device, and 8 of them at most', async () => {
    const rig = await Rig.start();
    const [second, link] = [new FakePasskey(), linkId('m')];
    await rig.profile.wait(MINUTE); // the first device's word is said for a minute
    await rig.add(2, second);
    await rig.lists();
    await rig.opens();
    await rig.opens(link);
    const [early, late] = [await rig.nonce(), await rig.nonce()];
    await rig.profile.wait(2 * MINUTE - 1);
    assert.deepEqual(await rig.allows({ nonce: early }), TAKEN);
    await rig.profile.wait(1);
    assert.deepEqual(await rig.allows({ nonce: late }), refused('late'));
    assert.deepEqual(await rig.allows({ nonce: await freshNonce() }), refused('late'), 'one never given');
    assert.deepEqual(await rig.allows({ nonce: await rig.nonce(link) }), refused('late'), 'another link’s');
    const of = { credential: second.credential };
    assert.deepEqual(await rig.allows({ nonce: await rig.nonce(LINK, of) }), refused('late'), 'another device’s');
    const first = await rig.nonce();
    for (let more = 0; more < NONCES_MAX; more += 1) await rig.nonce();
    assert.deepEqual(await rig.allows({ nonce: first }), refused('late'), 'the oldest gave way');
  });

  it('is given only for a link that came through the hub of its device', async () => {
    const rig = await Rig.start();
    // the same passkey, held for another hub as well
    const { list } = rig.worker.stored.local.devices as { list: object[] };
    list.push({ ...list[0], hub: B.id, host: B.host });
    rig.devices.push(...rig.devices.map((device) => ({ ...device, hub: B.id })));
    const both = await rig.restarted();
    await both.opens();
    const through = async (hub: string) => (await both.asks('deviceNonce', { link: LINK, hub })) as { error?: string };
    assert.match((await through(B.id)).error ?? '', /checked no agent/);
    assert.equal((await through(A.id)).error, undefined);
  });

  it('is given only for a link whose agent this profile checked, and never for one that passes for a saved agent', async () => {
    const rig = await Rig.start();
    const asked = async (link = LINK) => ((await rig.asks('deviceNonce', { link })) as { error?: string }).error;
    assert.match((await asked()) ?? '', /checked no agent/);
    // an agent's signature over another value, or by another key
    const agent = new FakeAgent().proof(new Uint8Array(32));
    assert.match(((await rig.opens(LINK, { agent })) as { error: string }).error, /does not verify/);
    assert.match(((await rig.opens(LINK, { value: 'short' })) as { error: string }).error, /32 bytes/);
    assert.match((await asked()) ?? '', /checked no agent/);
    await rig.opens();
    await rig.allows();
    await rig.lists([await rig.item()]);
    const like = new FakeAgent('research-x');
    const link = linkId('m');
    const { verdict } = (await rig.opens(link, {}, like)) as { verdict: { kind: string } };
    assert.equal(verdict.kind, 'clash');
    assert.match((await asked(link)) ?? '', /checked no agent/, 'whatever the switch says');
  });
});

/** A number no browser of the test gave. */
async function freshNonce(): Promise<string> {
  const { newNonce } = await import('../extension/src/device-allow.ts');
  return newNonce();
}

describe('what an Allow from a device may give', () => {
  it('is on no site the link did not ask, though the passkey signed it', async () => {
    const rig = await Rig.start();
    await rig.opens();
    const wider: Record<string, PairGrant> = {
      'a site not asked': { sites: [...ASK.sites, { host: 'bank.example.com', write: false }], forMs: HOUR },
      'Change where it asked Read': { sites: [{ host: DOCS, write: true }], forMs: HOUR },
      'a length not on the page': { ...ASK, forMs: 2 * HOUR },
      'a tick on a site it only reads': { ...ASK, writeNow: [DOCS] },
      'no site at all': { sites: [], forMs: HOUR },
    };
    for (const [what, grant] of Object.entries(wider))
      assert.deepEqual(await rig.allows({ grant }), refused('grant'), what);
  });

  it('is as long as the person chose on the menu, longer than the link asked as on the computer, 7 days at most', async () => {
    for (const forMs of [15 * MINUTE, 8 * HOUR, 7 * 24 * HOUR]) {
      const rig = await Rig.start();
      await rig.opens();
      assert.deepEqual(await rig.allows({ grant: { ...ASK, forMs } }), TAKEN, `${forMs}`);
    }
    const rig = await Rig.start();
    await rig.opens();
    assert.deepEqual(await rig.allows({ grant: { ...ASK, forMs: 8 * 24 * HOUR } }), refused('grant'));
  });

  it('is what the link asked as this device first opened it: another ask of the same link is refused', async () => {
    const rig = await Rig.start();
    await rig.opens();
    const others: Record<string, Record<string, unknown>> = {
      'more access': { sites: ASK.sites.map((site) => ({ ...site, write: true })) },
      'another length': { forMs: 24 * HOUR },
      'another site': { sites: [...ASK.sites, { host: 'bank.example.com', write: true }] },
    };
    for (const [what, more] of Object.entries(others))
      assert.match(((await rig.opens(LINK, more)) as { error: string }).error, /another ask/, what);
    assert.match(
      ((await rig.opens(LINK, {}, new FakeAgent())) as { error: string }).error,
      /another ask/,
      'another key',
    );
    for (const more of [{ sites: [] }, { sites: 'all' }, { sites: [{ host: 'a b', write: true }] }, { forMs: 5 }])
      assert.match(((await rig.opens(linkId('m'), more)) as { error: string }).error, /asks nothing/);
    const wide = { ...ASK, sites: ASK.sites.map((site) => ({ ...site, write: true })) };
    assert.deepEqual(await rig.allows({ grant: wide }), refused('grant'));
    assert.ok('sig' in ((await rig.opens()) as object), 'the same ask again is no other');
  });

  it('names a new agent by a name that passes for no saved one, as it is kept, and a known one by none', async () => {
    const rig = await Rig.start();
    await rig.opens();
    await rig.allows();
    await rig.lists([await rig.item()]);
    const link = linkId('m');
    const other = new FakeAgent('printer-bot');
    const second = Object.assign(Object.create(rig) as Rig, { agent: other });
    await second.opens(link);
    for (const name of ['Rеsearch', 'research_', ' Printer', 'Printer​', '', undefined])
      assert.deepEqual(await second.allows({ link, name }), refused('name'), JSON.stringify(name));
    assert.deepEqual(await second.allows({ link, name: 'Printer' }), TAKEN);
    const known = linkId('n');
    await rig.opens(known);
    assert.deepEqual(await rig.allows({ link: known }), refused('name'), 'a known agent keeps its own');
  });
});

describe('what changed between the opening and the Allow', () => {
  it('the switch turned off, or never on: no new agent', async () => {
    const rig = await Rig.start({ newAgents: false });
    const { newAgents } = (await rig.opens()) as { newAgents: boolean };
    assert.equal(newAgents, false);
    assert.deepEqual(await rig.allows(), refused('changed'));
    assert.deepEqual(await rig.allows({ grant: { ...GRANT, forMs: 1 } }), refused('changed'), 'said before the rest');
    await rig.switchOn();
    const nonce = await rig.nonce();
    await rig.profile.click({ kind: 'deviceNewAgents', hub: A.id, on: false });
    assert.deepEqual(await rig.allows({ nonce }), refused('changed'));
    await rig.switchOn();
    assert.deepEqual(await rig.allows({ nonce }), refused('late'), 'what was refused stays so');
  });

  it('the agent forgotten, or another saved meanwhile that it could pass for', async () => {
    const rig = await Rig.start();
    await rig.opens();
    await rig.allows();
    await rig.lists([await rig.item()]);
    const link = linkId('m');
    await rig.opens(link);
    const nonce = await rig.nonce(link);
    const which = await rig.agent.fingerprint;
    assert.equal(await rig.profile.click({ kind: 'homeForget', what: 'key', which }), 'done');
    assert.deepEqual(rig.saved, []);
    assert.deepEqual(await rig.allows({ link, nonce, name: undefined }), refused('changed'));
    assert.deepEqual(await rig.allows({ link, nonce }), refused('changed'), 'nor as a new one, the switch being on');

    const [first, like] = [linkId('n'), linkId('o')];
    await rig.lists();
    await rig.opens(first);
    const copy = Object.assign(Object.create(rig) as Rig, { agent: new FakeAgent() });
    await copy.opens(like);
    const waits = await copy.nonce(like);
    await rig.allows({ link: first });
    await rig.lists([await rig.item({ id: first })]);
    assert.deepEqual(rig.saved, ['Research']);
    assert.deepEqual(await copy.allows({ link: like, nonce: waits, name: 'Other' }), refused('changed'));
  });

  it('the agent gone from this profile, or saved again since, whatever did it', async () => {
    const rig = await Rig.start();
    await rig.opens();
    await rig.allows();
    await rig.lists([await rig.item()]);
    const link = linkId('m');
    await rig.opens(link);
    const { local } = rig.worker.stored;
    const [saved] = local.knownAgents as { since: string }[];
    for (const knownAgents of [[], [{ ...saved, since: new Date(NOW - HOUR).toISOString() }]]) {
      Object.assign(local, { knownAgents });
      assert.deepEqual(await rig.allows({ link, name: undefined }), refused('changed'));
    }
    Object.assign(local, { knownAgents: [saved] });
    assert.deepEqual(await rig.allows({ link, name: undefined }), TAKEN);
  });

  it('the link refused in a tab, the device or its hub gone while the passkey’s answer was checked: what was signed counts no more', async () => {
    for (const [what, kind] of Object.entries({
      'the hub is off': 'homeHub',
      'the switch is off': 'deviceNewAgents',
      'the device is being removed': 'deviceRemove',
      'the link was refused on the computer': 'refused',
    })) {
      const rig = await Rig.start();
      await rig.opens();
      const nonce = await rig.nonce();
      const { verify } = crypto.subtle;
      // the change lands as the signature is checked, after everything before it was read
      const during = mock.method(crypto.subtle, 'verify', async (...args: Parameters<typeof verify>) => {
        const held = await verify.apply(crypto.subtle, args);
        const card = { op: 'pairPrompt', tabId: 40, link: LINK, agent: rig.agent.calls, state: kind };
        const done = kind === 'refused' ? rig.worker.relay(card) : rig.profile.click({ kind, ...rig.of, on: false });
        if (kind !== 'deviceRemove') await done;
        return held;
      });
      assert.deepEqual(await rig.allows({ nonce }), refused('changed'), what);
      during.mock.restore();
      assert.deepEqual(rig.worker.stored.session.deviceAllows, undefined, what);
    }
  });
});

describe('a worker the browser stopped in between', () => {
  it('allows nothing: the links it vouched for and its numbers went with it', async () => {
    const rig = await Rig.start();
    await rig.opens();
    const nonce = await rig.nonce();
    const stored = JSON.stringify(rig.worker.stored);
    assert.ok(!stored.includes(nonce), 'a number is written nowhere');
    const again = await rig.restarted();
    assert.match(((await again.asks('deviceNonce', { link: LINK })) as { error: string }).error, /checked no agent/);
    assert.deepEqual(await again.allows({ nonce }), refused('changed'));
    await again.opens();
    assert.deepEqual(await again.allows({ nonce }), refused('late'));
    await again.lists([await again.item()]);
    assert.deepEqual([again.holds, again.saved, again.lost], [[], [], [LINK]]);
  });

  it('holds the pairing to what was signed all the same, once it was taken', async () => {
    const rig = await Rig.start();
    await rig.opens();
    assert.deepEqual(await rig.allows({ grant: { ...GRANT, forMs: 15 * MINUTE } }), TAKEN);
    const [until, later] = [0, 900].map((ms) => new Date(rig.at + 15 * MINUTE + ms).toISOString());
    const again = await rig.restarted();
    await again.lists([await again.item({ until: later ?? '' })]);
    assert.deepEqual(again.holds, [{ id: LINK, sites: ASK.sites, until, writeAllowed: [CRM] }]);
    assert.deepEqual(again.saved, ['Research']);
  });

  it('the relay’s link closed: a number and a link of before it count no more', async () => {
    const rig = await Rig.start();
    await rig.opens();
    const [first, second] = [await rig.nonce(), await rig.nonce()];
    await rig.worker.closeLink();
    await rig.profile.wait(MINUTE);
    await rig.lists();
    assert.deepEqual(await rig.allows({ nonce: first }), refused('changed'));
    await rig.opens();
    assert.deepEqual(await rig.allows({ nonce: second }), refused('late'));
  });

  it('an Allow this browser cannot keep is not taken', async () => {
    const rig = await Rig.start();
    await rig.opens();
    const { session } = (rig.worker.chrome as { storage: { session: { set: unknown } } }).storage;
    const { set } = session;
    session.set = () => Promise.reject(new Error('the session is over'));
    assert.ok('error' in (await rig.allows()));
    session.set = set;
    await rig.lists([await rig.item()]);
    assert.deepEqual([rig.holds, rig.lost], [[], [LINK]]);
  });
});

describe('the switch for new agents', () => {
  const turn = (on: boolean, hub = A.id) => ({ kind: 'deviceNewAgents', hub, on });
  /** Switching it on asks the computer nothing, and does nothing. */
  async function isGone(profile: Profile, hub = A.id): Promise<void> {
    const before = profile.asked('newAgents').length;
    const pressed = profile.click(turn(true, hub));
    await settled();
    assert.equal(profile.asked('newAgents').length, before);
    assert.equal(await pressed, 'gone');
  }
  const shown = async ({ profile }: Rig): Promise<unknown> => (await profile.state()).devices?.newAgents;

  it('is off at first, and goes on only once the computer’s own check passed', async () => {
    const rig = await Rig.start({ newAgents: false });
    assert.deepEqual(await shown(rig), [{ hub: A.id, on: false }]);
    const pressed = rig.profile.click(turn(true));
    await rig.settles();
    assert.deepEqual(rig.profile.asked('newAgents').at(-1)?.change, { newAgents: { hub: A.id } });
    assert.deepEqual(await shown(rig), [{ hub: A.id, on: false, asking: true }]);
    assert.equal(await rig.profile.click(turn(true)), 'gone', 'a second click asks nothing');
    await rig.profile.answer('newAgents', { why: 'Your computer did not confirm it, so nothing was changed.' });
    assert.deepEqual(await pressed, { why: 'Your computer did not confirm it, so nothing was changed.' });
    assert.deepEqual(await shown(rig), [{ hub: A.id, on: false }]);
    await rig.switchOn();
    assert.deepEqual(await shown(await rig.restarted()), [{ hub: A.id, on: true }], 'kept over a restart');
  });

  it('goes off at once, with no check and with Tabrika away', async () => {
    const rig = await Rig.start();
    const asked = rig.profile.asked('newAgents').length;
    await rig.worker.closeLink();
    assert.equal(await rig.profile.click(turn(false)), 'done');
    assert.equal(rig.profile.asked('newAgents').length, asked, 'the computer is asked nothing');
    assert.equal(await rig.profile.click(turn(true)), 'down');
    await rig.profile.wait(MINUTE);
    await rig.lists();
    assert.deepEqual(await shown(rig), [{ hub: A.id, on: false }]);
  });

  it('is of one hub and one profile, only its home page turns it, and it goes with the hub or its last device', async () => {
    const rig = await Rig.start();
    const other = await Profile.start(rig.devices);
    await other.list(rig.devices, { relay: '0.22.0' });
    assert.equal((await other.state()).devices?.newAgents, undefined, 'the other profile holds no device');
    await isGone(other);
    await isGone(rig.profile, B.id); // no device of that hub is here
    const page = { id: 'tabrikaextensiontestid', url: PAIR, frameId: 0, tab: { id: 3 } };
    assert.ok(['dropped', null].includes((await rig.worker.ask(turn(false), page)) as null));
    assert.equal(await rig.worker.ask({ kind: 'deviceNewAgents', hub: A.id }, { ...page, url: HOME }), 'dropped');
    assert.deepEqual(await shown(rig), [{ hub: A.id, on: true }]);
    await rig.profile.click({ kind: 'homeHub', hub: A.id, on: false });
    await rig.profile.click({ kind: 'homeHub', hub: A.id, on: true });
    assert.equal(await shown(rig), undefined);

    const last = await Rig.start();
    const [device] = last.devices.splice(0);
    await last.lists();
    assert.ok(device !== undefined);
    await last.profile.wait(MINUTE);
    await last.add(1, last.passkey);
    await last.lists();
    assert.deepEqual(await shown(last), [{ hub: A.id, on: false }], 'a device added later starts with it off');
  });

  it('stays off when the hub was switched off while the computer asked, and with an older relay', async () => {
    const rig = await Rig.start({ newAgents: false });
    const pressed = rig.profile.click(turn(true));
    await rig.settles();
    await rig.profile.click({ kind: 'homeHub', hub: A.id, on: false });
    await rig.profile.answer('newAgents');
    assert.equal(await pressed, 'gone');
    const older = await Rig.start({ newAgents: false });
    await older.lists([], { relay: '0.21.0' });
    assert.equal(await shown(older), undefined);
    await isGone(older.profile);
  });
});

describe('how this browser is called on a device', () => {
  it('by the name the person typed, else by its product name, and never with its account', async () => {
    const rig = await Rig.start({ newAgents: false });
    const { name, newAgents } = (await rig.asks('deviceEntered')) as { name: string; newAgents: boolean };
    assert.equal(newAgents, false);
    assert.ok(name !== '' && !name.includes('ana') && !name.includes('@'), name);
    await rig.profile.click({ kind: 'homeName', name: 'Work laptop' });
    assert.deepEqual(await rig.asks('deviceEntered'), { name: 'Work laptop', newAgents: false });
  });
});
