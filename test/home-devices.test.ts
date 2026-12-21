// The phones and other browsers of a hub in the extension (0.21.0): who may ask for one, what the relay may not make it
// believe, the order a device is saved in, what this profile keeps and drops, and the profile next to it. The invite's
// own rules are test/device-invite.test.ts's; what the page shows of all this is test/home-device-view.test.ts's.
import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it, mock } from 'node:test';
import { toBase64url } from '../extension/src/bytes.ts';
import { helloProof } from '../extension/src/device-knock.ts';
import { deviceIn, keptDevicesIn, listedDevices } from '../extension/src/devices.ts';
import type { Device } from '../extension/src/protocol.ts';
import { A, askId, B, channel, EMAIL, hub, listed, Profile, p256, phone, RELAY_KEY, ROOM } from './device-profile.ts';
import { AGENT_TAB, HOME, ID, OWN_TAB, PAIR, settled } from './fake-worker.ts';
import { NOW } from './home-parts.ts';

const MINUTE = 60_000;
const other = (code: string): string => (code === '000000' ? '111111' : '000000');

beforeEach(() => {
  mock.timers.enable({ apis: ['setTimeout', 'Date'], now: NOW });
  mock.method(console, 'warn', () => {});
});
afterEach(() => {
  mock.timers.reset();
  mock.restoreAll();
});

describe('who may add or remove a device', () => {
  it('only the home page of this profile: a web page, a frame, another page and an agent’s tab are dropped (AT8)', async () => {
    const mac = listed(phone(1));
    const profile = await Profile.start([mac]);
    const page = { id: ID, url: HOME, frameId: 0, tab: OWN_TAB };
    const { credential } = mac;
    const messages = [
      { kind: 'deviceInvite', hub: A.id },
      { kind: 'deviceAdd', hub: A.id, code: '482915' },
      { kind: 'deviceClose', hub: A.id },
      { kind: 'deviceTrust', hub: A.id, credential },
      { kind: 'deviceNotHere', hub: A.id, credential },
      { kind: 'deviceRemove', hub: A.id, credential },
      { kind: 'deviceNewAgents', hub: A.id, on: true },
      // the relay's own message, as a page would write it
      { event: 'deviceChange', ask: 'x', change: { invite: { hub: A.id } } },
    ];
    for (const [who, sender] of Object.entries({
      'a web page': { ...page, url: 'https://crm.example.com/' },
      'a web page that names ours': { ...page, url: `https://crm.example.com/#${HOME}` },
      'a frame': { ...page, frameId: 2 },
      'another page of ours': { ...page, url: PAIR },
      "an agent's tab": { ...page, tab: AGENT_TAB },
      'another extension': { ...page, id: 'another' },
    }))
      for (const message of messages) {
        const answer = await profile.worker.ask(message, sender);
        assert.ok(answer === 'dropped' || answer === null, `${who}: ${message.kind ?? 'the relay’s'}`);
      }
    // nor does the relay, whatever it sends
    for (const op of ['deviceInvite', 'deviceTrust', 'deviceAdd'])
      await profile.worker.request({ op, hub: A.id, credential, code: '482915' });
    // a message that is not whole is dropped
    for (const message of [
      { kind: 'deviceInvite' },
      { kind: 'deviceAdd', hub: A.id },
      { kind: 'deviceAdd', hub: A.id, code: 482915 },
      { kind: 'deviceAdd', hub: A.id, code: '482915', knock: 1 },
      { kind: 'deviceTrust', hub: A.id },
      { kind: 'deviceRemove', credential },
      { kind: 'deviceRemove', hub: A.id, credential, stop: 1 },
      { kind: 'deviceNewAgents', hub: A.id },
    ])
      assert.equal(await profile.worker.ask(message, page), 'dropped');
    assert.deepEqual(
      profile.worker.sent.filter(({ event }) => event === 'deviceChange'),
      [],
    );
    assert.deepEqual(await profile.shown(), ['iPhone 1 ask']);
  });

  it('asks nothing for a hub that is off here, gone, or of an older relay, nor for a device no list names', async () => {
    const mac = listed(phone(1));
    const profile = await Profile.start([mac]);
    await profile.click({ kind: 'homeHub', hub: B.id, on: false });
    for (const [of, at] of Object.entries({ off: B.id, gone: hub('E', 'Gone').id })) {
      assert.equal(await profile.click({ kind: 'deviceInvite', hub: at }), 'gone', of);
      assert.equal(await profile.click({ kind: 'deviceRemove', hub: at, credential: mac.credential }), 'gone', of);
    }
    const unknown = phone(2).credential;
    for (const kind of ['deviceTrust', 'deviceNotHere', 'deviceRemove'])
      assert.equal(await profile.click({ kind, hub: A.id, credential: unknown }), 'gone', kind);
    await profile.list(undefined, { relay: undefined });
    assert.equal((await profile.state()).devices?.how, 'older');
    assert.equal(await profile.click({ kind: 'deviceInvite', hub: A.id }), 'gone');
    await profile.worker.closeLink();
    assert.equal(await profile.click({ kind: 'deviceInvite', hub: A.id }), 'down');
    assert.deepEqual(
      profile.worker.sent.filter(({ event }) => event === 'deviceChange'),
      [],
    );
  });
});

