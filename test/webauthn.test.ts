// A passkey's answer, and the text it signs (0.22.0): each rule that refuses, alone.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { fromBase64url, toBase64url } from '../extension/src/bytes.ts';
import {
  allowChallenge,
  allowText,
  type DeviceAllow,
  type DeviceWrite,
  enterChallenge,
  isNonce,
  newNonce,
  removeChallenge,
  type Signing,
  writeChallenge,
  writeText,
} from '../extension/src/device-allow.ts';
import { RS256 } from '../extension/src/device-knock.ts';
import { assertionHolds, assertionIn } from '../extension/src/webauthn.ts';
import { FakePasskey, type Wrong } from './fake-passkey.ts';

const HOST = 'pair.example.com';
const filled = (size: number, byte: number): string => toBase64url(new Uint8Array(size).fill(byte));
const SIGNING: Signing = {
  host: HOST,
  room: filled(16, 1),
  key: filled(32, 2),
  h: filled(32, 3),
  credential: filled(20, 4),
};
const WRITE: DeviceWrite = {
  pairing: filled(16, 5),
  agent: 'research-bot',
  site: 'crm.example.com',
  nonce: filled(16, 7),
};
const ALLOW: DeviceAllow = {
  link: filled(16, 5),
  agent: 'research-bot',
  agentKey: filled(32, 6),
  nonce: filled(16, 7),
  grant: {
    sites: [
      { host: 'docs.example.com', write: false },
      { host: 'crm.example.com', write: true },
    ],
    forMs: 3_600_000,
    writeNow: ['crm.example.com'],
  },
};
const phone = new FakePasskey();
const kept = (passkey: FakePasskey, count = 0) => ({ alg: passkey.alg, key: passkey.key, count });

describe("a passkey's answer", () => {
  it('holds with a key of either kind, and gives the count to keep', async () => {
    const challenge = await allowChallenge(SIGNING, ALLOW);
    for (const passkey of [phone, new FakePasskey(RS256)]) {
      assert.deepEqual(await assertionHolds(kept(passkey), HOST, challenge, passkey.answer(HOST, challenge)), {
        count: 0,
      });
      const counted = passkey.answer(HOST, challenge, { count: 8 });
      assert.deepEqual(await assertionHolds(kept(passkey, 7), HOST, challenge, counted), { count: 8 });
    }
  });

  it('holds whatever its two numbers are, as a key signs a hundred times', async () => {
    const challenge = await enterChallenge(SIGNING.h);
    for (let nth = 0; nth < 100; nth += 1) {
      assert.ok(await assertionHolds(kept(phone), HOST, challenge, phone.answer(HOST, challenge)), `answer ${nth}`);
    }
  });

  it('is refused with one part of it wrong', async () => {
    const challenge = await allowChallenge(SIGNING, ALLOW);
    const refused = async (wrong: Wrong, why: string, count = 0): Promise<void> => {
      const answer = phone.answer(HOST, challenge, wrong);
      assert.equal(await assertionHolds(kept(phone, count), HOST, challenge, answer), undefined, why);
    };
    await refused({ client: { type: 'webauthn.create' } }, 'made, not used');
    await refused({ client: { origin: 'https://pair.example.com.evil.example' } }, 'another origin');
    await refused({ client: { origin: 'http://pair.example.com' } }, 'not https');
    await refused({ client: { origin: 'https://pair.example.com:8443' } }, 'another port');
    await refused({ client: { crossOrigin: true } }, 'in a frame of another site');
    await refused({ client: { crossOrigin: 'no' } }, 'a word where yes or no goes');
    await refused({ client: { topOrigin: 'https://evil.example' } }, 'under another site');
    await refused({ client: { challenge: filled(32, 9) } }, 'another challenge');
    await refused({ host: 'example.com' }, "a parent address's passkey");
    await refused({ flags: 0x01 }, 'the person not checked');
    await refused({ flags: 0x04 }, 'nobody there');
    await refused({ flags: 0x45, more: new Uint8Array(60) }, 'a new key in it');
    await refused({ more: Uint8Array.from([1]) }, 'bytes nobody named');
    await refused({ count: 7 }, 'a count that stands', 7);
    await refused({ count: 6 }, 'a count that went back', 7);
    await refused({ count: 0 }, 'a count that stopped', 7);
  });

  it('is refused of another key, for another text, or changed after it was signed', async () => {
    const challenge = await allowChallenge(SIGNING, ALLOW);
    const answer = phone.answer(HOST, challenge);
    const other = new FakePasskey();
    assert.equal(await assertionHolds(kept(other), HOST, challenge, answer), undefined, 'another passkey');
    assert.equal(await assertionHolds({ ...kept(phone), alg: RS256 }, HOST, challenge, answer), undefined, 'its kind');
    assert.equal(await assertionHolds({ ...kept(phone), alg: 0 }, HOST, challenge, answer), undefined, 'no kind');
    assert.equal(await assertionHolds({ ...kept(phone), key: 'AAAA' }, HOST, challenge, answer), undefined, 'no key');
    assert.equal(await assertionHolds(kept(phone), 'evil.example', challenge, answer), undefined, 'another hub');
    const sig = fromBase64url(answer.sig);
    assert.ok(sig);
    const wrongSigs = [sig.map((byte, at) => (at === 40 ? byte ^ 1 : byte)), sig.subarray(0, -1), new Uint8Array(64)];
    for (const wrong of wrongSigs) {
      const changed = { ...answer, sig: toBase64url(wrong) };
      assert.equal(await assertionHolds(kept(phone), HOST, challenge, changed), undefined);
    }
  });

  it('is read only when each part has its shape', async () => {
    const answer = phone.answer(HOST, await enterChallenge(SIGNING.h));
    assert.deepEqual(assertionIn({ ...answer, more: 1 }), answer);
    for (const wrong of [
      undefined,
      [],
      { ...answer, sig: undefined },
      { ...answer, sig: '' },
      { ...answer, client: 'not base64url!' },
      { ...answer, client: 'A'.repeat(4000) },
      { ...answer, auth: filled(36, 1) },
    ]) {
      assert.equal(assertionIn(wrong), undefined, JSON.stringify(wrong)?.slice(0, 60));
    }
  });
});

