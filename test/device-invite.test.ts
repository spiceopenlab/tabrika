// One invite that adds a phone or another browser to a hub (0.21.0), as the extension holds it: what it refuses, when it
// ends and why, and what it says of itself. The clock and the random bytes are the test's.
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { describe, it } from 'node:test';
import { type Bytes, toBase64url } from '../extension/src/bytes.ts';
import { type DeviceInvite, type InviteEnd, openInvite } from '../extension/src/device-invite.ts';
import {
  type DeviceFacts,
  deviceCode,
  ES256,
  helloProof,
  INVITE_MS,
  type Invite,
  knockProof,
  RS256,
  readInvite,
  shownCode,
} from '../extension/src/device-knock.ts';
import type { DeviceKnock, Hub } from '../extension/src/protocol.ts';

const NOW = Date.parse('2026-06-01T09:00:00Z');
const HUB: Hub = { id: 'W'.repeat(22), name: 'Work', host: 'pair.example.com', everyProfile: true };
const filled = (size: number, byte: number): string => toBase64url(new Uint8Array(size).fill(byte));
const ROOM = filled(16, 1);
const RELAY_KEY = filled(32, 2);
const p256 = (): string =>
  generateKeyPairSync('ec', { namedCurve: 'P-256' })
    .publicKey.export({ format: 'der', type: 'spki' })
    .toString('base64url');
/** The channel, the ask's id and the passkey of the nth device. */
const channel = (n: number): string => filled(32, 100 + n);
const askId = (n: number): string => filled(16, 150 + n);
const phone = (n: number, more: Partial<DeviceFacts> = {}): DeviceFacts => ({
  name: `iPhone ${n}`,
  credential: filled(20, 50 + n),
  alg: ES256,
  key: p256(),
  shared: true,
  ...more,
});

/** An open invite with a clock the test moves, and the secret its link holds, as the device that scanned it. */
function open(until = NOW + INVITE_MS, draws: Bytes[] = []) {
  const clock = { now: NOW };
  let drawn = 0;
  const draw = (): Bytes => {
    drawn += 1;
    return draws[drawn - 1] ?? new Uint8Array(16).fill(200 + drawn);
  };
  const invite = openInvite(
    HUB,
    { room: ROOM, key: RELAY_KEY, until: new Date(until).toISOString() },
    {
      now: () => clock.now,
      draw,
    },
  );
  assert.ok(invite !== undefined);
  const read = readInvite(HUB.host, new URL(invite.shown()?.link ?? '').hash.slice(1));
  assert.ok(read !== undefined);
  return { invite, held: read.invite, clock, name: read.name };
}

/** What the relay passes of a device that holds the invite. */
async function asked(held: Invite, n: number, facts = phone(n), more: Partial<DeviceKnock> = {}): Promise<DeviceKnock> {
  const h = channel(n);
  return {
    knock: askId(n),
    email: 'ana@example.com',
    h,
    ...facts,
    proof: await knockProof(held, h, facts),
    ...more,
  } as DeviceKnock;
}

const none = (): boolean => false;
/** The code the device of that ask shows, which it reads from the salt it was sent. */
async function codeOf(invite: DeviceInvite, ask: DeviceKnock, known = none): Promise<string> {
  const answer = await invite.knock(ask, known);
  assert.ok(answer.taken, 'the ask was not taken');
  return deviceCode(ask.h, answer.salt);
}
/** A code that is not one of these. */
const otherThan = (...codes: string[]): string =>
  ['000000', '111111', '222222', '333333'].find((code) => !codes.includes(code)) ?? '';
const refused = { taken: false } as const;