describe('adding a device', () => {
  it('saves in one order: the relay writes it, this profile keeps the key it checked itself, then says it holds it', async () => {
    const profile = await Profile.start();
    const { facts, knock, code } = await profile.waits(await profile.invite(), 1);
    const pressed = profile.click({
      kind: 'deviceAdd',
      hub: A.id,
      code: `${code.slice(0, 3)} ${code.slice(3)}`,
      knock,
    });
    await settled();
    assert.deepEqual(profile.asked('save').at(-1)?.change, { save: { hub: A.id, knock } });
    assert.deepEqual([profile.held, profile.asked('held')], [[], []], 'nothing before the relay wrote it');
    // whatever device the relay names in its answer, the key kept is the knock's own
    await profile.answer('save', { device: listed(phone(9), { mine: true }) });
    assert.deepEqual(profile.held, [
      {
        ...{ hub: A.id, host: A.host, room: ROOM, relayKey: RELAY_KEY, ...facts },
        ...{ email: EMAIL, added: profile.held[0]?.added, count: 0 },
      },
    ]);
    assert.deepEqual(profile.asked('held').at(-1)?.change, { held: { hub: A.id, credential: facts.credential } });
    assert.equal((await profile.adding('saving')).name, 'iPhone 1');
    // a list from before the relay heard so does not name it yet
    await profile.list([]);
    assert.equal(profile.held.length, 1);
    await profile.answer('held');
    assert.equal(await pressed, 'done');
    assert.equal((await profile.adding('added')).name, 'iPhone 1');
    assert.equal(await profile.click({ kind: 'deviceClose', hub: A.id }), 'done');
    assert.equal((await profile.state()).adding, undefined);
    assert.deepEqual(profile.asked('end'), [], 'the relay ended it as it added the device');
  });

  it('says a device was added for a minute, so that it stands before nothing the page is opened for later', async () => {
    const profile = await Profile.start();
    const { knock, code } = await profile.waits(await profile.invite(), 1);
    const pressed = profile.click({ kind: 'deviceAdd', hub: A.id, code, knock });
    await profile.answer('save');
    await profile.answer('held');
    assert.equal(await pressed, 'done');
    await profile.wait(MINUTE - 1_000);
    assert.equal((await profile.adding('added')).name, 'iPhone 1');
    await profile.wait(1_000);
    assert.equal((await profile.state()).adding, undefined);
  });

  it('passes on nothing the relay changed, sends twice, sends late or sends for another hub', async () => {
    const profile = await Profile.start();
    const facts = phone(1);
    const early = await profile.pass({ knock: askId(1), email: EMAIL, h: channel(1), ...facts, proof: '' });
    assert.deepEqual(early, { taken: false }, 'with no invite open');
    const invite = await profile.invite();
    const proof = await helloProof(invite, channel(1));
    const greeting = { op: 'deviceHello', hub: A.id, hello: { h: channel(1), proof } };
    assert.deepEqual(await profile.worker.request(greeting), { taken: true });
    assert.deepEqual(await profile.worker.request({ ...greeting, hub: B.id }), { taken: false });
    for (const change of [
      { h: channel(2) },
      { name: 'Your iPhone' },
      { credential: phone(2).credential },
      { key: p256() },
      { alg: -257 },
      { shared: false },
      { email: 'not an address' },
      { proof },
    ])
      assert.deepEqual(
        (await profile.knock(invite, 1, facts, change)).answer,
        { taken: false },
        JSON.stringify(change),
      );
    const { ask, answer } = await profile.knock(invite, 1, facts);
    assert.equal(answer.taken, true);
    assert.deepEqual(await profile.pass(ask), { taken: false }, 'twice');
    assert.deepEqual(await profile.pass({ ...ask, knock: askId(2) }, B), { taken: false }, 'for another hub');
    assert.equal((await profile.adding('open')).waiting, 1);
    await profile.wait(5 * MINUTE);
    const late = await profile.knock(invite, 3);
    assert.deepEqual(late.answer, { taken: false }, 'a stale one');
    assert.equal((await profile.adding('over')).end, 'late');
    // the next invite is another: the old link opens nothing
    const next = await profile.invite();
    assert.notDeepEqual(next.secret, invite.secret);
    assert.deepEqual((await profile.knock(invite, 4)).answer, { taken: false });
    assert.equal((await profile.adding('open')).waiting, 0);
  });

  it('a device whose code the person did not type is never saved, nor one other than the page showed', async () => {
    const profile = await Profile.start();
    const invite = await profile.invite();
    const [first, second] = [await profile.waits(invite, 1), await profile.waits(invite, 2)];
    assert.equal((await profile.adding('open')).device, undefined);
    const add = (code: string, knock?: string) =>
      profile.click({ kind: 'deviceAdd', hub: A.id, code, ...(knock === undefined ? {} : { knock }) });
    assert.equal(await add('48291'), 'partial');
    assert.equal(await add(first.code, second.knock), 'look', 'the page named another');
    assert.equal(await add(second.code), 'look', 'the page named none yet');
    assert.equal((await profile.adding('open')).device?.name, 'iPhone 2');
    assert.deepEqual(profile.asked('save'), []);
    const wrong = ['000000', '111111', '222222'].find((code) => code !== first.code && code !== second.code) ?? '';
    assert.equal(await add(wrong, second.knock), 'wrong');
    assert.equal(await add(wrong, second.knock), 'wrong');
    assert.equal((await profile.adding('open')).triesLeft, 1);
    assert.equal(await add(wrong, second.knock), 'wrong');
    assert.equal((await profile.adding('over')).end, 'tries');
    assert.deepEqual(profile.asked('end').at(-1)?.change, { end: { hub: A.id, why: 'tries' } });
    assert.equal(await add(second.code, second.knock), 'gone');
    assert.deepEqual([profile.asked('save'), profile.held], [[], []]);
  });

  it('ends at the fourth passkey, and tells the relay why', async () => {
    const profile = await Profile.start();
    const invite = await profile.invite();
    for (const n of [1, 2, 3]) await profile.waits(invite, n);
    assert.deepEqual((await profile.knock(invite, 4)).answer, { taken: false });
    assert.equal((await profile.adding('over')).end, 'devices');
    assert.deepEqual(profile.asked('end').at(-1)?.change, { end: { hub: A.id, why: 'devices' } });
  });

  it('keeps nothing when the relay could not write it, or this browser could not, and the invite goes on', async () => {
    const profile = await Profile.start();
    const { facts, knock, code } = await profile.waits(await profile.invite(), 1);
    const add = () => profile.click({ kind: 'deviceAdd', hub: A.id, code, knock });
    const first = add();
    await profile.answer('save', { why: 'Tabrika could not save the change on this computer.' });
    assert.deepEqual(await first, { why: 'Tabrika could not save the change on this computer.' });
    assert.equal((await profile.adding('open')).failed, 'Tabrika could not save the change on this computer.');
    const mend = profile.breakStorage();
    const second = add();
    await profile.answer('save');
    const { why } = (await second) as { why: string };
    assert.match(why, /could not keep/);
    assert.equal((await profile.adding('open')).failed, why);
    assert.deepEqual([profile.held, profile.asked('held')], [[], []], 'the relay never hears that it is held');
    mend();
    const third = add();
    await profile.answer('save');
    await profile.answer('held');
    assert.equal(await third, 'done');
    assert.equal(profile.held[0]?.credential, facts.credential);
  });

  it('a saving the relay left halfway, or refused at its end, leaves nothing here', async () => {
    const profile = await Profile.start();
    const { knock, code } = await profile.waits(await profile.invite(), 1);
    const pressed = profile.click({ kind: 'deviceAdd', hub: A.id, code, knock });
    await profile.answer('save');
    await profile.until(() => profile.held.length === 1, 'the key is kept');
    await profile.worker.closeLink();
    assert.ok(typeof (await pressed) === 'object');
    assert.equal((await profile.adding('over')).end, 'unsure');
    await profile.wait(MINUTE); // it connects again
    await profile.list([]);
    assert.deepEqual(profile.held, [], 'the relay’s next list does not name it');

    const again = await profile.waits(await profile.invite(), 2);
    const refused = profile.click({ kind: 'deviceAdd', hub: A.id, code: again.code, knock: again.knock });
    await profile.answer('save');
    await profile.answer('held', { why: 'That device is not in the list any more.' });
    assert.deepEqual(await refused, { why: 'That device is not in the list any more.' });
    assert.deepEqual(profile.held, []);
    assert.deepEqual((await profile.adding('over')).end, { why: 'That device is not in the list any more.' });
  });

  it('an invite that ends while its device is being saved adds nothing', async () => {
    const profile = await Profile.start();
    const { knock, code } = await profile.waits(await profile.invite(), 1);
    const pressed = profile.click({ kind: 'deviceAdd', hub: A.id, code, knock });
    await settled();
    await profile.worker.relay({ op: 'inviteOver', hub: A.id, why: 'The hub closed this invite.' });
    await profile.answer('save');
    assert.equal(await pressed, 'gone');
    assert.deepEqual([profile.held, profile.asked('held')], [[], []]);
    assert.deepEqual((await profile.adding('over')).end, { why: 'The hub closed this invite.' });
  });

  it('shows the same invite to a page opened again, and ends it with the relay’s link, the worker or the hub', async () => {
    const profile = await Profile.start();
    await profile.invite();
    const { link } = await profile.adding('open');
    assert.equal((await profile.adding('open')).link, link);
    // the end of another hub's invite is none of this one
    await profile.worker.relay({ op: 'inviteOver', hub: B.id, why: 'x' });
    await profile.adding('open');
    await profile.worker.closeLink();
    assert.equal((await profile.adding('over')).end, 'away');
    await profile.wait(MINUTE);
    await profile.list([]);
    await profile.invite();
    // another start of the worker holds nothing of it
    const restarted = await Profile.start([], {
      local: profile.worker.stored.local,
      session: profile.worker.stored.session,
    });
    assert.equal((await restarted.state()).adding, undefined);
    await restarted.invite();
    await restarted.click({ kind: 'homeHub', hub: A.id, on: false });
    assert.equal((await restarted.adding('over')).end, 'off');
    assert.deepEqual(restarted.asked('end').at(-1)?.change, { end: { hub: A.id, why: 'stopped' } });
    await restarted.click({ kind: 'homeHub', hub: A.id, on: true });
    await restarted.invite();
    await restarted.list([], { hubs: [B] });
    assert.equal((await restarted.adding('over')).end, 'gone');
  });

  it('ends with its hub, also while this browser’s storage takes nothing', async () => {
    const profile = await Profile.start();
    await profile.add(1);
    await profile.wait(MINUTE);
    await profile.invite();
    const mend = profile.breakStorage();
    await profile.list([], { hubs: [B] });
    assert.equal((await profile.adding('over')).end, 'gone');
    mend();
    await profile.list([], { hubs: [B] });
    assert.deepEqual(profile.held, [], 'what could not be written went with the next list');
  });

  it('Cancel stops the computer’s check, and an answer after it opens nothing', async () => {
    const profile = await Profile.start();
    assert.equal(await profile.click({ kind: 'deviceInvite', hub: A.id }), 'done');
    await profile.adding('asking');
    assert.equal(await profile.click({ kind: 'deviceClose', hub: B.id }), 'gone');
    assert.equal(await profile.click({ kind: 'deviceClose', hub: A.id }), 'done');
    assert.deepEqual(profile.asked('end').at(-1)?.change, { end: { hub: A.id, why: 'stopped' } });
    const until = new Date(NOW + 5 * MINUTE).toISOString();
    await profile.answer('invite', { invite: { room: ROOM, key: RELAY_KEY, until } });
    assert.equal((await profile.state()).adding, undefined);
  });

  it('says why the relay opened no window, and ends one it cannot use', async () => {
    const profile = await Profile.start();
    await profile.click({ kind: 'deviceInvite', hub: A.id });
    await profile.answer('invite', { why: `${A.name} is not ready for devices\u202E: ask its owner.` });
    assert.deepEqual((await profile.adding('over')).end, { why: 'Work is not ready for devices: ask its owner.' });
    assert.deepEqual(profile.asked('end'), []);
    await profile.click({ kind: 'deviceInvite', hub: A.id });
    await profile.answer('invite', { invite: { room: 'short', key: RELAY_KEY, until: 'soon' } });
    assert.ok(typeof (await profile.adding('over')).end === 'object');
    assert.equal(profile.asked('end').length, 1);
    // one that never answers
    await profile.click({ kind: 'deviceInvite', hub: A.id });
    await profile.wait(2 * MINUTE);
    assert.ok(typeof (await profile.adding('over')).end === 'object');
    assert.equal(profile.asked('end').length, 2);
  });

  it('writes the invite, its codes and its salts nowhere, and sends the relay none of them but the salts', async () => {
    const profile = await Profile.start();
    const invite = await profile.invite();
    const { knock, code } = await profile.waits(invite, 1);
    await profile.click({ kind: 'deviceAdd', hub: A.id, code: other(code), knock });
    const pressed = profile.click({ kind: 'deviceAdd', hub: A.id, code, knock });
    await profile.answer('save');
    await profile.answer('held');
    await pressed;
    const { sent, stored } = profile.worker;
    const secret = toBase64url(invite.secret);
    for (const text of [secret, code, `${code.slice(0, 3)} ${code.slice(3)}`]) {
      assert.ok(!JSON.stringify(sent).includes(`"${text}"`) && !JSON.stringify(sent).includes(`.${text}`));
      assert.ok(!JSON.stringify(stored).includes(text));
    }
    const warned = (console.warn as unknown as { mock: { calls: { arguments: unknown[] }[] } }).mock.calls;
    assert.ok(!JSON.stringify(warned.map((call) => call.arguments.map(String))).includes(secret));
  });
});

