import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { toBase64url } from '../extension/src/bytes.ts';
import { type FromDevice, fromDevice, said, TALK_MAX, type ToDevice, toDevice } from '../src/relay/device-talk.ts';

const filled = (size: number, byte: number): string => toBase64url(new Uint8Array(size).fill(byte));
const raw = (value: unknown): Uint8Array =>
  new TextEncoder().encode(typeof value === 'string' ? value : JSON.stringify(value));

const KNOCK: FromDevice = {
  t: 'knock',
  proof: filled(32, 1),
  name: 'iPhone',
  credential: filled(20, 2),
  alg: -7,
  key: filled(91, 3),
  shared: false,
};

describe('what a device and the relay say to each other', () => {
  it('is read as it was said', () => {
    for (const message of [{ t: 'hello', proof: filled(32, 1) }, KNOCK] as FromDevice[]) {
      assert.deepEqual(fromDevice(said(message)), message);
    }
    for (const message of [
      { t: 'ready', until: '2026-12-21T15:20:00.000Z' },
      { t: 'code', salt: filled(16, 4) },
      { t: 'added' },
      { t: 'over', why: 'taken' },
    ] as ToDevice[]) {
      assert.deepEqual(toDevice(said(message)), message);
    }
  });

  it('is read without the parts nobody named', () => {
    assert.deepEqual(fromDevice(raw({ ...KNOCK, email: 'me@example.com', knock: 'mine' })), KNOCK);
    assert.deepEqual(toDevice(raw({ t: 'added', code: '000000' })), { t: 'added' });
  });

  it('is nothing with a part missing or of another shape', () => {
    for (const part of ['proof', 'name', 'credential', 'alg', 'key', 'shared']) {
      assert.equal(fromDevice(raw({ ...KNOCK, [part]: undefined })), undefined, `no ${part}`);
      assert.equal(fromDevice(raw({ ...KNOCK, [part]: [] })), undefined, `${part} of another kind`);
    }
    for (const bad of [
      { ...KNOCK, name: 'a\nb' },
      { ...KNOCK, alg: 1.5 },
      { ...KNOCK, key: '' },
      { ...KNOCK, key: filled(1025, 1) },
      { ...KNOCK, t: 'answer' },
      { t: 'hello' },
      [KNOCK],
      'null',
      '{',
    ]) {
      assert.equal(fromDevice(raw(bad)), undefined, JSON.stringify(bad));
    }
    for (const bad of [
      { t: 'ready', until: 'soon' },
      { t: 'code', salt: filled(15, 1) },
      { t: 'over', why: 'because' },
      { t: 'over' },
      { t: 'hello', proof: filled(32, 1) },
    ]) {
      assert.equal(toDevice(raw(bad)), undefined, JSON.stringify(bad));
    }
  });

  it('is nothing when it is too long, or not text', () => {
    assert.equal(fromDevice(raw({ ...KNOCK, more: 'x'.repeat(TALK_MAX) })), undefined);
    assert.equal(fromDevice(Uint8Array.from([0xff, 0xfe])), undefined);
  });
});
