import assert from 'node:assert/strict';
import { createPrivateKey, createPublicKey } from 'node:crypto';
import { describe, it } from 'node:test';
import {
  answerChannel,
  type Channel,
  ChannelError,
  homePrologue,
  type KeyPair,
  newKeyPair,
  startChannel,
} from '../src/relay/noise.ts';

const bytes = (hex: string) => new Uint8Array(Buffer.from(hex, 'hex'));
const hex = (from: Uint8Array) => Buffer.from(from).toString('hex');
const text = (from: string) => new TextEncoder().encode(from);

/** The pair of a private key, its public half made by Node's own crypto. */
function pairOf(secret: string): KeyPair {
  const der = Buffer.concat([Buffer.from('302e020100300506032b656e04220420', 'hex'), Buffer.from(secret, 'hex')]);
  const spki = createPublicKey(createPrivateKey({ key: der, format: 'der', type: 'pkcs8' })).export({
    format: 'der',
    type: 'spki',
  });
  return { key: new Uint8Array(spki.subarray(-32)), secret: bytes(secret) };
}

/** The published example of Noise_NK_25519_AESGCM_SHA256, as cacophony and snow both carry it. */
const EXAMPLE = {
  prologue: '4a6f686e2047616c74',
  deviceOnce: '893e28b9dc6ca8d611ab664754b8ceb7bac5117349a4439a6b0569da977c464a',
  relayKey: '31e0303fd6418d2f8c0e78b91f22e8caed0fbe48656dcf4767e4834f701b8f62',
  relaySecret: '4a3acbfdb163dec651dfa3194dece676d437029c62a408b4c5ea9114246e4893',
  relayOnce: 'bbdb4cdbd309f1a1f2e1456967fe288cadd6f712d65dc7b7793d5e63da6b375b',
  hash: 'f8a87aa8add4fea6e33365b89637486c2f6564546ce29d1df9ce9abf78c507d7',
  first: {
    carries: '4c756477696720766f6e204d69736573',
    message:
      'ca35def5ae56cec33dc2036731ab14896bc4c75dbb07a61f879f8e3afa4c794475ab4d66d222457dd414bc5f296bc7b4078cc7d72af5192628b68bca7d28844b',
  },
  second: {
    carries: '4d757272617920526f746862617264',
    message:
      '95ebc60d2b1fa672c1f46a8aa265ef51bfe38e7ccb39ec5be34069f14480884303c7d89310502baa8299520ba451624c3c0492e2698f8d457c32400b91fd8a',
  },
  /** Then in turn: the device, the relay, the device, the relay. */
  rest: [
    ['462e20412e20486179656b', '304f70c37c93573099228016d54cb15213af94eb598d1b17df1153'],
    ['4361726c204d656e676572', 'a1bf6c954529f29b31d8ae9f67d2c18dbd332aa1a0918690c6d80b'],
    ['4a65616e2d426170746973746520536179', '2e8f3e51888360b2b2d83a64dde9943c7dd3c5e84ac7c4b4e2d5cfc025b6c854d3'],
    [
      '457567656e2042f6686d20766f6e2042617765726b',
      '8498bf41212a8b87c9eeb408274c75b3558fd0530865b5a7932d4b3af812d85b3df27e6f33',
    ],
  ],
} as const;

const PROLOGUE = homePrologue('pair.example.com', 'AAAAAAAAAAAAAAAAAAAAAA');

/** An open channel's two ends: the device's, then the relay's. */
async function ends(): Promise<[Channel, Channel]> {
  const relay = await newKeyPair();
  const device = await startChannel(PROLOGUE, relay.key);
  const answered = await answerChannel(PROLOGUE, relay, device.message);
  return [await device.finish(answered.message), answered.channel];
}

