// A relay with two hubs in memory (home-hub.ts), browser profiles of a stand-in extension that holds its invites as the
// real one does, and a clock the test moves: what the tests of the devices (0.21.0) share. The computer's own check is
// always the stand-in of helpers.ts, and every line the relay logs is kept.
import { existsSync, readFileSync } from 'node:fs';
import { mock } from 'node:test';
import type { DeviceFacts } from '../extension/src/device-knock.ts';
import type { Device, DeviceChange, Hub, Operations } from '../extension/src/protocol.ts';
import { devicesPath, type Home } from '../src/relay/devices.ts';
import { addHub } from '../src/relay/hubs.ts';
import { Relay, type RelayOptions } from '../src/relay/relay.ts';
import { AUTH, FakeExtension, FakeVerifier, startRelay, type TestRelay, until } from './helpers.ts';
import { facts, Holder, MemoryHomeHub, TestDevice } from './home-hub.ts';

export const A = 'work.example.com';
export const B = 'home.example.net';
export const ANA = 'ana@example.com';

export type Answer = Omit<Operations['deviceChanged']['request'], 'ask'>;

/** An invite open in a browser: what the relay gave, and the extension's part of it. */
export interface Open {
  extension: FakeExtension;
  hub: Hub;
  memory: MemoryHomeHub;
  holder: Holder;
}

export class Rig {
  readonly a: MemoryHomeHub;
  readonly b: MemoryHomeHub;
  readonly verifier = new FakeVerifier();
  /** Every line the relay logged. */
  readonly lines: string[] = [];
  /** The hubs saved: Work at `A`, Home at `B`. */
  work!: Hub;
  home!: Hub;
  test!: TestRelay;
  /** The relay that runs now: the first, or one started again on the same folder. */
  relay!: Relay;
  private skew = 0;
  private asks = 0;
  private readonly open: FakeExtension[] = [];
  private readonly options: RelayOptions;

  private constructor(options: RelayOptions) {
    const now = () => Date.now() + this.skew;
    this.a = new MemoryHomeHub(A, now);
    this.b = new MemoryHomeHub(B, now);
    this.options = {
      quietMs: 0,
      homeHub: (host) => {
        const hub = [this.a, this.b].find((each) => each.host === host);
        if (hub === undefined) throw new Error(`no such hub: ${host}`);
        return hub;
      },
      clock: now,
      sweepMs: 5,
      osCheck: this.verifier.options,
      ...options,
    };
  }

  static async start(options: RelayOptions = {}): Promise<Rig> {
    const rig = new Rig(options);
    mock.method(console, 'log', (...parts: unknown[]) => rig.lines.push(parts.map(String).join(' ')));
    rig.test = await startRelay(rig.options);
    rig.relay = rig.test.relay;
    rig.work = addHub(rig.folder, A, 'Work', (line) => rig.lines.push(line)).hub;
    rig.home = addHub(rig.folder, B, 'Home', (line) => rig.lines.push(line)).hub;
    await rig.tell();
    return rig;
  }

  async stop(): Promise<void> {
    for (const extension of this.open) extension.close();
    await this.relay.close();
    await this.test.stop();
    mock.restoreAll();
  }

  /** The relay stops, `between` happens, and one starts on the same folder: a restart, or an update. */
  async restart(between: () => void = () => {}): Promise<void> {
    await this.relay.close();
    for (const extension of this.open.splice(0)) extension.close();
    between();
    this.relay = new Relay(this.test.config, this.options);
    await this.relay.listen();
  }

  get folder(): string {
    return this.test.config.home;
  }

  /** `tabrika meeting-point` after it changed the hubs. */
  async tell(): Promise<void> {
    await fetch(`http://127.0.0.1:${this.test.config.port}/meeting-point`, { method: 'POST', headers: AUTH });
  }

  /** The time, for the relay and the hubs. */
  now(): number {
    return Date.now() + this.skew;
  }

  /** Time passes, for the relay and the hubs. */
  pass(ms: number): void {
    this.skew += ms;
  }

  /** The same for so long that a room's control socket is silent: the relay opens another, and it is there. */
  async later(ms: number, hub = this.a): Promise<void> {
    const before = hub.controls.length;
    this.pass(ms);
    await until(() => hub.controls.length > before || undefined, 'the room again', 3000);
  }