describe('an invite: what it refuses', () => {
  it('takes no hello without its proof, of another channel, or once it is over', async () => {
    const { invite, held, clock } = open();
    const h = channel(1);
    const proof = await helloProof(held, h);
    assert.equal(await invite.hello({ h, proof }), true);
    const other = { ...held, secret: new Uint8Array(16).fill(9) };
    for (const said of [
      { h: channel(2), proof },
      { h, proof: await helloProof(other, h) },
      { h, proof: await helloProof({ ...held, room: filled(16, 9) }, h) },
      { h, proof: await knockProof(held, h, phone(1)) },
      { h, proof: '' },
      { h: 'short', proof },
      { h },
      {},
      undefined,
      null,
      'x',
    ])
      assert.equal(await invite.hello(said), false, JSON.stringify(said));
    clock.now += INVITE_MS;
    assert.equal(await invite.hello({ h, proof }), false, 'its time passed');
  });

  it('takes no ask in which the relay changed any one part, or left one out', async () => {
    const { invite, held } = open();
    const ask = await asked(held, 1);
    const changed: Partial<Record<keyof DeviceKnock, unknown>>[] = [
      { h: channel(2) },
      { name: 'iPhone 2' },
      { credential: filled(20, 99) },
      { alg: RS256 },
      { key: p256() },
      { shared: false },
      { proof: await helloProof(held, ask.h) },
      { proof: filled(32, 7) },
    ];
    for (const change of changed) assert.deepEqual(await invite.knock({ ...ask, ...change }, none), refused);
    for (const part of Object.keys(ask)) {
      const { [part as keyof DeviceKnock]: _, ...rest } = ask;
      assert.deepEqual(await invite.knock(rest, none), refused, `without ${part}`);
    }
    for (const nothing of [undefined, null, 'x', [], {}]) assert.deepEqual(await invite.knock(nothing, none), refused);
    assert.equal(invite.shown()?.waiting, 0, 'none of them waits');
    assert.equal((await invite.knock(ask, none)).taken, true, 'the one it did not change is taken');
  });

  it('takes no hostile name, email, id or kind of key, even with a proof that covers it', async () => {
    const { invite, held } = open();
    const names = ['', ' iPhone', 'iPhone ', 'a\nb', 'a\u0000b', 'a\u202Eb', 'a\u200Bb', 'a\u2028b', 'n'.repeat(41)];
    for (const name of names) {
      const ask = await asked(held, 1, phone(1, { name }));
      assert.deepEqual(await invite.knock(ask, none), refused, JSON.stringify(name));
    }
    const emails = [
      '',
      'ana',
      'ana@',
      '@x.com',
      'a na@x.com',
      'ana@x\n.com',
      'a\u202Ena@x.com',
      `${'a'.repeat(250)}@x.com`,
    ];
    for (const email of [...emails, 7, undefined]) {
      const ask = { ...(await asked(held, 1)), email };
      assert.deepEqual(await invite.knock(ask, none), refused, JSON.stringify(email));
    }
    for (const knock of ['', 'a b', 'x'.repeat(65), 7, undefined])
      assert.deepEqual(await invite.knock({ ...(await asked(held, 1)), knock }, none), refused, String(knock));
    for (const facts of [
      phone(1, { alg: -8 }),
      phone(1, { alg: RS256 }),
      phone(1, { key: filled(91, 1) }),
      phone(1, { credential: filled(15, 1) }),
    ])
      assert.deepEqual(await invite.knock(await asked(held, 1, facts), none), refused, JSON.stringify(facts));
    assert.equal(invite.over, undefined, 'none of them counts');
    assert.equal(invite.shown()?.waiting, 0);
  });

  it('takes no ask of another invite, and none of a passkey or a key its hub has already', async () => {
    const { invite, held } = open();
    const other = { ...held, secret: new Uint8Array(16).fill(9) };
    assert.deepEqual(await invite.knock(await asked(other, 1), none), refused);
    const ask = await asked(held, 1);
    assert.deepEqual(await invite.knock(ask, (credential) => credential === ask.credential), refused);
    assert.deepEqual(await invite.knock(ask, (_, key) => key === ask.key), refused);
    assert.equal(invite.shown()?.waiting, 0);
  });

  it('takes an ask the relay sends twice only once, and counts it once', async () => {
    const { invite, held } = open();
    const ask = await asked(held, 1);
    const code = await codeOf(invite, ask);
    for (let turn = 0; turn < 10; turn += 1) assert.deepEqual(await invite.knock(ask, none), refused);
    // under another id of its own, and one id for another device
    assert.deepEqual(await invite.knock({ ...ask, knock: askId(9) }, none), refused);
    assert.deepEqual(await invite.knock(await asked(held, 2, phone(2), { knock: ask.knock }), none), refused);
    assert.equal(invite.over, undefined);
    const typed = invite.type(code);
    assert.ok(typeof typed === 'object' && typed.knock === ask.knock, 'and its code is still the one it was given');
  });

  it('ends at the third wrong code, and never on a part of one', async () => {
    const { invite, held } = open();
    const code = await codeOf(invite, await asked(held, 1));
    const wrong = otherThan(code);
    for (const part of ['', ' ', '12345', '1234567', '12a456', 'abcdef', '١٢٣٤٥٦'])
      assert.equal(invite.type(part), 'partial', part);
    assert.equal(invite.shown()?.triesLeft, 3);
    assert.equal(invite.type(wrong), 'wrong');
    assert.equal(invite.shown()?.triesLeft, 2);
    assert.equal(invite.type(wrong), 'wrong');
    assert.equal(invite.shown()?.triesLeft, 1);
    assert.equal(invite.type(wrong), 'wrong');
    assert.equal(invite.over, 'tries');
    assert.equal(invite.type(code), 'over', 'the right one is too late');
    assert.equal(invite.shown(), undefined, 'and nothing of it shows');
  });

  it('counts a code typed before any device asked as a wrong one', () => {
    const { invite } = open();
    assert.equal(invite.type('123456'), 'wrong');
    assert.equal(invite.shown()?.triesLeft, 2);
  });

  it('ends at the fourth passkey', async () => {
    const { invite, held } = open();
    for (const n of [1, 2, 3]) await codeOf(invite, await asked(held, n));
    assert.equal(invite.over, undefined);
    assert.deepEqual(await invite.knock(await asked(held, 4), none), refused);
    assert.equal(invite.over, 'devices');
  });

  it('ends at the seventh ask, though one passkey made them all', async () => {
    const { invite, held } = open();
    const facts = phone(1);
    for (const n of [1, 2, 3, 4, 5, 6]) await codeOf(invite, await asked(held, n, facts));
    assert.equal(invite.over, undefined);
    assert.equal(invite.shown()?.waiting, 1, 'each took the place of the one before');
    assert.deepEqual(await invite.knock(await asked(held, 7, facts), none), refused);
    assert.equal(invite.over, 'devices');
  });

  it('ends at its time, and never later than five minutes from now whatever the relay says', async () => {
    const { invite, held, clock } = open(NOW + 24 * 60 * 60_000);
    const ask = await asked(held, 1);
    const code = await codeOf(invite, ask);
    clock.now = NOW + INVITE_MS - 1;
    assert.equal(invite.over, undefined);
    clock.now = NOW + INVITE_MS;
    assert.equal(invite.type(code), 'over');
    assert.equal(invite.over, 'late');
    assert.equal(invite.place(), undefined);
    assert.deepEqual(await invite.knock(await asked(held, 2), none), refused);
  });

  it('takes nothing whose check was under way as it ended', async () => {
    const { invite, held } = open();
    const [ask, h] = [await asked(held, 1), channel(2)];
    const proof = await helloProof(held, h);
    const answers = Promise.all([invite.knock(ask, none), invite.hello({ h, proof })]);
    invite.finish('stopped');
    assert.deepEqual(await answers, [refused, false]);
  });

  it('is not made of what is no invite window', () => {
    const until = new Date(NOW + INVITE_MS).toISOString();
    const means = { now: () => NOW, draw: () => new Uint8Array(16) };
    for (const given of [
      undefined,
      null,
      {},
      { room: ROOM, key: RELAY_KEY },
      { room: ROOM, key: RELAY_KEY, until: 'soon' },
      { room: ROOM, key: RELAY_KEY, until: Date.parse(until) },
      { room: ROOM, key: RELAY_KEY, until: new Date(NOW).toISOString() },
      { room: 'short', key: RELAY_KEY, until },
      { room: ROOM, key: `${RELAY_KEY}x`, until },
      { room: `${ROOM.slice(1)}.`, key: RELAY_KEY, until },
    ])
      assert.equal(openInvite(HUB, given, means), undefined, JSON.stringify(given));
  });
});

