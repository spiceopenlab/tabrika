import assert from 'node:assert/strict';
import { createHash, createHmac, generateKeyPairSync } from 'node:crypto';
import { describe, it } from 'node:test';
import { fromBase64url, toBase64url } from '../extension/src/bytes.ts';
import {
  DEVICE_NAME_MAX,
  type DeviceFacts,
  deviceCode,
  ES256,
  goodKey,
  goodName,
  helloHolds,
  helloProof,
  type Invite,
  inviteLink,
  isCredential,
  knockHolds,
  knockProof,
  newSalt,
  newSecret,
  passkeyChallenge,
  RS256,
  readInvite,
  shownCode,
} from '../extension/src/device-knock.ts';

const filled = (size: number, byte: number): string => toBase64url(new Uint8Array(size).fill(byte));
const spki = (key: { export: (as: { format: 'der'; type: 'spki' }) => Buffer }): string =>
  key.export({ format: 'der', type: 'spki' }).toString('base64url');
const p256 = (): string => spki(generateKeyPairSync('ec', { namedCurve: 'P-256' }).publicKey);
const rsa = (modulusLength: number, publicExponent?: number): string =>
  spki(
    generateKeyPairSync('rsa', { modulusLength, ...(publicExponent === undefined ? {} : { publicExponent }) })
      .publicKey,
  );

const INVITE: Invite = {
  host: 'pair.example.com',
  room: filled(16, 1),
  key: filled(32, 2),
  secret: new Uint8Array(16).fill(3),
};
const H = filled(32, 4);
const FACTS: DeviceFacts = { name: 'iPhone', credential: filled(20, 5), alg: ES256, key: p256(), shared: true };

describe("an invite's link", () => {
  it('opens as the invite it was made of, with its hub’s name', () => {
    const link = inviteLink(INVITE, 'Work · été');
    assert.ok(link.startsWith('https://pair.example.com/add#'));
    assert.deepEqual(readInvite('pair.example.com', new URL(link).hash.slice(1)), {
      invite: INVITE,
      name: 'Work · été',
    });
    assert.deepEqual(readInvite('pair.example.com', new URL(inviteLink(INVITE)).hash.slice(1)), { invite: INVITE });
  });

  it('leaves out a name that would make it too long', () => {
    const link = inviteLink({ ...INVITE, host: `${'a'.repeat(60)}.example.com` }, 'n'.repeat(200));
    assert.deepEqual(readInvite('x', new URL(link).hash.slice(1)), { invite: { ...INVITE, host: 'x' } });
    assert.ok(link.length <= 300);
  });

  it('is no invite when a part is missing, cut, of another form or one too many', () => {
    const part = new URL(inviteLink(INVITE)).hash.slice(1);
    const [room = '', key = '', secret = ''] = part.split('.');
    for (const bad of [
      '',
      room,
      `${room}.${key}`,
      `${room}.${key}.`,
      `${room.slice(1)}.${key}.${secret}`,
      `${room}.${key.slice(1)}.${secret}`,
      `${room}.${key}.${secret.slice(1)}`,
      `${room}.${key}.${secret}=`,
      `${room.slice(0, -1)}/.${key}.${secret}`,
      `${part}.${filled(4, 65)}.more`,
      `${part}.${'A'.repeat(400)}`,
    ]) {
      assert.equal(readInvite('pair.example.com', bad), undefined, bad);
    }
  });

  it('drops a name that is no plain text, and keeps the invite', () => {
    const part = new URL(inviteLink(INVITE)).hash.slice(1);
    for (const name of ['a\nb', '‮evil', '\u0007']) {
      const named = `${part}.${toBase64url(new TextEncoder().encode(name))}`;
      assert.deepEqual(readInvite('pair.example.com', named), { invite: INVITE });
    }
  });

  it('has a secret of its own each time', () => {
    assert.notDeepEqual(newSecret(), newSecret());
    assert.equal(newSecret().length, 16);
  });
});