  /** What `devices.json` holds; undefined when there is none. */
  kept(): Home[] | undefined {
    const path = devicesPath(this.folder);
    return existsSync(path) ? (JSON.parse(readFileSync(path, 'utf8')) as { homes: Home[] }).homes : undefined;
  }

  /** A browser profile of that name connects; `ready` sets what its extension holds, before it is asked anything. */
  async profile(
    name: string,
    version = '0.21.0',
    ready: (extension: FakeExtension) => void = () => {},
  ): Promise<FakeExtension> {
    const install = name.padEnd(22, 'x');
    const link = this.test.config.socketPath;
    const extension = await FakeExtension.connect(link, 'Brave', version, name, undefined, install);
    this.open.push(extension);
    ready(extension);
    await until(() => extension.sent('pairings')[0], 'the relay taking the browser');
    return extension;
  }

  /** A change a page of `extension` asks. */
  send(extension: FakeExtension, change: unknown): Promise<Answer> {
    const ask = `ask ${++this.asks}`;
    extension.send({ event: 'deviceChange', ask, change: change as DeviceChange });
    return until(
      () => {
        const found = extension.sent('deviceChanged').find((each) => each.ask === ask);
        if (found === undefined) return undefined;
        const { why, invite, device } = found;
        return {
          ...(why === undefined ? {} : { why }),
          ...(invite === undefined ? {} : { invite }),
          ...(device === undefined ? {} : { device }),
        };
      },
      'the answer',
      3000,
    );
  }

  /** An invite `extension` opened for a hub: it takes what the holder of its secret takes. */
  async invite(extension: FakeExtension, hub = this.work): Promise<Open> {
    const answer = await this.send(extension, { invite: { hub: hub.id } });
    if (answer.invite === undefined) throw new Error(`no invite: ${answer.why}`);
    const holder = new Holder(hub.host, answer.invite);
    extension.takesHello = holder.hello;
    extension.takesKnock = holder.knock;
    return { extension, hub, memory: hub.host === A ? this.a : this.b, holder };
  }

  /** A device opens the invite's link and asks to be added: both screens show its code. */
  async knocks({ memory, holder }: Open, email = ANA, device = facts()): Promise<{ page: TestDevice; knock: string }> {
    const { page, code } = await TestDevice.asks(memory, holder.invite, email, device);
    const taken = holder.taken.find((each) => each.code === code);
    if (taken === undefined) throw new Error('the two screens show two codes');
    return { page, knock: taken.knock.knock };
  }

  /** The person typed that device's code and clicked, and the extension keeps its key. */
  async saves({ extension, hub }: Open, knock: string, credential: string): Promise<[Answer, Answer]> {
    const saved = await this.send(extension, { save: { hub: hub.id, knock } });
    return [saved, await this.send(extension, { held: { hub: hub.id, credential } })];
  }

  /** All of it: a device added to a hub from `extension`. */
  async adds(
    extension: FakeExtension,
    hub = this.work,
    email = ANA,
    device: DeviceFacts = facts(),
  ): Promise<TestDevice> {
    const open = await this.invite(extension, hub);
    const { page, knock } = await this.knocks(open, email, device);
    for (const answer of await this.saves(open, knock, device.credential)) {
      if (answer.why !== undefined) throw new Error(`not added: ${answer.why}`);
    }
    await page.told('added');
    return page;
  }

  /** The devices this browser last heard of. */
  devices(extension: FakeExtension): Device[] | undefined {
    return extension.sent('pairings').at(-1)?.devices;
  }

  /** The names in that list, once they are these. */
  listed(extension: FakeExtension, names: readonly string[]): Promise<true> {
    const same = () => JSON.stringify(this.devices(extension)?.map(({ name }) => name)) === JSON.stringify(names);
    return until(() => same() || undefined, `the list ${names.join(', ')}`, 3000);
  }

  /** How often a hub heard a call. */
  static count(hub: MemoryHomeHub, call: string): number {
    return hub.heard.filter((line) => line.startsWith(`${call} `)).length;
  }

  /** Once a hub heard a call that many times. */
  static heard(hub: MemoryHomeHub, call: string, times = 1): Promise<true> {
    return until(() => Rig.count(hub, call) >= times || undefined, `${call} ${times} times`, 3000);
  }
}