describe('an invite: the devices that ask', () => {
  it('gives its secret in its link alone, with the hub’s name', async () => {
    const { invite, held, name } = open();
    assert.equal(name, 'Work');
    const secret = toBase64url(held.secret);
    await codeOf(invite, await asked(held, 1));
    const { link, ...rest } = invite.shown() ?? { link: '' };
    assert.ok(link.includes(secret));
    assert.ok(!JSON.stringify([rest, invite.place()]).includes(secret));
    assert.deepEqual(invite.place(), { host: HUB.host, room: ROOM, relayKey: RELAY_KEY });
  });

  it('shows the one device that waits from the start, and of several the one whose code was typed', async () => {
    const { invite, held } = open();
    assert.equal(invite.shown()?.device, undefined);
    const [first, second] = [await asked(held, 1), await asked(held, 2, phone(2), { email: 'bo@example.com' })];
    const code = await codeOf(invite, first);
    assert.deepEqual(invite.shown()?.device, { knock: askId(1), name: 'iPhone 1', email: 'ana@example.com' });
    const secondCode = await codeOf(invite, second);
    assert.equal(invite.shown()?.waiting, 2);
    assert.equal(invite.shown()?.device, undefined, 'which one is the person’s is not known');
    const typed = invite.type(shownCode(secondCode));
    assert.ok(typeof typed === 'object');
    assert.deepEqual([typed.knock, typed.email, typed.facts.key], [second.knock, 'bo@example.com', second.key]);
    assert.deepEqual(invite.shown()?.device, { knock: askId(2), name: 'iPhone 2', email: 'bo@example.com' });
    assert.equal(invite.type(otherThan(code, secondCode)), 'wrong');
    assert.equal(invite.shown()?.device, undefined, 'a wrong code after it shows none again');
  });

  it('forgets the code of a passkey’s earlier ask', async () => {
    const { invite, held } = open();
    const facts = phone(1);
    const before = await codeOf(invite, await asked(held, 1, facts));
    assert.ok(typeof invite.type(before) === 'object');
    const after = await codeOf(invite, await asked(held, 2, facts));
    assert.notEqual(before, after);
    assert.equal(invite.type(before), 'wrong');
    const typed = invite.type(after);
    assert.ok(typeof typed === 'object' && typed.knock === askId(2));
  });

  it('draws the salt again when it gives a code another device shows', async () => {
    const [first, second] = [channel(1), channel(2)];
    // two salts of these two channels that give one code, found by trying: a few thousand of each are enough
    const codes = new Map<string, Bytes>();
    const saltAt = (n: number): Bytes => {
      const salt = new Uint8Array(16);
      new DataView(salt.buffer).setUint32(0, n);
      return salt;
    };
    let pair: [Bytes, Bytes] | undefined;
    for (let n = 0; n < 5_000; n += 1) codes.set(await deviceCode(first, toBase64url(saltAt(n))), saltAt(n));
    for (let n = 0; pair === undefined && n < 5_000; n += 1) {
      const same = codes.get(await deviceCode(second, toBase64url(saltAt(n))));
      if (same !== undefined) pair = [same, saltAt(n)];
    }
    assert.ok(pair !== undefined);
    const free = new Uint8Array(16).fill(7);
    const { invite, held } = open(NOW + INVITE_MS, [new Uint8Array(16).fill(3), ...pair, free]);
    const code = await codeOf(invite, await asked(held, 1));
    const answer = await invite.knock(await asked(held, 2), none);
    assert.ok(answer.taken);
    assert.equal(answer.salt, toBase64url(free));
    assert.notEqual(await deviceCode(second, answer.salt), code);
  });

  it('keeps the first reason it ended for', () => {
    const { invite } = open();
    const ends: InviteEnd[] = ['off', 'late', { why: 'The hub closed.' }];
    for (const end of ends) invite.finish(end);
    assert.equal(invite.over, 'off');
  });
});
