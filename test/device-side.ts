// What the tests of an Allow from a device (0.22.0) play around the relay: the part of a browser's extension, with the
// same modules as the real one and rules of its own a test may break; a phone with a passkey, through its hub's page; and
// an agent with a link through that hub.
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { mock } from 'node:test';
import type { TLSSocket } from 'node:tls';
import { allowChallenge, enterChallenge, NONCE_MS, newNonce, removeChallenge } from '../extension/src/device-allow.ts';
import { type DeviceFacts, newSecret } from '../extension/src/device-knock.ts';
import type { Hub, Operations, PairGrant, SignedKey } from '../extension/src/protocol.ts';
import { assertionHolds } from '../extension/src/webauthn.ts';
import type { FromDevice, TalkAsk, TalkHome, TalkLink } from '../src/relay/device-talk.ts';
import type { Home } from '../src/relay/devices.ts';
import { AGENT_ALPN, type AgentProof, agentProof, fingerprintOf } from '../src/relay/key-proof.ts';
import type { Pairing } from '../src/relay/pairing.ts';
import { agentConnection, linkBrowserSeat, linkKey, randomId, randomSecret, seatHash } from '../src/relay/remote.ts';
import { ANA, type Rig } from './device-rig.ts';
import { Changes } from './device-writes-side.ts';
import { FakePasskey, type Wrong } from './fake-passkey.ts';
import { type DeviceRequest, type FakeExtension, testSigner, until } from './helpers.ts';
import { TestDevice } from './home-hub.ts';
import type { MemoryMeetingPoint } from './meeting-point.ts';

export const HOUR = 3_600_000;
export const SITES = 'w:crm.example.com,r:docs.example.com';
export const ALL: PairGrant = {
  sites: [
    { host: 'crm.example.com', write: true },
    { host: 'docs.example.com', write: false },
  ],
  forMs: HOUR,
};

type Refused = Extract<Operations['deviceAllow']['result'], { taken: false }>['why'];

/** The part of a browser's extension: it holds a device's own key, checks its agents itself, and draws the numbers. */
export class BrowserPart {
  name: string;
  newAgents = false;
  /** The hub is on in this profile. */
  on = true;
  /** What it answers an Allow, whatever that says. */
  says: Refused | undefined;
  /** The Allows it took. */
  readonly took: Operations['deviceAllow']['request'][] = [];
  /** The first changes it asks about (0.23.0). */
  readonly changes: Changes;
  extension: FakeExtension;
  private readonly rig: Rig;
  private readonly hub: Hub;
  private readonly held = new Map<string, DeviceFacts>();
  private readonly links = new Map<string, { calls: string; key: string; ask: string }>();
  private readonly numbers = new Map<string, { of: string; at: number }>();

  constructor(rig: Rig, extension: FakeExtension, name: string, hub = rig.work) {
    this.rig = rig;
    this.extension = extension;
    this.hub = hub;
    this.name = name;
    this.changes = new Changes({
      extension: () => this.extension,
      home: () => homeKept(rig, hub),
      allowedBy: (pairing) => this.took.find(({ link }) => link === pairing)?.credential,
      now: () => rig.now(),
    });
    extension.device = (request) => this.answer(request);
  }

  /** The same browser again, once it was closed: its extension kept the devices and the agents. */
  async back(name = 'p1', version = '0.22.0'): Promise<FakeExtension> {
    const { savedAgents } = this.extension;
    // in its memory alone
    this.links.clear();
    this.numbers.clear();
    this.changes.forget();
    this.extension = await this.rig.profile(name, version, (extension) => {
      for (const [key, saved] of savedAgents) extension.savedAgents.set(key, saved);
      extension.device = (request) => this.answer(request);
    });
    return this.extension;
  }

  holds(device: DeviceFacts): void {
    this.held.set(device.credential, device);
  }

  /** The person saved this agent's key there. */
  knows(agent: { fingerprint: string }, name: string): void {
    this.extension.savedAgents.set(agent.fingerprint, { name, since: '2026-01-02T03:04:05.000Z' });
  }