describe('what a device proves', () => {
  it('is what HMAC-SHA-256 gives of its lines, as Node makes it', async () => {
    const lines = ['tabrika-device/1', INVITE.host, INVITE.room, INVITE.key, H];
    const facts = [FACTS.credential, '-7', FACTS.key, 'shared', 'iPhone'];
    const expected = createHmac('sha256', INVITE.secret)
      .update([...lines, ...facts].join('\n'))
      .digest('base64url');
    assert.equal(await knockProof(INVITE, H, FACTS), expected);
  });

  it('holds for the invite, the channel and the facts it was made of', async () => {
    assert.equal(await helloHolds(INVITE, H, await helloProof(INVITE, H)), true);
    assert.equal(await knockHolds(INVITE, H, FACTS, await knockProof(INVITE, H, FACTS)), true);
    const own = { ...FACTS, shared: false, alg: RS256, key: rsa(2048) };
    assert.equal(await knockHolds(INVITE, H, own, await knockProof(INVITE, H, own)), true);
  });

  for (const [what, invite, h, facts] of [
    ['another secret', { secret: new Uint8Array(16).fill(9) }, H, {}],
    ['another hub', { host: 'pair.example.org' }, H, {}],
    ['another room', { room: filled(16, 9) }, H, {}],
    ['another key of the relay', { key: filled(32, 9) }, H, {}],
    ['another channel', {}, filled(32, 9), {}],
    ['another name', {}, H, { name: 'iPad' }],
    ['another passkey', {}, H, { credential: filled(20, 9) }],
    ['another public key', {}, H, { key: p256() }],
    ['a passkey said to be its own', {}, H, { shared: false }],
  ] as const) {
    it(`does not hold for ${what}`, async () => {
      const proof = await knockProof(INVITE, H, FACTS);
      assert.equal(await knockHolds({ ...INVITE, ...invite }, h, { ...FACTS, ...facts }, proof), false);
      const hello = await helloProof(INVITE, H);
      const same = Object.keys(invite).length === 0 && h === H;
      assert.equal(await helloHolds({ ...INVITE, ...invite }, h, hello), same);
    });
  }

  it('is not the other proof, nor a part of one, nor anything but text', async () => {
    const [hello, knock] = [await helloProof(INVITE, H), await knockProof(INVITE, H, FACTS)];
    assert.equal(await helloHolds(INVITE, H, knock), false);
    assert.equal(await knockHolds(INVITE, H, FACTS, hello), false);
    for (const bad of ['', knock.slice(0, 20), `${knock}A`, undefined, 7, {}]) {
      assert.equal(await knockHolds(INVITE, H, FACTS, bad), false);
      assert.equal(await helloHolds(INVITE, H, bad), false);
    }
    assert.equal(await helloHolds(INVITE, 'short', await helloProof(INVITE, 'short')), false);
  });

  it('counts for nothing when what it covers may not be a device, however well it is signed', async () => {
    for (const facts of [
      { name: 'a\nb' },
      { name: '' },
      { name: ' iPhone' },
      { credential: filled(15, 1) },
      { credential: 'not base64url!' },
      { alg: RS256 },
      { alg: -8 },
      { key: rsa(2048) },
      { shared: 'yes' as unknown as boolean },
    ]) {
      const all = { ...FACTS, ...facts };
      assert.equal(await knockHolds(INVITE, H, all, await knockProof(INVITE, H, all)), false, JSON.stringify(facts));
    }
  });
});

describe('what a device may be', () => {
  it('has a name of plain characters', () => {
    for (const name of ['iPhone', 'Léa’s phone', '電話', 'x'.repeat(DEVICE_NAME_MAX), '📱'.repeat(DEVICE_NAME_MAX)]) {
      assert.equal(goodName(name), true, name);
    }
    const [bidi, zero, line, para] = ['‮phone', 'pho​ne', 'a b', 'a b'];
    for (const name of ['', ' ', 'a ', 'a\tb', bidi, zero, line, para, '\uD800', 'x'.repeat(DEVICE_NAME_MAX + 1), 7]) {
      assert.equal(goodName(name), false, JSON.stringify(name));
    }
  });

  it('has a passkey id of 16 to 1023 bytes', () => {
    for (const [size, good] of [
      [15, false],
      [16, true],
      [1023, true],
      [1024, false],
    ] as const) {
      assert.equal(isCredential(filled(size, 7)), good, String(size));
    }
    assert.equal(isCredential(undefined), false);
  });

  it('has a key of the kind it says, strong enough and in its one form', async () => {
    assert.equal(await goodKey(ES256, p256()), true);
    assert.equal(await goodKey(RS256, rsa(2048)), true);
    assert.equal(await goodKey(ES256, rsa(2048)), false);
    assert.equal(await goodKey(RS256, p256()), false);
    assert.equal(await goodKey(RS256, rsa(1024)), false, 'too short');
    assert.equal(await goodKey(RS256, rsa(2048, 3)), false, 'an exponent of 3');
    assert.equal(await goodKey(ES256, spki(generateKeyPairSync('ec', { namedCurve: 'P-384' }).publicKey)), false);
    assert.equal(await goodKey(-8, spki(generateKeyPairSync('ed25519').publicKey)), false);
    const der = fromBase64url(p256()) ?? new Uint8Array(0);
    assert.equal(await goodKey(ES256, toBase64url(Uint8Array.from([...der, 0]))), false, 'a byte too many');
    assert.equal(await goodKey(ES256, 'nothing'), false);
  });
});

describe('the code both screens show', () => {
  it('is drawn from the channel and the salt, six digits', async () => {
    const salt = filled(16, 6);
    const label = Buffer.from('tabrika-device-code/1');
    const digest = createHash('sha256')
      .update(Buffer.concat([label, Buffer.alloc(32, 4), Buffer.alloc(16, 6)]))
      .digest();
    const code = await deviceCode(H, salt);
    assert.equal(code, String(digest.readUInt32BE(0) % 1_000_000).padStart(6, '0'));
    assert.match(code, /^\d{6}$/);
    assert.equal(shownCode('004215'), '004 215');
    assert.notEqual(code, await deviceCode(filled(32, 5), salt));
    assert.notEqual(code, await deviceCode(H, filled(16, 7)));
  });

  it('keeps its zeros in front', async () => {
    for (let at = 0; at < 400; at += 1) {
      const salt = toBase64url(Uint8Array.from({ length: 16 }, (_, place) => (place === 0 ? at % 256 : at >> 8)));
      assert.match(await deviceCode(H, salt), /^\d{6}$/);
    }
  });

  it('is of nothing but a channel and a salt', async () => {
    await assert.rejects(deviceCode('short', filled(16, 6)));
    await assert.rejects(deviceCode(H, filled(15, 6)));
    assert.notDeepEqual(newSalt(), newSalt());
  });

  it('ties a new passkey to its channel', async () => {
    const label = Buffer.from('tabrika-device-passkey/1');
    const expected = createHash('sha256')
      .update(Buffer.concat([label, Buffer.alloc(32, 4)]))
      .digest('base64url');
    assert.equal(toBase64url(await passkeyChallenge(H)), expected);
    await assert.rejects(passkeyChallenge('short'));
  });
});
