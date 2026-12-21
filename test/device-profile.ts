// A browser profile with hubs, the relay's side of its link and a phone that scans its invite: what
// test/home-devices.test.ts drives. The phone and the relay hold here only what each holds in truth: the phone the link,
// the relay its own ids, and the person the code the phone shows.
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { toBase64url } from '../extension/src/bytes.ts';
import {
  type DeviceFacts,
  deviceCode,
  ES256,
  type Invite,
  knockProof,
  readInvite,
} from '../extension/src/device-knock.ts';
import type { HomeAdding, HomeState } from '../extension/src/home.ts';
import type { Device, DeviceChange, DeviceKnock, Hub } from '../extension/src/protocol.ts';
import { events, pass, settled, startWorker, type Worker } from './fake-worker.ts';

export const hub = (letter: string, name: string): Hub => ({
  id: letter.repeat(22),
  name,
  host: `${letter.toLowerCase()}.example.net`,
  everyProfile: true,
});
export const A = hub('A', 'Work');
export const B = hub('B', 'Personal');
export const EMAIL = 'ana@example.com';
export const ADDED = '2026-05-30T10:00:00.000Z';

const filled = (size: number, byte: number): string => toBase64url(new Uint8Array(size).fill(byte));
export const ROOM = filled(16, 1);
export const RELAY_KEY = filled(32, 2);
export const channel = (n: number): string => filled(32, 100 + n);
export const askId = (n: number): string => filled(16, 150 + n);
export const p256 = (): string =>
  generateKeyPairSync('ec', { namedCurve: 'P-256' })
    .publicKey.export({ format: 'der', type: 'spki' })
    .toString('base64url');
export const phone = (n: number, more: Partial<DeviceFacts> = {}): DeviceFacts => ({
  name: `iPhone ${n}`,
  credential: filled(20, 50 + n),
  alg: ES256,
  key: p256(),
  shared: true,
  ...more,
});

/** A device as a relay lists it. */
export const listed = (facts: DeviceFacts, more: Partial<Device> = {}): Device => ({
  hub: A.id,
  room: ROOM,
  relayKey: RELAY_KEY,
  ...facts,
  email: EMAIL,
  added: ADDED,
  used: ADDED,
  addedIn: 'Google Chrome (ana@example.com)',
  mine: false,
  lost: false,
  ...more,
});

type Kept = Parameters<typeof startWorker>[0];
export type AddingAt<S extends HomeAdding['step']> = Extract<HomeAdding, { step: S }>;

export class Profile {
  readonly worker: Worker;

  private constructor(worker: Worker) {
    this.worker = worker;
  }

  /** A profile connected to a relay that lists these devices; `more`, as in `list`. */
  static async start(
    devices: readonly Device[] = [],
    kept: Kept = {},
    more: Record<string, unknown> = {},
  ): Promise<Profile> {
    const profile = new Profile(await startWorker(kept));
    await profile.list(devices, more);
    return profile;
  }

  /** The browser this profile's worker runs in is the one its code reaches now: a test may have two. */
  private here(): Worker {
    Object.assign(globalThis, { chrome: this.worker.chrome });
    return this.worker;
  }

  /** The relay's list; `more`: what is another in it, a part left out when it is undefined. */
  async list(devices: unknown, more: Record<string, unknown> = {}): Promise<void> {
    const said = { hubs: [A, B], relay: '0.21.0', devices, osCheck: { on: false, available: true }, ...more };
    const parts = Object.entries(said).filter(([, part]) => part !== undefined);
    await this.here().relay({ op: 'pairings', port: 9333, list: [], ...Object.fromEntries(parts) });
  }

  async state(): Promise<HomeState> {
    return (await this.here().ask({ kind: 'home' })) as HomeState;
  }

  /** The devices as the home page shows them: name, and how this profile stands to it. */
  async shown(): Promise<string[]> {
    return ((await this.state()).devices?.list ?? []).map(({ name, here }) => `${name} ${here}`);
  }

  /** What this profile keeps of the devices. */
  get held(): Record<string, unknown>[] {
    const { list = [] } = (this.worker.stored.local.devices ?? {}) as { list?: Record<string, unknown>[] };
    return list;
  }

