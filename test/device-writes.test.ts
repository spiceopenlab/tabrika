// An agent's first change on a site, answered on the device whose passkey allowed that agent (0.23.0), as a browser
// profile takes it: it says itself what that device may answer, and decides each answer from what it holds itself. Every
// wrong one here is what a relay, a hub or a page could send; each test names the rule that refuses it. The Allow of the
// agent is test/device-grants.test.ts's, the question on the computer test/home.test.ts's.
import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it, mock } from 'node:test';
import { toBase64url } from '../extension/src/bytes.ts';
import { newNonce } from '../extension/src/device-allow.ts';
import { ASKS_MAX, NUMBERS_EACH } from '../extension/src/device-grants.ts';
import { writeNoticeId } from '../extension/src/grant-rules.ts';
import type { HomeState } from '../extension/src/home.ts';
import type { Site } from '../extension/src/protocol.ts';
import { A, B, CRM, channel, DOCS, LINK, linkId, Rig } from './device-allow-rig.ts';
import { MAIL, type OtherWrite, Working } from './device-writes-rig.ts';
import { FakePasskey } from './fake-passkey.ts';
import { events, settled } from './fake-worker.ts';
import { NOW } from './home-parts.ts';

const MINUTE = 60_000;
const refused = (why: string) => ({ taken: false, why });
const TAKEN = { taken: true };
const CHECKED = { osCheck: { on: true, available: true } };
const ALLOWED = [{ pairing: LINK, site: CRM, allow: true }];
const REFUSED = [{ pairing: LINK, site: CRM, allow: false, reason: 'refused' }];
/** The same of a device's answer, which the browser says it was. */
const ofDevice = (answers: readonly object[]): object[] => answers.map((each) => ({ ...each, device: true }));

beforeEach(() => {
  mock.timers.enable({ apis: ['setTimeout', 'Date'], now: NOW });
  mock.method(console, 'warn', () => {});
});
afterEach(() => {
  mock.timers.reset();
  mock.restoreAll();
});

const sitesOf = (writes: { site: string }[]): string[] => writes.map(({ site }) => site);
/** What the relay asked its computer about. */
const confirms = ({ worker }: Working) => events(worker, 'firstWriteConfirm').length;

describe('the device a pairing is kept with', () => {
  it('is the one whose Allow this profile took, over a restart of the worker and of the browser', async () => {
    const working = await Working.start();
    const { rig } = working;
    const device = { hub: A.id, credential: rig.passkey.credential };
    assert.deepEqual(working.kept.device, device);
    await working.tries();
    for (const browser of [false, true]) {
      const again = new Working(await rig.restarted([await working.item()], { browser }));
      assert.deepEqual(again.kept.device, device);
      assert.deepEqual(sitesOf(await again.writes()), [CRM]);
      assert.deepEqual(await again.allows(), TAKEN);
      assert.deepEqual(again.kept.writeAllowed, [CRM]);
    }
  });

  it('is never the one the relay names: a list that lies about it, or names none, moves no question', async () => {
    const also = new FakePasskey();
    const rig = await Rig.start();
    await rig.opens();
    assert.deepEqual(await rig.allows(), TAKEN);
    const { device: _, ...unnamed } = await rig.item();
    await rig.lists([unnamed]);
    assert.deepEqual(new Working(rig).kept.device, rig.of, 'a pairing whose device the list leaves out from the start');

    const working = await Working.start({ also });
    await working.tries();
    const lies = await working.item({ device: { credential: also.credential, name: 'iPhone' } });
    await working.rig.lists([lies]);
    const of = { credential: also.credential };
    assert.deepEqual(await working.writes(of), []);
    assert.deepEqual(await working.keeps(CRM, of), refused('changed'));
    assert.deepEqual(sitesOf(await working.writes()), [CRM]);
    const { device: __, ...silent } = lies;
    await working.rig.lists([silent]);
    assert.deepEqual(sitesOf(await working.writes()), [CRM]);
  });

  it('is none for an agent allowed on the computer, or held since before: no device is asked, and none may answer', async () => {
    const rig = await Rig.start();
    const { tab } = await rig.opensInTab(LINK, `w:${CRM},r:${DOCS},w:${MAIL}`);
    assert.equal(await rig.allowsInTab(tab, 'Research'), true);
    const working = new Working(rig);
    rig.worker.tabs.push({ id: 7, groupId: 5, windowId: 1, url: `https://${CRM}/` });
    const { device, ...item } = await working.item();
    await rig.lists([item]);
    await working.tries();
    // the relay names a device now, which this profile holds
    await rig.lists([{ ...item, ...(device === undefined ? {} : { device }) }]);
    assert.ok(!('device' in working.kept));
    assert.deepEqual(await working.writes(), []);
    const nonce = newNonce();
    assert.deepEqual(await working.allows({ nonce }), refused('changed'));
    assert.deepEqual(await working.keeps(), refused('changed'));
    assert.deepEqual([working.asks, working.answers], [[CRM], []]);

    // one its iPhone allowed under an extension that kept no device yet: what was signed is still in the session
    const older = await Working.start();
    await older.tries();
    delete older.kept.device;
    const updated = new Working(await older.rig.restarted([await older.item()]));
    assert.deepEqual([updated.asks, updated.kept.device], [[CRM], undefined]);
    assert.deepEqual([await updated.writes(), await updated.keeps()], [[], refused('changed')]);
  });
});