  private async answer(request: DeviceRequest): Promise<unknown> {
    const device = this.held.get(request.credential);
    if (device === undefined || request.hub !== this.hub.id || !this.on) throw new Error('no such device');
    const { newAgents } = this;
    if (request.op === 'deviceEntered') return { name: this.name, newAgents };
    if (request.op === 'deviceOpened') return { ...this.opened(request), newAgents };
    if (request.op === 'deviceWrites') return this.changes.list(request);
    if (request.op === 'deviceWrite') return this.changes.answer(request, device);
    const of = `${request.link} ${request.credential}`;
    if (request.op === 'deviceNonce') {
      if (this.seen(request.link) === undefined) throw new Error('no such link');
      const nonce = newNonce();
      this.numbers.set(nonce, { of, at: this.rig.now() });
      return { nonce };
    }
    const why = this.says ?? (await this.refuses(request, device, of));
    if (why !== undefined) return { taken: false, why };
    this.took.push(request);
    return { taken: true };
  }

  private opened(request: Extract<DeviceRequest, { op: 'deviceOpened' }>): SignedKey {
    const { link, calls, agent, sites, forMs } = request;
    const signed = this.extension.vouch(request);
    const ask = JSON.stringify([sites, forMs]);
    const before = this.links.get(link);
    if (signed === undefined || (before !== undefined && before.ask !== ask)) throw new Error('not signed');
    this.links.set(link, { calls, key: fingerprintOf(agent.key), ask });
    return signed;
  }

  /** What it checked of a link's agent: as a device opened it, or for a tab's card. */
  private seen(link: string): { calls: string; key: string } | undefined {
    const inTab = this.extension.sent('signExporter').findLast((each) => each.link === link);
    return this.links.get(link) ?? (inTab && { calls: inTab.calls, key: fingerprintOf(inTab.agent.key) });
  }

  private async refuses(
    request: Extract<DeviceRequest, { op: 'deviceAllow' }>,
    device: DeviceFacts,
    of: string,
  ): Promise<Refused | undefined> {
    const { nonce, link, h, grant, name, assertion, credential } = request;
    const drawn = this.numbers.get(nonce);
    this.numbers.delete(nonce);
    const seen = this.seen(link);
    if (seen === undefined) return 'changed';
    if (drawn?.of !== of || this.rig.now() - drawn.at >= NONCE_MS) return 'late';
    if (this.extension.savedAgents.has(seen.key) !== (name === undefined)) return 'name';
    const home = homeKept(this.rig, this.hub);
    const allow = {
      link,
      agent: seen.calls,
      agentKey: seen.key,
      nonce,
      grant,
      ...(name === undefined ? {} : { name }),
    };
    const signing = { host: home.host, room: home.room, key: home.key, h, credential };
    const passkey = { alg: device.alg, key: device.key, count: 0 };
    const held = await assertionHolds(passkey, home.host, await allowChallenge(signing, allow), assertion);
    return held === undefined ? 'passkey' : undefined;
  }
}

export function homeKept(rig: Rig, hub: Hub): Home {
  const home = rig.kept()?.find((each) => each.hub === hub.id);
  assert.ok(home, 'this computer has a room there');
  return home;
}

/** Holds the checks of passkeys, the relay's and the browsers', until `release`: all of them, or the first `most`;
 * `held`: how many wait. */
export function holdPasskeys(most = Number.POSITIVE_INFINITY): { held: () => number; release: () => void } {
  const { subtle } = crypto;
  const { verify } = subtle;
  let held = 0;
  let release = () => {};
  const gate = new Promise<void>((resolve) => (release = resolve));
  const method = mock.method(subtle, 'verify', async (...args: Parameters<typeof verify>) => {
    if (held < most) {
      held += 1;
      await gate;
    }
    return verify.apply(subtle, args);
  });
  return {
    held: () => held,
    release: () => {
      method.mock.restore();
      release();
    },
  };
}

/** A device with a passkey, added to a hub, and one connection of its page at a time. */
export class Phone {
  readonly passkey = new FakePasskey();
  readonly facts: DeviceFacts;
  readonly rig: Rig;
  readonly hub: Hub;
  page!: TestDevice;

  private constructor(rig: Rig, name: string, hub: Hub) {
    this.rig = rig;
    this.hub = hub;
    const { credential, alg, key } = this.passkey;
    this.facts = { name, credential, alg, key, shared: false };
  }

  /** Adds one in this browser, which holds it. */
  static async added(rig: Rig, part: BrowserPart, name = 'iPhone', hub = rig.work): Promise<Phone> {
    const phone = new Phone(rig, name, hub);
    await rig.adds(part.extension, hub, ANA, phone.facts);
    part.holds(phone.facts);
    return phone;
  }