  /** The invite, at this step. */
  async adding<S extends HomeAdding['step']>(step: S): Promise<AddingAt<S>> {
    const { adding } = await this.state();
    assert.equal(adding?.step, step, JSON.stringify(adding));
    return adding as AddingAt<S>;
  }

  /** The changes the relay was asked, by kind. */
  asked<K extends string>(kind: K): { ask: string; change: DeviceChange }[] {
    return (events(this.worker, 'deviceChange') as unknown as { ask: string; change: DeviceChange }[]).filter(
      ({ change }) => kind in change,
    );
  }

  /** The person clicks, and the click's answer when it comes. */
  click(action: { kind: string } & Record<string, unknown>): Promise<unknown> {
    return this.here().ask(action);
  }

  /** The relay answers the last change of a kind, once the extension asked for it. */
  async answer(kind: string, answer: Record<string, unknown> = {}): Promise<void> {
    await this.until(() => this.asked(kind).length > 0, `a ${kind} was asked`);
    await this.here().relay({ op: 'deviceChanged', ask: this.asked(kind).at(-1)?.ask, ...answer });
  }

  /** A key is read and used on other threads: this waits for what follows, not for a number of turns. */
  async until(holds: () => boolean, what: string): Promise<void> {
    for (let turn = 0; turn < 5_000 && !holds(); turn += 1) await new Promise((done) => setImmediate(done));
    assert.ok(holds(), what);
    await settled();
  }

  /** The person clicks Add a device, the relay opens the window, and a phone reads the link. */
  async invite(at: Hub = A): Promise<Invite> {
    assert.equal(await this.click({ kind: 'deviceInvite', hub: at.id }), 'done');
    const until = new Date(Date.now() + 5 * 60_000).toISOString();
    await this.answer('invite', { invite: { room: ROOM, key: RELAY_KEY, until } });
    return this.scan(at);
  }

  async scan(at: Hub = A): Promise<Invite> {
    const { link } = await this.adding('open');
    const read = readInvite(at.host, new URL(link).hash.slice(1));
    assert.ok(read !== undefined);
    return read.invite;
  }

  /** The nth phone asks with an invite it holds: the ask, and the extension's answer. */
  async knock(invite: Invite, n: number, facts = phone(n), more: Record<string, unknown> = {}) {
    const h = channel(n);
    const proof = await knockProof(invite, h, facts);
    const ask = { knock: askId(n), email: EMAIL, h, ...facts, proof, ...more } as DeviceKnock;
    return { ask, answer: await this.pass(ask) };
  }

  /** The relay passes an ask on. */
  async pass(ask: DeviceKnock, at: Hub = A): Promise<{ taken: boolean; salt?: string }> {
    return (await this.here().request({ op: 'deviceKnock', hub: at.id, knock: ask })) as {
      taken: boolean;
      salt?: string;
    };
  }

  /** The nth phone asks, and shows its code. */
  async waits(
    invite: Invite,
    n: number,
    facts = phone(n),
  ): Promise<{ facts: DeviceFacts; knock: string; code: string }> {
    const { ask, answer } = await this.knock(invite, n, facts);
    assert.ok(answer.taken && answer.salt !== undefined, 'the ask was not taken');
    return { facts, knock: ask.knock, code: await deviceCode(ask.h, answer.salt) };
  }

  /** The person adds a phone, every step answered. */
  async add(n: number, facts = phone(n)): Promise<DeviceFacts> {
    const { knock, code } = await this.waits(await this.invite(), n, facts);
    const pressed = this.click({ kind: 'deviceAdd', hub: A.id, code, knock });
    await this.answer('save');
    await this.answer('held');
    assert.equal(await pressed, 'done');
    await this.list([listed(facts, { mine: true })]);
    return facts;
  }

  /** From here on this profile's storage takes no write; what it gives takes them again. */
  breakStorage(): () => void {
    const { local } = (this.worker.chrome as { storage: { local: { set: unknown } } }).storage;
    const { set } = local;
    local.set = () => Promise.reject(new Error('the disk is full'));
    return () => {
      local.set = set;
    };
  }

  wait(ms: number): Promise<void> {
    return pass(ms);
  }
}