describe('what a device may answer', () => {
  it('is each open ask of the pairings it allowed here, each with a number of its own, new every time', async () => {
    const also = new FakePasskey();
    const working = await Working.start({ also });
    assert.deepEqual(await working.writes(), []);
    await working.tries();
    await working.rig.profile.wait(MINUTE);
    const other = await working.second(also);
    await working.tries(MAIL);
    await other.tries();
    const until = working.kept.writeAsks.map(({ at }) => new Date(at + 5 * MINUTE).toISOString());
    const [first, second] = [await working.writes(), await working.writes()];
    assert.deepEqual(
      first.map(({ nonce: _, ...write }) => write),
      [
        { pairing: LINK, site: CRM, until: until[0] },
        { pairing: LINK, site: MAIL, until: until[1] },
      ],
    );
    const nonces = [...first, ...second].map(({ nonce }) => nonce);
    assert.equal(new Set(nonces).size, 4);
    assert.deepEqual(
      (await other.writes()).map(({ pairing, site }) => [pairing, site]),
      [[other.link, CRM]],
      'the other device has its own alone',
    );
  });

  it('is nothing for a device this profile does not hold, nor one whose hub is off here', async () => {
    const working = await Working.start();
    await working.tries();
    const { rig } = working;
    for (const other of [{ credential: new FakePasskey().credential }, { hub: B.id }, { hub: undefined }]) {
      assert.match(((await rig.asks('deviceWrites', other)) as { error: string }).error, /holds no such device/);
      assert.match(((await working.keeps(CRM, other)) as { error: string }).error, /holds no such device/);
    }
    const nonce = await working.nonce();
    await rig.profile.click({ kind: 'homeHub', hub: A.id, on: false });
    assert.ok('error' in ((await rig.asks('deviceWrites')) as object));
    assert.ok('error' in (await working.allows({ nonce })));
    assert.deepEqual(working.answers, []);
  });

  it('leaves out an ask whose Allow waits for the relay or the computer, and has it again when that came to nothing', async () => {
    const working = await Working.start();
    await working.tries();
    const { rig, worker } = working;
    const card = await working.card();
    assert.equal(await card.answers(true), true);
    assert.equal((await card.reads()).state, 'holding');
    assert.deepEqual(await working.writes(), []);
    const said = (result: string) => worker.request({ op: 'firstWriteConfirmed', pairing: LINK, site: CRM, result });
    await said('unavailable');
    assert.deepEqual(sitesOf(await working.writes()), [CRM]);

    const list = [await working.item()];
    await rig.lists(list, CHECKED);
    await rig.lists(list, {}); // the check is off: the card asks again
    await rig.lists(list, CHECKED);
    assert.equal(await card.answers(true), true);
    assert.equal((await card.reads()).state, 'confirming');
    assert.deepEqual(await working.writes(), []);
    // the relay asks what is open right after it said how the computer answered, which waits its turn here
    const release = await working.busy(MAIL);
    const [no, writes] = [said('failed'), working.writes()];
    await settled();
    release();
    assert.deepEqual([await no, sitesOf(await writes)], [null, [CRM, MAIL]]);
    assert.equal((await card.reads()).state, 'failed');
    assert.deepEqual(await working.allows(), TAKEN);
    assert.equal((await card.reads()).by, 'iPhone', 'the card that said no says what followed');
  });

  it('is nothing once the ask was answered, its 5 minutes passed or its pairing ended', async () => {
    const working = await Working.start();
    await working.tries();
    await working.tries(MAIL);
    const nonce = await working.nonce(MAIL);
    assert.equal(await (await working.card()).answers(false), true);
    assert.deepEqual(sitesOf(await working.writes()), [MAIL]);
    // its wait has not rung yet
    await working.rig.profile.wait(5 * MINUTE);
    assert.deepEqual(working.asks, [MAIL]);
    assert.deepEqual(await working.writes(), []);
    assert.deepEqual(await working.keeps(MAIL), refused('changed'));
    assert.deepEqual(await working.allows({ site: MAIL, nonce }), refused('changed'));

    const short = await Working.start();
    await short.rig.profile.wait(57 * MINUTE);
    await short.tries();
    assert.equal((await short.writes())[0]?.until, new Date(short.rig.at + 60 * MINUTE).toISOString());
    await short.rig.profile.wait(3 * MINUTE);
    assert.deepEqual(await short.writes(), []);
    assert.deepEqual(await short.keeps(), refused('changed'));
  });

  it('is as many as there are numbers, those that end first, and each of them counts', async () => {
    const hosts = Array.from({ length: ASKS_MAX + 1 }, (_, at) => `s${at}.example.com`);
    const sites = hosts.map((host): Site => ({ host, write: true }));
    const working = await Working.start({ sites });
    for (const host of hosts) {
      await working.tries(host);
      await working.rig.profile.wait(1_000);
    }
    const writes = await working.writes();
    assert.deepEqual(sitesOf(writes), hosts.slice(0, ASKS_MAX));
    for (const { site, nonce } of writes) assert.deepEqual(await working.allows({ site, nonce }), TAKEN, site);
    assert.deepEqual(sitesOf(await working.writes()), hosts.slice(ASKS_MAX));
  });

  it('keeps the number the person is signing while others are drawn, those of another ask above all', async () => {
    const working = await Working.start();
    await working.tries();
    await working.tries(MAIL);
    const [signing, first] = [await working.nonce(), await working.nonce(MAIL)];
    // each list draws one for each ask: as many as are kept, with the two of the line above
    for (let more = 0; more < NUMBERS_EACH - 2; more += 1) await working.writes();
    assert.deepEqual(await working.allows({ nonce: signing }), TAKEN);
    for (let more = 0; more < 2; more += 1) await working.writes();
    assert.deepEqual(await working.allows({ site: MAIL, nonce: first }), refused('late'), 'too many since');
    assert.deepEqual(await working.allows({ site: MAIL }), TAKEN);
  });
});