  /** Another browser takes it too. */
  async trustedIn(part: BrowserPart): Promise<void> {
    const change = { hub: this.hub.id, credential: this.facts.credential };
    for (const kind of ['trust', 'held']) {
      const { why } = await this.rig.send(part.extension, { [kind]: change });
      assert.equal(why, undefined);
    }
    part.holds(this.facts);
  }

  /** A connection of its page, its channel open and nothing said. */
  async join(): Promise<TestDevice> {
    const { host, room, key } = homeKept(this.rig, this.hub);
    const memory = host === this.rig.a.host ? this.rig.a : this.rig.b;
    this.page = await TestDevice.join(memory, { host, room, key, secret: newSecret() }, ANA, this.facts);
    return this.page.shake();
  }

  async here(): Promise<TestDevice> {
    const page = await this.join();
    await page.say({ t: 'here' });
    await page.told('sign');
    return page;
  }

  /** Its passkey's answer over that channel, `wrong` in one way. */
  async signs(page = this.page, wrong: Wrong = {}, h = page.h): Promise<FromDevice> {
    const assertion = this.passkey.answer(this.hub.host, await enterChallenge(h), wrong);
    return { t: 'enter', credential: this.facts.credential, assertion };
  }

  /** All of the way in. */
  async enter(): Promise<TestHome> {
    const page = await this.here();
    await page.say(await this.signs());
    return this.home();
  }

  /** The last `home` it was told, once it holds what `right` looks for. */
  home(right: (home: TalkHome) => boolean = () => true, what = 'what is on this computer'): Promise<TestHome> {
    return until(() => {
      const last = this.page.heard.findLast(({ t }) => t === 'home') as TestHome | undefined;
      return last !== undefined && right(last) ? last : undefined;
    }, what);
  }

  open(link: Link | string, page = this.page): Promise<void> {
    return page.say({ t: 'open', link: typeof link === 'string' ? { id: link } : link.talk });
  }

  /** Once all it said before was read: the relay answers about a link it does not know, in its turn. */
  async wasRead(page = this.page): Promise<void> {
    const id = randomId();
    await page.say({ t: 'open', link: { id } });
    const answered = () =>
      page.heard.some((each) => each.t === 'ask' && each.ask.link === id && each.ask.state === 'ended');
    await until(() => answered() || undefined, 'what it said being read', 3000);
  }

  /** What it was told of a link, in order. */
  asks({ id }: Link, page = this.page): TalkAsk[] {
    return page.heard.flatMap((each) => (each.t === 'ask' && each.ask.link === id ? [each.ask] : []));
  }

  /** The last of them, once it is in this state (and holds what `right` looks for); else what it was told, in order. */
  ask<S extends TalkAsk['state']>(
    link: Link,
    state: S,
    right: (ask: AskIn<S>) => boolean = () => true,
    page = this.page,
  ): Promise<AskIn<S>> {
    return settles(
      () => {
        const last = this.asks(link, page).at(-1);
        assert.equal(page.unread, 0, 'the page reads all it is told');
        const now = last?.state === state ? (last as unknown as AskIn<S>) : undefined;
        return now !== undefined && right(now) ? now : undefined;
      },
      () => `${state} is due on ${this.facts.name}, which was told ${JSON.stringify(this.asks(link, page).slice(-3))}`,
    );
  }

  /** The person's Allow, signed over exactly that: `changed` is sent instead of what was signed. */
  async allow(
    link: Link,
    ask: Extract<TalkAsk, { state: 'open' }>,
    { name, grant = ALL, at = 0, wrong = {}, changed = {} }: Allowing = {},
    page = this.page,
  ): Promise<void> {
    const taker = ask.takers[at];
    assert.ok(taker, 'a browser takes it');
    const { host, room, key } = homeKept(this.rig, this.hub);
    const signing = { host, room, key, h: page.h, credential: this.facts.credential };
    const named = name === undefined ? {} : { name };
    const allow = { link: link.id, agent: ask.agent, agentKey: ask.agentKey, nonce: taker.nonce, grant, ...named };
    const assertion = this.passkey.answer(host, await allowChallenge(signing, allow), wrong);
    await page.say({ t: 'allow', link: link.id, browser: taker.browser, grant, ...named, assertion, ...changed });
  }

