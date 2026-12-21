import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { toBase64url } from '../extension/src/bytes.ts';
import {
  ENDPOINT_MAX,
  type FromDevice,
  fromDevice,
  pushId,
  said,
  TALK_MAX,
  type ToDevice,
  toDevice,
} from '../src/relay/device-talk.ts';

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

const ID = filled(16, 5);
const OTHER = filled(16, 6);
const T = '2026-12-21T15:20:00.000Z';
const ASSERTION = { client: filled(120, 1), auth: filled(37, 2), sig: filled(70, 3) };
const CRM = { host: 'crm.example.com', write: true };
const DOCS = { host: 'docs.example.com', write: false };
const LINK = { id: ID, code: filled(32, 7), agent: 'research-bot', forMs: 3_600_000, sites: 'w:crm.example.com' };
const ALLOW: FromDevice = {
  t: 'allow',
  link: ID,
  browser: OTHER,
  grant: { sites: [CRM, DOCS], forMs: 3_600_000, writeNow: ['crm.example.com'] },
  name: 'Research bot',
  assertion: ASSERTION,
};
const OPEN: ToDevice = {
  t: 'ask',
  ask: {
    link: ID,
    state: 'open',
    agent: 'research-bot',
    agentKey: filled(32, 8),
    until: T,
    sites: [CRM, DOCS],
    forMs: 3_600_000,
    takers: [
      { browser: OTHER, known: { name: 'research-bot', since: T }, nonce: filled(16, 9) },
      { browser: ID, nonce: filled(16, 10) },
    ],
    code: 'wrong',
    triesLeft: 2,
    failed: 'late',
  },
};
const HOME: ToDevice = {
  t: 'home',
  device: 'iPhone',
  browsers: [{ id: OTHER, name: 'Work laptop', open: true }],
  waiting: [{ link: ID, agent: 'research-bot', until: T }],
  working: [
    { pairing: ID, agent: 'invoice-helper', until: T, browser: OTHER, sites: [DOCS], more: 3, from: 'iPhone' },
    { pairing: OTHER, agent: 'research-bot', until: T, browser: OTHER, sites: [] },
  ],
  devices: [{ credential: filled(20, 2), name: 'iPhone', added: T, used: T, own: true }],
};

const WRITE = { pairing: ID, agent: 'research-bot', name: 'My bot', browser: OTHER, site: 'crm.example.com', until: T };
const WAITS = { ...WRITE, state: 'open', ends: T, nonce: filled(16, 11) };

/** Where a browser takes notifications, by its shape: whether it is an address of a push service is push.ts's to say. */
const PUSH = { endpoint: 'https://push.example.com/x', p256dh: filled(65, 4), auth: filled(16, 5) };