describe('an Allow of a first change from a device', () => {
  it('lifts that site alone, once, tells the relay, and asks the computer nothing', async () => {
    const working = await Working.start();
    const { rig, worker } = working;
    await rig.lists([await working.item()], CHECKED);
    await working.tries();
    await working.tries(MAIL);
    const card = await working.card();
    worker.calls.length = 0;
    assert.deepEqual((await working.read()).sort(), [CRM, DOCS, MAIL]);
    const nonce = await working.nonce();
    assert.deepEqual(await working.allows({ nonce }), TAKEN);
    assert.deepEqual((await working.read()).sort(), [DOCS, MAIL], 'the Read rules left that site alone');
    assert.deepEqual([working.kept.writeAllowed, working.asks], [[CRM], [MAIL]]);
    assert.deepEqual([working.answers, confirms(working)], [ofDevice(ALLOWED), 0]);
    // the computer's question went with it
    const cleared = worker.calls.filter(({ name }) => name === 'notifications.clear').map(({ args }) => args[0]);
    assert.deepEqual(cleared, [writeNoticeId(LINK, CRM)]);
    const said = { state: card.told?.state, by: card.told?.by };
    assert.deepEqual(said, { state: 'allowed', by: 'iPhone' });
    assert.equal((await card.reads()).by, 'iPhone');
    const { asks } = (await worker.ask({ kind: 'home' })) as HomeState;
    assert.deepEqual(sitesOf(asks), [MAIL]);
    // it is over: no answer counts any more, from here or from there
    assert.deepEqual(await working.allows({ nonce: newNonce() }), refused('changed'));
    assert.deepEqual(await working.keeps(), refused('changed'));
    assert.equal(await card.answers(false), false);
    assert.deepEqual(working.answers, ofDevice(ALLOWED));
  });

  it('ends a click that waits for the computer: what the computer says later changes nothing', async () => {
    for (const [allow, answers, state] of [
      [true, ofDevice(ALLOWED), 'allowed'],
      [false, ofDevice(REFUSED), 'refused'],
    ] as const) {
      const working = await Working.start();
      const { rig, worker } = working;
      await rig.lists([await working.item()], CHECKED);
      await working.tries();
      const nonce = await working.nonce();
      const card = await working.card();
      assert.equal(await card.answers(true), true);
      assert.equal((await card.reads()).state, 'confirming');
      assert.deepEqual(await (allow ? working.allows({ nonce }) : working.keeps()), TAKEN);
      assert.deepEqual([card.told?.state, card.told?.by], [state, 'iPhone']);
      await worker.request({ op: 'firstWriteConfirmed', pairing: LINK, site: CRM, result: 'confirmed' });
      assert.deepEqual(working.kept.writeAllowed, allow ? [CRM] : []);
      assert.deepEqual([working.answers, confirms(working)], [answers, 1], 'the click alone asked the computer');
      assert.equal((await card.reads()).state, state);
    }
  });

  it('is refused when it is of another device, site, pairing, agent or channel, or was altered', async () => {
    const also = new FakePasskey();
    const working = await Working.start({ also });
    const other = await working.second(also);
    await working.tries();
    await working.tries(MAIL);
    await other.tries();
    const theirs = { credential: also.credential };
    const wrong: Record<string, [OtherWrite, string]> = {
      'another device, which this profile holds': [{ by: also, channel: theirs, passed: theirs }, 'changed'],
      "another device's passkey": [{ by: also }, 'passkey'],
      "another device's name in the text": [{ channel: theirs }, 'passkey'],
      'another pairing, which another device allowed': [{ link: other.link }, 'changed'],
      'a pairing nobody has': [{ link: linkId('z') }, 'changed'],
      'the text of another pairing': [{ signed: { pairing: other.link } }, 'passkey'],
      'the text of another site': [{ signed: { site: MAIL } }, 'passkey'],
      'a site it only reads': [{ site: DOCS }, 'changed'],
      'another agent’s name': [{ signed: { agent: 'invoice-helper' } }, 'passkey'],
      'the name the person keeps it under': [{ signed: { agent: 'Research' } }, 'passkey'],
      'another browser’s number in the text': [{ signed: { nonce: newNonce() } }, 'passkey'],
      'another hub’s page': [{ channel: { host: B.host } }, 'passkey'],
      'another computer’s room': [{ channel: { room: toBase64url(new Uint8Array(16).fill(9)) } }, 'passkey'],
      'another relay': [{ channel: { key: toBase64url(new Uint8Array(32).fill(9)) } }, 'passkey'],
      'another channel': [{ passed: { h: channel(8) } }, 'passkey'],
      'no channel': [{ passed: { h: undefined } }, 'passkey'],
      'no answer': [{ passed: { assertion: undefined } }, 'passkey'],
      'nobody at the device': [{ answer: { flags: 0x01 } }, 'passkey'],
      'a Keep that is none': [{ passed: { keep: false } }, 'changed'],
    };
    for (const [what, [each, why]] of Object.entries(wrong)) {
      const nonce = await working.nonce();
      assert.deepEqual(await working.allows({ nonce, ...each }), refused(why), what);
    }
    for (const each of [working, other]) assert.deepEqual([each.kept.writeAllowed, each.answers], [[], []]);
    assert.deepEqual(await working.allows(), TAKEN, 'and the right one counts still');
    assert.deepEqual(other.kept.writeAllowed, [], 'on its own pairing alone');
  });

  it('is refused with a number used, over, of another ask or device, or from before the worker or the link stopped', async () => {
    const also = new FakePasskey();
    const working = await Working.start({ also });
    const other = await working.second(also);
    await working.tries();
    await working.tries(MAIL);
    await other.tries();
    const once = await working.nonce();
    assert.deepEqual(await working.allows({ nonce: once, answer: { flags: 0x01 } }), refused('passkey'));
    assert.deepEqual(await working.allows({ nonce: once }), refused('late'), 'used, though it gave nothing');
    assert.deepEqual(await working.allows({ nonce: newNonce() }), refused('late'), 'never given');
    assert.deepEqual(await working.allows({ passed: { nonce: undefined } }), refused('late'), 'none');
    assert.deepEqual(await working.allows({ nonce: await working.nonce(MAIL) }), refused('late'), 'another ask’s');
    assert.deepEqual(await working.allows({ nonce: await other.nonce() }), refused('late'), 'another device’s');
    const [early, late] = [await working.nonce(), await working.nonce(MAIL)];
    await working.rig.profile.wait(2 * MINUTE - 1);
    assert.deepEqual(await working.allows({ nonce: early }), TAKEN);
    await working.rig.profile.wait(1);
    assert.deepEqual(await working.allows({ site: MAIL, nonce: late }), refused('late'), '2 minutes old');

    const before = await working.nonce(MAIL);
    assert.ok(!JSON.stringify(working.worker.stored).includes(before), 'a number is written nowhere');
    const list = [await working.item(), await other.item()];
    await working.worker.closeLink();
    await working.rig.profile.wait(1_000);
    await working.rig.lists(list);
    assert.deepEqual(await working.allows({ site: MAIL, nonce: before }), refused('late'), 'the link closed');
    const last = await working.nonce(MAIL);
    const again = new Working(await working.rig.restarted(list));
    assert.deepEqual(await again.allows({ site: MAIL, nonce: last }), refused('late'), 'the worker stopped');
    assert.deepEqual(await again.allows({ site: MAIL }), TAKEN);
  });

  it('is refused when its passkey counted no further than it did', async () => {
    const working = await Working.start();
    const { rig } = working;
    await working.tries();
    await working.tries(MAIL);
    rig.passkey.count = 7;
    assert.deepEqual(await working.allows(), TAKEN);
    assert.equal(rig.profile.held[0]?.count, 7);
    for (const count of [7, 3, 0])
      assert.deepEqual(await working.allows({ site: MAIL, answer: { count } }), refused('passkey'), `${count}`);
    // two at once with one count, each with its own number, about two sites: the second counted nothing on
    await rig.lists([await working.item()]);
    const both = [await working.nonce(MAIL), await working.nonce(MAIL)].map((nonce) =>
      working.allows({ site: MAIL, nonce, answer: { count: 8 } }),
    );
    const taken = (await Promise.all(both)).filter((each) => 'taken' in each && each.taken);
    assert.equal(taken.length, 1);
    assert.deepEqual(working.kept.writeAllowed, [CRM, MAIL]);
  });

  it('of two answers at once one counts, and the relay hears that one alone', async () => {
    const working = await Working.start();
    await working.tries();
    const [first, second] = [await working.nonce(), await working.nonce()];
    const answers = await Promise.all([working.allows({ nonce: first }), working.allows({ nonce: second })]);
    assert.deepEqual(answers.map((each) => 'taken' in each && each.taken).sort(), [false, true]);
    assert.deepEqual(working.answers, ofDevice(ALLOWED));
    await working.tries(MAIL);
    const mixed = await Promise.all([working.allows({ site: MAIL }), working.keeps(MAIL)]);
    assert.deepEqual(mixed.map((each) => 'taken' in each && each.taken).sort(), [false, true]);
    assert.equal(working.answers.length, 2);
    assert.ok(!working.asks.includes(MAIL));
  });
});