  async removes(other: DeviceFacts, wrong: Wrong = {}, page = this.page): Promise<void> {
    const { host, room, key } = homeKept(this.rig, this.hub);
    const signing = { host, room, key, h: page.h, credential: this.facts.credential };
    const assertion = this.passkey.answer(host, await removeChallenge(signing, other.credential), wrong);
    await page.say({ t: 'remove', credential: other.credential, assertion });
  }
}

/** What a device is told of a link in one state: `allowed` and `answered` are one shape. */
export type AskIn<S extends TalkAsk['state'], Ask = TalkAsk> = Ask extends { state: infer Of }
  ? S extends Of
    ? Ask
    : never
  : never;

/** Waits until `check` holds, 3 seconds at most, or fails with what it says is there then. */
export async function settles<T>(check: () => T | undefined, there: () => string): Promise<T> {
  try {
    return await until(check, '');
  } catch (error) {
    if (error instanceof Error && error.message.startsWith('timed out')) throw new Error(`timed out: ${there()}`);
    throw error;
  }
}

export type TestHome = { t: 'home' } & TalkHome;

export interface Allowing {
  name?: string;
  grant?: PairGrant;
  /** Which of the takers. */
  at?: number;
  wrong?: Wrong;
  changed?: Record<string, unknown>;
}

/** An agent's link through a hub: its room there, and its first connections. */
export class Link {
  readonly id = randomId();
  readonly talk: TalkLink;
  readonly signer = testSigner();
  private readonly seat = randomSecret();
  private readonly meetingPoint: MemoryMeetingPoint;

  private constructor(meetingPoint: MemoryMeetingPoint, agent: string, forMs: number, sites: string) {
    this.meetingPoint = meetingPoint;
    this.talk = { id: this.id, code: randomSecret(), agent, forMs, sites };
  }

  static async made(
    meetingPoint: MemoryMeetingPoint,
    agent = 'research-bot',
    { forMs = HOUR, sites = SITES }: { forMs?: number; sites?: string } = {},
  ): Promise<Link> {
    const link = new Link(meetingPoint, agent, forMs, sites);
    await meetingPoint.create(link.id, seatHash(link.seat), seatHash(linkBrowserSeat(link.talk.code)));
    return link;
  }

  /** The person opens it in a tab. */
  openIn(extension: FakeExtension, tabId = 7): void {
    const { id, code, agent, forMs, sites } = this.talk;
    const remote = { agent, forMs, host: this.meetingPoint.host, sites };
    extension.send({ event: 'pairOpened', tabId, id, code, remote });
  }

  /** The states a tab showed it in. */
  shown(extension: FakeExtension, tabId = 7): string[] {
    const mine = extension.sent('pairPrompt').filter((each) => each.link === this.id && each.tabId === tabId);
    return mine.map(({ state }) => state);
  }

  page(extension: FakeExtension, state: string, tabId = 7): Promise<true> {
    return until(() => this.shown(extension, tabId).at(-1) === state || undefined, `the tab showing ${state}`, 3000);
  }

  /** One connection of the agent's, its TLS done; `alpn` null: an agent from before 0.12.0, which shows no key. */
  connect(alpn: readonly string[] | null = AGENT_ALPN): Promise<TLSSocket> {
    const { code, agent, forMs, sites } = this.talk;
    const key = linkKey(code, agent, forMs, sites);
    return until(
      () =>
        agentConnection(this.meetingPoint, this.id, this.seat, 'link', key, alpn ?? undefined).catch(() => undefined),
      'the first connection',
      3000,
    );
  }

  /** The agent's first connection and its proof: `trusts`, whether it knows the browser that answers. */
  async arrives(trusts = false): Promise<AgentProof> {
    const socket = await this.connect();
    const proof = await agentProof(socket, this.signer, () => trusts);
    socket.end();
    return proof;
  }

  /** The agent stops: its room ends. */
  leaves(): Promise<void> {
    return this.meetingPoint.end(this.id, this.seat);
  }

  /** The code its agent shows, as it is not. */
  static other(code: string): string {
    return code === '000000' ? '111111' : '000000';
  }
}

/** The pairings as the relay keeps them: none before it wrote its first. */
export const pairings = (rig: Rig): Pairing[] => {
  const path = join(rig.folder, 'pairings.json');
  if (!existsSync(path)) return [];
  return (JSON.parse(readFileSync(path, 'utf8')) as { pairings: Pairing[] }).pairings;
};