describe('the devices this profile keeps', () => {
  it('takes none from a list, whatever it says, and asks the person instead', async () => {
    const profile = await Profile.start([listed(phone(1), { mine: true })]);
    assert.deepEqual([profile.held, await profile.shown()], [[], ['iPhone 1 ask']]);
  });

  it('drops one a connected relay lists no more, or lists as another, and none on a list it cannot trust', async () => {
    const profile = await Profile.start();
    const facts = await profile.add(1);
    const mine = listed(facts, { mine: true });
    for (const [what, list, more] of [
      ['the relay cannot read its file', undefined, {}],
      ['a list with something that is no device', [{ ...mine, key: 7 }], {}],
      ['a device twice', [mine, mine], {}],
      ['no list at all', 'none', {}],
      ['an older relay', undefined, { relay: undefined }],
      ['the hubs are not known', [], { hubs: undefined, hubsUnread: true }],
    ] as const) {
      await profile.list(list, more);
      assert.equal(profile.held.length, 1, what);
    }
    await profile.worker.closeLink();
    assert.deepEqual(await profile.shown(), ['iPhone 1 yes'], 'it stays while Tabrika is away');
    await profile.wait(MINUTE);
    for (const [what, list] of [
      ['not in the list', []],
      ['not as this profile’s', [listed(facts)]],
      ['with another key', [{ ...mine, key: p256() }]],
      ['in another room', [{ ...mine, room: toBase64url(new Uint8Array(16).fill(7)) }]],
      ['with another relay key', [{ ...mine, relayKey: toBase64url(new Uint8Array(32).fill(7)) }]],
    ] as [string, Device[]][]) {
      const { local } = profile.worker.stored;
      const again = await Profile.start([mine], { local });
      assert.equal(again.held.length, 1, 'kept over a restart');
      assert.ok(listedDevices(list) !== undefined, 'a whole list');
      await again.list(list);
      assert.deepEqual(again.held, [], what);
    }
  });

  it('reads back from storage only what is a device', () => {
    const { email: _, ...facts } = listed(phone(1));
    const good = { ...facts, email: EMAIL, host: A.host, count: 0 };
    const kept = keptDevicesIn({ list: [good, good], notHere: [{ hub: A.id, credential: good.credential }] });
    assert.deepEqual([kept.list.length, kept.notHere.length], [1, 1]);
    for (const [part, bad] of Object.entries({
      ...{
        hub: 'a b',
        host: 'A.example.net',
        room: 'x',
        relayKey: 'x',
        credential: 'x',
        alg: -8,
        key: '',
        name: 'a\nb',
      },
      ...{ email: 'x', shared: 1, added: 'soon', count: -1 },
    }))
      assert.deepEqual(keptDevicesIn({ list: [{ ...good, [part]: bad }] }).list, [], part);
    for (const nothing of [undefined, null, 'x', [], { list: 'x', notHere: 'x' }, { list: [null], notHere: [{}] }])
      assert.deepEqual(keptDevicesIn(nothing), { list: [], notHere: [], newAgents: [] });
    const said = listed(phone(1));
    assert.ok(deviceIn(said) !== undefined);
    for (const [part, bad] of Object.entries({ used: 'x', addedIn: 'x'.repeat(301), mine: 'yes', lost: undefined }))
      assert.equal(listedDevices([{ ...said, [part]: bad }]), undefined, part);
  });

  it('forgets a hub’s devices as it is switched off here, and asks about them once it is on again', async () => {
    const profile = await Profile.start();
    const facts = await profile.add(1);
    await profile.click({ kind: 'homeHub', hub: A.id, on: false });
    assert.deepEqual([profile.held, await profile.shown()], [[], []]);
    await profile.click({ kind: 'homeHub', hub: A.id, on: true });
    await profile.list([listed(facts, { mine: true })]);
    assert.deepEqual(await profile.shown(), ['iPhone 1 ask']);
  });

  it('a hub switched off while its devices cannot be written loses them with the next list', async () => {
    const profile = await Profile.start();
    const facts = await profile.add(1);
    await profile.click({ kind: 'homeHub', hub: B.id, on: false }); // the choices are kept already
    const off = profile.click({ kind: 'homeHub', hub: A.id, on: false });
    assert.equal(await off, 'done');
    await profile.list([listed(facts, { mine: true })]);
    assert.deepEqual(profile.held, []);
  });
});