describe('the channel between a device and the relay', () => {
  it('writes and reads every message of the published example, byte for byte', async () => {
    const relay = pairOf(EXAMPLE.relaySecret);
    assert.equal(hex(relay.key), EXAMPLE.relayKey);
    const started = await startChannel(bytes(EXAMPLE.prologue), relay.key, {
      once: pairOf(EXAMPLE.deviceOnce),
      carries: bytes(EXAMPLE.first.carries),
    });
    assert.equal(hex(started.message), EXAMPLE.first.message);
    const answered = await answerChannel(bytes(EXAMPLE.prologue), relay, started.message, {
      once: pairOf(EXAMPLE.relayOnce),
      carries: bytes(EXAMPLE.second.carries),
    });
    assert.equal(hex(answered.message), EXAMPLE.second.message);
    const device = await started.finish(answered.message);
    assert.equal(hex(device.h), EXAMPLE.hash);
    assert.equal(hex(answered.channel.h), EXAMPLE.hash);
    for (const [at, [plain, sealed]] of EXAMPLE.rest.entries()) {
      const [from, to] = at % 2 === 0 ? [device, answered.channel] : [answered.channel, device];
      assert.equal(hex(await from.seal(bytes(plain))), sealed);
      assert.equal(hex(await to.open(bytes(sealed))), plain);
    }
  });

  it('opens between two sides with new keys, whose hash is theirs alone', async () => {
    const [device, relay] = await ends();
    assert.equal(hex(device.h), hex(relay.h));
    assert.notEqual(hex(device.h), hex((await ends())[0].h));
    assert.deepEqual(await relay.open(await device.seal(text('{"t":"hello"}'))), text('{"t":"hello"}'));
    assert.deepEqual(await device.open(await relay.seal(text('{"t":"ready"}'))), text('{"t":"ready"}'));
  });

  it('is refused by a relay with another key, for another room or hub, and when a message was changed', async () => {
    const relay = await newKeyPair();
    const device = await startChannel(PROLOGUE, relay.key);
    await assert.rejects(answerChannel(PROLOGUE, await newKeyPair(), device.message), ChannelError);
    for (const other of [
      homePrologue('pair.example.org', 'AAAAAAAAAAAAAAAAAAAAAA'),
      homePrologue('pair.example.com', 'BAAAAAAAAAAAAAAAAAAAAA'),
    ]) {
      await assert.rejects(answerChannel(other, relay, device.message), ChannelError);
    }
    for (const at of [0, 40]) {
      const changed = device.message.slice();
      changed[at] = (changed[at] ?? 0) ^ 1;
      await assert.rejects(answerChannel(PROLOGUE, relay, changed), ChannelError);
    }
    const { message } = await answerChannel(PROLOGUE, relay, device.message);
    for (const at of [0, 40]) {
      const changed = message.slice();
      changed[at] = (changed[at] ?? 0) ^ 1;
      const again = await startChannel(PROLOGUE, relay.key);
      await assert.rejects(again.finish(changed), ChannelError);
    }
  });

  it('refuses a message too short, one that carries something, and a key that shares nothing', async () => {
    const relay = await newKeyPair();
    for (const short of [new Uint8Array(0), new Uint8Array(47), new Uint8Array(65_536)]) {
      await assert.rejects(answerChannel(PROLOGUE, relay, short), ChannelError);
    }
    const carrying = await startChannel(PROLOGUE, relay.key, { carries: text('early') });
    await assert.rejects(answerChannel(PROLOGUE, relay, carrying.message), ChannelError);
    await assert.rejects(startChannel(PROLOGUE, new Uint8Array(32)), ChannelError, 'a relay key of 0');
    await assert.rejects(answerChannel(PROLOGUE, relay, new Uint8Array(48)), ChannelError, 'a device key of 0');
  });

  for (const [what, frames] of [
    ['changed', ([first]: Uint8Array[]) => [Uint8Array.from(first ?? [], (byte, at) => (at === 3 ? byte ^ 1 : byte))]],
    ['cut', ([first]: Uint8Array[]) => [(first ?? new Uint8Array(0)).slice(0, -1)]],
    ['shorter than its seal', () => [new Uint8Array(15)]],
    ['out of its order', ([, second]: Uint8Array[]) => [second ?? new Uint8Array(0)]],
  ] as const) {
    it(`fails on a frame ${what}, and opens and seals nothing after it`, async () => {
      const [device, relay] = await ends();
      const sent = [await device.seal(text('one')), await device.seal(text('two'))];
      for (const frame of frames(sent)) await assert.rejects(relay.open(frame), ChannelError);
      for (const frame of sent) await assert.rejects(relay.open(frame), ChannelError);
      await assert.rejects(relay.seal(text('three')), ChannelError);
    });
  }

  it('fails on a frame sent twice, and on one sent back to its own side', async () => {
    const [device, relay] = await ends();
    const sent = await device.seal(text('one'));
    await relay.open(sent);
    await assert.rejects(relay.open(sent), ChannelError);
    const [other] = await ends();
    const own = await other.seal(text('one'));
    await assert.rejects(other.open(own), ChannelError);
  });

  it('keeps the order in which its messages were asked, and what they said then', async () => {
    const [device, relay] = await ends();
    const reused = text('0');
    const sealing = Array.from({ length: 40 }, (_, at) => {
      reused[0] = 48 + (at % 10);
      return device.seal(at % 2 === 0 ? reused : new Uint8Array(30_000).fill(48 + (at % 10)));
    });
    const opened = await Promise.all((await Promise.all(sealing)).map((frame) => relay.open(frame)));
    assert.deepEqual(
      opened.map(([first]) => first),
      Array.from({ length: 40 }, (_, at) => 48 + (at % 10)),
    );
  });

  it('refuses to seal more than one message holds', async () => {
    const [device] = await ends();
    await assert.rejects(device.seal(new Uint8Array(65_520)), ChannelError);
  });
});