describe('the text a device signs', () => {
  it('says all of an Allow, sites in one order', () => {
    assert.equal(
      allowText(SIGNING, ALLOW),
      [
        'tabrika-device-allow/1',
        HOST,
        SIGNING.room,
        SIGNING.key,
        SIGNING.h,
        SIGNING.credential,
        ALLOW.link,
        'research-bot',
        ALLOW.agentKey,
        ALLOW.nonce,
        'crm.example.com=change+skip,docs.example.com=read',
        '3600000',
        '',
      ].join('\n'),
    );
  });

  it('says all of a first change, and is another text when any part of it is another', () => {
    assert.equal(
      writeText(SIGNING, WRITE),
      [
        'tabrika-device-write/1',
        ...[HOST, SIGNING.room, SIGNING.key, SIGNING.h, SIGNING.credential],
        ...[WRITE.pairing, 'research-bot', 'crm.example.com', WRITE.nonce],
      ].join('\n'),
    );
    const texts = [
      writeText(SIGNING, WRITE),
      ...(['host', 'room', 'key', 'h', 'credential'] as const).map((part) =>
        writeText({ ...SIGNING, [part]: 'x' }, WRITE),
      ),
      ...(['pairing', 'agent', 'site', 'nonce'] as const).map((part) => writeText(SIGNING, { ...WRITE, [part]: 'x' })),
    ];
    assert.equal(new Set(texts).size, texts.length);
    assert.throws(() => writeText(SIGNING, { ...WRITE, site: 'a\nb' }));
  });

  it('is another text when any part of it is another', async () => {
    const [crm, docs] = [
      { host: 'crm.example.com', write: true },
      { host: 'docs.example.com', write: false },
    ];
    const { writeNow: _, ...unticked } = ALLOW.grant;
    const texts = [
      allowText(SIGNING, ALLOW),
      ...(['host', 'room', 'key', 'h', 'credential'] as const).map((part) =>
        allowText({ ...SIGNING, [part]: 'x' }, ALLOW),
      ),
      ...(['link', 'agent', 'agentKey', 'nonce', 'name'] as const).map((part) =>
        allowText(SIGNING, { ...ALLOW, [part]: 'x' }),
      ),
      allowText(SIGNING, { ...ALLOW, grant: unticked }),
      allowText(SIGNING, { ...ALLOW, grant: { ...unticked, forMs: 60_000 } }),
      allowText(SIGNING, { ...ALLOW, grant: { ...unticked, sites: [crm] } }),
      allowText(SIGNING, { ...ALLOW, grant: { ...unticked, sites: [{ ...crm, write: false }, docs] } }),
    ];
    assert.equal(new Set(texts).size, texts.length);
    const challenges = [
      await allowChallenge(SIGNING, ALLOW),
      await removeChallenge(SIGNING, filled(20, 8)),
      await removeChallenge(SIGNING, filled(20, 9)),
      await writeChallenge(SIGNING, WRITE),
      await enterChallenge(SIGNING.h),
    ];
    assert.equal(new Set(challenges.map(toBase64url)).size, challenges.length);
  });

  it('is none with a break or a mark of its own in a part', () => {
    assert.throws(() => allowText(SIGNING, { ...ALLOW, name: 'a\nb' }));
    assert.throws(() => allowText(SIGNING, { ...ALLOW, name: 'a b' }));
    for (const host of ['a=change', 'a,b', 'a+skip', 'a b']) {
      assert.throws(() => allowText(SIGNING, { ...ALLOW, grant: { sites: [{ host, write: false }], forMs: 60_000 } }));
    }
  });

  it('names its browser by a number nobody drew before', () => {
    assert.ok(isNonce(newNonce()));
    assert.notEqual(newNonce(), newNonce());
    for (const wrong of ['', filled(15, 1), filled(17, 1), 7, undefined]) assert.equal(isNonce(wrong), false);
  });
});