describe('what changed while the passkey’s answer was checked', () => {
  /** What the person does on the computer meanwhile, and the reason the device is told. */
  const meanwhile: Record<string, (working: Working) => Promise<unknown>> = {
    'the hub is off': ({ rig }) => rig.profile.click({ kind: 'homeHub', hub: A.id, on: false }),
    'the device is being removed': async ({ rig }) => {
      void rig.profile.click({ kind: 'deviceRemove', ...rig.of });
      await settled();
    },
    'it was answered on the computer': async (working) => (await working.card()).answers(false),
    'its pairing ended': ({ worker }) => {
      worker.tabs.length = 0; // its tab closed
      return worker.request({ op: 'closeTabs', pairing: LINK });
    },
  };

  it('ends the answer: the hub off, the device going, the ask answered on the computer, the pairing over', async () => {
    for (const [what, happens] of Object.entries(meanwhile)) {
      const working = await Working.start();
      await working.tries();
      const nonce = await working.nonce();
      const { verify } = crypto.subtle;
      const during = mock.method(crypto.subtle, 'verify', async (...args: Parameters<typeof verify>) => {
        const held = await verify.apply(crypto.subtle, args);
        await happens(working);
        return held;
      });
      working.rig.passkey.count = 5;
      assert.deepEqual(await working.allows({ nonce }), refused('changed'), what);
      during.mock.restore();
      assert.equal(working.rig.profile.held[0]?.count ?? 0, 0, `${what}: its passkey counted nothing here`);
      assert.ok(!JSON.stringify(working.worker.stored.local.grants).includes(`"writeAllowed":["${CRM}"]`), what);
      assert.ok(!working.answers.some((each) => (each as { allow: boolean }).allow), what);
    }
  });

  it('is read once more where the answer counts, after its passkey’s count was kept', async () => {
    const working = await Working.start();
    await working.tries();
    const nonce = await working.nonce();
    working.rig.passkey.count = 5;
    const release = await working.busy(MAIL);
    const answer = working.allows({ nonce });
    await working.rig.profile.until(() => working.rig.profile.held[0]?.count === 5, 'its count is kept');
    await working.rig.profile.click({ kind: 'homeHub', hub: A.id, on: false });
    release();
    assert.deepEqual(await answer, refused('changed'));
    assert.deepEqual([working.answers, working.kept.writeAllowed], [[], []]);
  });
});