describe('what a device that was added and the relay say to each other', () => {
  it('is read as it was said', () => {
    for (const message of [
      { t: 'here' },
      { t: 'enter', credential: filled(20, 2), assertion: ASSERTION },
      { t: 'remove', credential: filled(20, 3), assertion: ASSERTION },
      { t: 'open', link: LINK },
      { t: 'open', link: { id: ID } },
      { t: 'code', link: ID, typed: '482915' },
      { t: 'fresh', link: ID },
      { t: 'refuse', link: ID },
      { t: 'stop', pairing: ID },
      { t: 'write', pairing: ID, site: 'crm.example.com', assertion: ASSERTION },
      { t: 'keep', pairing: ID, site: '[fd00::1]' },
      { t: 'numbers' },
      { t: 'push', to: PUSH },
      { t: 'push', to: { ...PUSH, endpoint: 'x'.repeat(ENDPOINT_MAX) } },
      { t: 'push' },
      { t: 'seen' },
      ALLOW,
    ] as FromDevice[]) {
      assert.deepEqual(fromDevice(said(message)), message);
    }
    for (const message of [
      { t: 'sign' },
      { t: 'no' },
      HOME,
      { ...HOME, writes: [] },
      { ...HOME, push: { key: PUSH.p256dh } },
      { ...HOME, push: { key: PUSH.p256dh, id: ID } },
      { ...HOME, push: { key: PUSH.p256dh, id: ID, refused: true } },
      {
        ...HOME,
        writes: [
          WAITS,
          { ...WAITS, failed: 'late' },
          { ...WRITE, state: 'allowed', here: true },
          { ...WRITE, state: 'kept', here: false },
          { ...WRITE, state: 'late', here: false },
        ],
      },
      OPEN,
      { t: 'ask', ask: { link: ID, state: 'checking' } },
      { t: 'ask', ask: { link: ID, state: 'refused', by: 'iPad' } },
      { t: 'ask', ask: { link: ID, state: 'ended', why: 'left' } },
      { t: 'ask', ask: { link: ID, state: 'computer', agent: 'helper-bot', until: T, strangers: ['Work laptop'] } },
      { t: 'ask', ask: { link: ID, state: 'answered', agent: 'research-bot' } },
      {
        t: 'ask',
        ask: {
          link: ID,
          state: 'allowed',
          agent: 'research-bot',
          by: 'iPhone',
          browser: 'Work laptop',
          pairing: ID,
          until: T,
          sites: [CRM],
          writeNow: ['crm.example.com'],
        },
      },
    ] as ToDevice[]) {
      assert.deepEqual(toDevice(said(message)), message);
    }
  });

  it('is read without a part it does not know, so that a page of an earlier version goes on with a later relay', () => {
    const push = { key: PUSH.p256dh };
    const later = { ...HOME, later: [1], writes: [{ ...WAITS, later: { of: 1 } }], push: { ...push, later: 1 } };
    assert.deepEqual(toDevice(said(later as unknown as ToDevice)), { ...HOME, writes: [WAITS], push });
    const more = { t: 'push', to: { ...PUSH, expirationTime: null }, email: 'me@example.com' };
    assert.deepEqual(fromDevice(raw(more)), { t: 'push', to: PUSH });
  });

  it('names a push address by 16 bytes that say nothing of it', async () => {
    assert.equal(await pushId('https://web.push.apple.com/x'), await pushId('https://web.push.apple.com/x'));
    assert.match(await pushId('https://web.push.apple.com/x'), /^[\w-]{22}$/);
    assert.notEqual(await pushId('https://web.push.apple.com/x'), await pushId('https://web.push.apple.com/y'));
  });

  it('fits one message with the longest sites a link may ask', () => {
    const long = (at: number): string => `${'a'.repeat(60)}.${'b'.repeat(60)}.${'c'.repeat(60)}.s${at}.example`;
    const sites = Array.from({ length: 20 }, (_, at) => ({ host: long(at), write: true }));
    const open = OPEN as Extract<ToDevice, { t: 'ask' }>;
    const message = { ...open, ask: { ...open.ask, sites } } as ToDevice;
    assert.ok(said(message).length < TALK_MAX);
    assert.deepEqual(toDevice(said(message)), message);
  });

  it('is nothing with a part missing or of another shape', () => {
    const { ask } = OPEN as Extract<ToDevice, { t: 'ask' }>;
    for (const bad of [
      { t: 'enter', credential: filled(20, 2) },
      { t: 'enter', credential: 'x', assertion: ASSERTION },
      { t: 'open', link: { ...LINK, code: undefined } },
      { t: 'open', link: { ...LINK, forMs: 1 } },
      { t: 'open', link: { ...LINK, agent: 'a b' } },
      { t: 'open', link: { ...LINK, sites: '' } },
      { t: 'code', link: ID, typed: '482 915' },
      { t: 'stop', pairing: 'all' },
      { t: 'write', pairing: ID, site: 'crm.example.com' },
      { t: 'write', pairing: 'all', site: 'crm.example.com', assertion: ASSERTION },
      { t: 'write', pairing: ID, site: 'A b', assertion: ASSERTION },
      { t: 'keep', pairing: ID },
      { t: 'push', to: null },
      { t: 'push', to: PUSH.endpoint },
      { t: 'push', to: { ...PUSH, endpoint: '' } },
      { t: 'push', to: { ...PUSH, endpoint: 7 } },
      { t: 'push', to: { ...PUSH, endpoint: 'x'.repeat(ENDPOINT_MAX + 1) } },
      { t: 'push', to: { ...PUSH, p256dh: filled(64, 4) } },
      { t: 'push', to: { ...PUSH, p256dh: `${PUSH.p256dh}=` } },
      { t: 'push', to: { ...PUSH, auth: filled(17, 5) } },
      { t: 'push', to: { endpoint: PUSH.endpoint, p256dh: PUSH.p256dh } },
      { ...ALLOW, browser: undefined },
      { ...ALLOW, assertion: undefined },
      { ...ALLOW, name: 'a\nb' },
      { ...ALLOW, grant: { sites: [], forMs: 3_600_000 } },
      { ...ALLOW, grant: { sites: [CRM, CRM], forMs: 3_600_000 } },
      { ...ALLOW, grant: { sites: [{ host: 'A b', write: true }], forMs: 3_600_000 } },
      { ...ALLOW, grant: { sites: [CRM], forMs: 3_600_000, writeNow: 'all' } },
      { ...ALLOW, grant: { sites: [CRM], forMs: 8 * 24 * 3_600_000 } },
    ]) {
      assert.equal(fromDevice(raw(bad)), undefined, JSON.stringify(bad));
    }
    for (const bad of [
      { ...HOME, device: undefined },
      { ...HOME, browsers: [{ id: OTHER, name: 'a\u202eb', open: true }] },
      { ...HOME, waiting: Array.from({ length: 101 }, () => ({ link: ID, agent: 'a', until: T })) },
      { ...HOME, working: [{ pairing: ID }] },
      { ...HOME, push: null },
      { ...HOME, push: {} },
      { ...HOME, push: { key: filled(64, 4) } },
      { ...HOME, push: { key: PUSH.p256dh, id: PUSH.endpoint } },
      { ...HOME, push: { key: PUSH.p256dh, refused: false } },
      { ...HOME, writes: 'none' },
      { ...HOME, writes: [{ ...WAITS, nonce: 'x' }] },
      { ...HOME, writes: [{ ...WAITS, ends: undefined }] },
      { ...HOME, writes: [{ ...WAITS, failed: 'because' }] },
      { ...HOME, writes: [{ ...WAITS, site: 'A b' }] },
      { ...HOME, writes: [{ ...WAITS, name: 'a\u202eb' }] },
      { ...HOME, writes: [{ ...WRITE, state: 'allowed' }] },
      { ...HOME, writes: [{ ...WRITE, state: 'done', here: true }] },
      { t: 'ask', ask: { ...ask, takers: [] } },
      { t: 'ask', ask: { ...ask, takers: [{ browser: OTHER, nonce: 'x' }] } },
      { t: 'ask', ask: { ...ask, code: 'maybe' } },
      { t: 'ask', ask: { ...ask, failed: 'because' } },
      { t: 'ask', ask: { ...ask, state: 'done' } },
      { t: 'ask', ask: { link: ID, state: 'ended', why: 'because' } },
      { t: 'ask' },
    ]) {
      assert.equal(toDevice(raw(bad)), undefined, JSON.stringify(bad).slice(0, 200));
    }
  });
});