describe('two profiles of one computer', () => {
  /** One where the phone was added, and one that hears of it. */
  async function both() {
    const first = await Profile.start();
    const facts = await first.add(1);
    const second = await Profile.start([listed(facts)]);
    return { first, second, facts };
  }
  const trust = (facts: { credential: string }) => ({ kind: 'deviceTrust', hub: A.id, credential: facts.credential });

  it('Yes, here too: once the computer’s check passed, the other profile keeps the device it was shown', async () => {
    const { second, facts } = await both();
    assert.deepEqual(await second.shown(), ['iPhone 1 ask']);
    const pressed = second.click(trust(facts));
    await settled();
    assert.equal((await second.state()).devices?.list[0]?.asking, 'trust');
    assert.equal(await second.click(trust(facts)), 'gone', 'a second click asks nothing');
    assert.equal(second.asked('trust').length, 1);
    await second.answer('trust', { device: listed(facts) });
    await second.answer('held');
    assert.equal(await pressed, 'done');
    await second.list([listed(facts, { mine: true })]);
    assert.deepEqual([second.held[0]?.key, await second.shown()], [facts.key, ['iPhone 1 yes']]);
    assert.equal(await second.click(trust(facts)), 'gone', 'it is here already');
  });

  it('keeps nothing when the check was refused, storage failed, or the relay gave another device than it listed', async () => {
    const { second, facts } = await both();
    const no = second.click(trust(facts));
    await second.answer('trust', { why: 'Your computer did not confirm it, so nothing was changed.' });
    assert.deepEqual(await no, { why: 'Your computer did not confirm it, so nothing was changed.' });
    for (const [what, device] of Object.entries({
      'another key': listed(facts, { key: p256() }),
      'another passkey': listed(phone(2)),
      'another hub': listed(facts, { hub: B.id }),
      'another name': listed(facts, { name: 'iPad' }),
      'another email': listed(facts, { email: 'eve@example.com' }),
      nothing: undefined,
    })) {
      const pressed = second.click(trust(facts));
      await second.answer('trust', device === undefined ? {} : { device });
      assert.ok(typeof (await pressed) === 'object', what);
    }
    const mend = second.breakStorage();
    const pressed = second.click(trust(facts));
    await second.answer('trust', { device: listed(facts) });
    assert.ok(typeof (await pressed) === 'object');
    mend();
    assert.deepEqual([second.held, second.asked('held')], [[], []]);
    assert.deepEqual(await second.shown(), ['iPhone 1 ask']);
  });

  it('keeps nothing of a hub switched off while the computer asked', async () => {
    const { second, facts } = await both();
    const pressed = second.click(trust(facts));
    await settled();
    await second.click({ kind: 'homeHub', hub: A.id, on: false });
    await second.answer('trust', { device: listed(facts) });
    assert.equal(await pressed, 'gone');
    assert.deepEqual([second.held, second.asked('held')], [[], []]);
  });

  it('Not here is not asked again, over a restart and a switch of the hub, and goes with its device', async () => {
    const { second, facts } = await both();
    const { credential } = facts;
    assert.equal(await second.click({ kind: 'deviceNotHere', hub: A.id, credential }), 'done');
    assert.deepEqual(await second.shown(), ['iPhone 1 no']);
    const mine = listed(facts);
    await second.list([mine]);
    await second.click({ kind: 'homeHub', hub: A.id, on: false });
    await second.click({ kind: 'homeHub', hub: A.id, on: true });
    const { local } = second.worker.stored;
    const restarted = await Profile.start([mine], { local });
    assert.deepEqual(await restarted.shown(), ['iPhone 1 no']);
    await restarted.list([]);
    await restarted.list([mine]);
    assert.deepEqual(await restarted.shown(), ['iPhone 1 ask'], 'removed, then added again');
  });

  it('Remove in one goes in both, and the other hears it from the relay', async () => {
    const { first, second, facts } = await both();
    const { credential } = facts;
    const pressed = second.click({ kind: 'deviceRemove', hub: A.id, credential, stop: true });
    await settled();
    assert.equal((await second.state()).devices?.list[0]?.asking, 'remove');
    // whether the agents it allowed stop too is the relay's to do, for every browser of this computer
    assert.deepEqual(second.asked('remove').at(-1)?.change, { remove: { hub: A.id, credential, stop: true } });
    await second.answer('remove');
    assert.equal(await pressed, 'done');
    assert.equal(first.held.length, 1);
    for (const profile of [first, second]) await profile.list([]);
    assert.deepEqual([first.held, await first.shown(), await second.shown()], [[], [], []]);
  });

  it('a device its hub no longer knows can be removed, and not taken here', async () => {
    const lost = listed(phone(1), { lost: true });
    const profile = await Profile.start([lost]);
    assert.equal(await profile.click(trust(lost)), 'gone');
    const pressed = profile.click({ kind: 'deviceRemove', hub: A.id, credential: lost.credential });
    await profile.answer('remove', { why: 'Tabrika could not save the change on this computer.' });
    assert.deepEqual(await pressed, { why: 'Tabrika could not save the change on this computer.' });
    assert.deepEqual(await profile.shown(), ['iPhone 1 ask']);
  });
});