describe('Keep it read-only from a device', () => {
  it('ends the ask as a Refuse does, with no number and no passkey, and is not asked again', async () => {
    const working = await Working.start();
    await working.tries();
    const card = await working.card();
    assert.deepEqual(await working.keeps(), TAKEN);
    assert.deepEqual([working.answers, confirms(working)], [ofDevice(REFUSED), 0]);
    assert.deepEqual((await working.read()).sort(), [CRM, DOCS, MAIL]);
    assert.deepEqual([card.told?.state, card.told?.by], ['refused', 'iPhone']);
    assert.deepEqual(await working.keeps(), refused('changed'));
    await working.blocked();
    assert.deepEqual(working.asks, []);
  });

  it('counts only from the device that allowed the pairing, for an ask that is open', async () => {
    const also = new FakePasskey();
    const working = await Working.start({ also });
    const other = await working.second(also);
    await working.tries();
    await other.tries();
    const theirs = { credential: also.credential };
    assert.deepEqual(await working.keeps(CRM, theirs), refused('changed'), 'another device');
    assert.deepEqual(await working.keeps(CRM, { pairing: other.link }), refused('changed'), 'another pairing');
    assert.deepEqual(await working.keeps(MAIL), refused('changed'), 'a site nobody asked about');
    assert.deepEqual([working.asks, other.asks, working.answers], [[CRM], [CRM], []]);
  });
});
