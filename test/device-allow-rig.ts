// A browser profile with a device of the person's, and what its page and the relay do of an Allow from it: what
// test/device-grants.test.ts drives. The passkey signs here the very text the page would, so a rule of the extension's
// alone stands between a wrong Allow and the profile.
import assert from 'node:assert/strict';
import { generateKeyPairSync, type KeyObject, randomBytes, sign } from 'node:crypto';
import { toBase64url } from '../extension/src/bytes.ts';
import { allowChallenge, type DeviceAllow, type Signing } from '../extension/src/device-allow.ts';
import { fingerprintOf, signedBytes } from '../extension/src/known-agents.ts';
import { remoteLinkText } from '../extension/src/pairing.ts';
import type { Device, Hub, PairGrant, PairingItem, Site } from '../extension/src/protocol.ts';
import { A, B, channel, listed, Profile, phone, RELAY_KEY, ROOM } from './device-profile.ts';
import { FakePasskey, type Wrong } from './fake-passkey.ts';
import { events, ID, PAIR, settled, type Worker } from './fake-worker.ts';

export const HOUR = 3_600_000;
export const CRM = 'crm.example.com';
export const DOCS = 'docs.example.com';
export const ASK: { sites: Site[]; forMs: number } = {
  sites: [
    { host: CRM, write: true },
    { host: DOCS, write: false },
  ],
  forMs: HOUR,
};
/** What the person keeps: the ask itself, unless a test says otherwise. */
export const GRANT: PairGrant = { ...ASK, writeNow: [CRM] };
export const linkId = (letter: string): string => letter.repeat(22);
export const LINK = linkId('k');

/** An agent with a key of its own, which signs the value its connection exports. */
export class FakeAgent {
  readonly calls: string;
  readonly key: string;
  private readonly secret: KeyObject;

  constructor(calls = 'research-bot') {
    this.calls = calls;
    const pair = generateKeyPairSync('ec', { namedCurve: 'P-256' });
    this.key = pair.publicKey.export({ type: 'spki', format: 'der' }).toString('base64url');
    this.secret = pair.privateKey;
  }

  get fingerprint(): Promise<string> {
    return fingerprintOf(this.key).then((fingerprint) => fingerprint ?? '');
  }

  proof(value: Uint8Array): { key: string; sig: string } {
    const sig = sign('sha256', signedBytes('agent', value), { key: this.secret, dsaEncoding: 'ieee-p1363' });
    return { key: this.key, sig: sig.toString('base64url') };
  }
}

type Kept = NonNullable<Parameters<typeof Profile.start>[1]>;
export type Taken = { taken: true } | { taken: false; why: string } | { error: string };

/** What one Allow has other than a right one: of the text the passkey signs (`signed`), of the text's channel
 * (`channel`), of its answer (`answer`), of who answers it, or of what the relay passes on (`passed`). */
export interface Other {
  link?: string;
  grant?: PairGrant;
  name?: string | undefined;
  nonce?: string;
  signed?: Partial<DeviceAllow>;
  channel?: Partial<Signing>;
  answer?: Wrong;
  by?: FakePasskey;
  passed?: Record<string, unknown>;
}

export class Rig {
  /** When the last Allow was taken or refused: its length counts from there. */
  at = 0;
  readonly profile: Profile;
  readonly passkey: FakePasskey;
  readonly devices: Device[];
  readonly agent: FakeAgent;

  private constructor(profile: Profile, passkey: FakePasskey, devices: Device[], agent: FakeAgent) {
    this.profile = profile;
    this.passkey = passkey;
    this.devices = devices;
    this.agent = agent;
    profile.worker.tabs.length = 0; // no agent works here yet
  }

  /** A profile whose person added an iPhone, and lets it allow new agents unless `newAgents` is false. */
  static async start({ newAgents = true, agent = new FakeAgent() } = {}): Promise<Rig> {
    const profile = await Profile.start();
    const rig = new Rig(profile, new FakePasskey(), [], agent);
    await rig.add(1, rig.passkey);
    if (newAgents) await rig.switchOn();
    return rig;
  }

  /** The same profile, its worker started again with what the browser keeps of it, and the relay's list as it connects;
   * `browser`: the browser itself was started again, and keeps nothing of its session. */
  async restarted(list: readonly PairingItem[] = [], { browser = false } = {}): Promise<Rig> {
    const { stored, keys } = this.profile.worker;
    const kept: Kept = { local: stored.local, session: browser ? {} : stored.session, keys };
    const first = await Profile.start(this.devices, kept, { relay: '0.22.0', list });
    const again = new Rig(first, this.passkey, this.devices, this.agent);
    await again.settles();
    return again;
  }

  get worker(): Worker {
    return this.profile.worker;
  }

  /** The person adds a device with this passkey, beside those the relay lists. */
  async add(n: number, { credential, alg, key }: FakePasskey): Promise<Device> {
    const facts = phone(n, { name: n === 1 ? 'iPhone' : `iPhone ${n}`, credential, alg, key });
    const { profile } = this;
    const { knock, code } = await profile.waits(await profile.invite(), n, facts);
    const pressed = profile.click({ kind: 'deviceAdd', hub: A.id, code, knock });
    await profile.answer('save');
    await profile.answer('held');
    assert.equal(await pressed, 'done');
    const device = listed(facts, { mine: true });
    this.devices.push(device);
    await this.lists();
    return device;
  }

  /** The relay's list: a relay of 0.22.0, its devices, and these pairings. */
  async lists(list: readonly PairingItem[] = [], more: Record<string, unknown> = {}): Promise<void> {
    await this.profile.list(this.devices, { relay: '0.22.0', list, ...more });
    await this.settles();
  }

  /** The rules' turn reads keys on other threads: this waits until it said what it holds. */
  async settles(): Promise<void> {
    for (let turn = 0; turn < 20; turn += 1) await settled();
  }

  async switchOn(hub: Hub = A): Promise<void> {
    const pressed = this.profile.click({ kind: 'deviceNewAgents', hub: hub.id, on: true });
    await this.profile.answer('newAgents');
    assert.equal(await pressed, 'done');
  }

  get of(): { hub: string; credential: string } {
    return { hub: A.id, credential: this.passkey.credential };
  }

  asks(op: string, more: Record<string, unknown> = {}): Promise<unknown> {
    // the browser this worker runs in is the one its code reaches now
    Object.assign(globalThis, { chrome: this.worker.chrome });
    return this.worker.request({ op, ...this.of, ...more });
  }

  /** The device opens a link, and its agent connects. */
  opens(link = LINK, more: Record<string, unknown> = {}, agent = this.agent): Promise<unknown> {
    const value = randomBytes(32);
    return this.asks('deviceOpened', {
      ...{ link, value: toBase64url(value), agent: agent.proof(value), calls: agent.calls, ...ASK },
      ...more,
    });
  }

  async nonce(link = LINK, more: Record<string, unknown> = {}): Promise<string> {
    const answer = (await this.asks('deviceNonce', { link, ...more })) as { nonce: string } | { error: string };
    assert.ok('nonce' in answer, JSON.stringify(answer));
    return answer.nonce;
  }

  /** The page's Allow, signed and passed on. */
  async allows(other: Other = {}): Promise<Taken> {
    const { link = LINK, grant = GRANT, signed, channel: at, by = this.passkey, answer, passed } = other;
    const name = 'name' in other ? other.name : 'Research';
    const nonce = other.nonce ?? (await this.nonce(link));
    const h = channel(7);
    const named = name === undefined ? {} : { name };
    const signing = { host: A.host, room: ROOM, key: RELAY_KEY, h, credential: this.passkey.credential, ...at };
    const allow = {
      ...{ link, agent: this.agent.calls, agentKey: await this.agent.fingerprint, nonce, grant, ...named },
      ...signed,
    };
    this.at = Date.now();
    const assertion = by.answer(signing.host, await allowChallenge(signing, allow), answer);
    return (await this.asks('deviceAllow', { link, h, grant, nonce, assertion, ...named, ...passed })) as Taken;
  }

  /** The pairing the relay records of an Allow it passed on. */
  async item(more: Partial<PairingItem> = {}): Promise<PairingItem> {
    return {
      id: LINK,
      agent: this.agent.calls,
      until: new Date(Date.now() + HOUR + 800).toISOString(),
      sites: ASK.sites,
      fingerprint: await this.agent.fingerprint,
      hub: A.id,
      device: { credential: this.passkey.credential, name: 'iPhone' },
      ...more,
    };
  }

  /** What the browser's rules hold now: each pairing's sites, end and sites that may change from the start. */
  get holds(): { id: string; sites: Site[]; until: string; writeAllowed: string[] }[] {
    const grants = (this.worker.stored.local.grants ?? []) as {
      id: string;
      sites: Site[];
      until: string;
      writeAllowed: string[];
    }[];
    return grants.map(({ id, sites, until, writeAllowed }) => ({ id, sites, until, writeAllowed }));
  }

  /** The agents this profile saved, by name. */
  get saved(): string[] {
    return ((this.worker.stored.local.knownAgents ?? []) as { name: string }[]).map(({ name }) => name);
  }

  /** What this profile's worker told the relay it can no longer hold. */
  get lost(): unknown[] {
    return events(this.worker, 'grantLost').map(({ id }) => id);
  }

  /** What the person was told in notifications. */
  get told(): string[] {
    return this.worker.calls
      .filter(({ name }) => name === 'notifications.create')
      .map(({ args }) => (args.at(-1) as { message: string }).message);
  }

  /** The person opens the link in a tab of this profile, and the relay asks this profile's signature for it. */
  async opensInTab(link = LINK, sites = `w:${CRM},r:${DOCS}`): Promise<{ tab: number; signed: unknown }> {
    const tab = 40 + this.worker.tabs.length;
    const url = remoteLinkText({ id: link, code: 'c'.repeat(43), agent: this.agent.calls, forMs: HOUR, sites }, A.host);
    Object.assign(globalThis, { chrome: this.worker.chrome });
    this.worker.tabs.push({ id: tab, groupId: -1, windowId: 1, url: 'about:blank' });
    this.worker.event('tabs.onUpdated').fire(tab, { url }, {});
    await settled();
    const value = randomBytes(32);
    const proof = this.agent.proof(value);
    const signed = await this.worker.request({
      ...{ op: 'signExporter', link, value: toBase64url(value), agent: proof, calls: this.agent.calls },
    });
    return { tab, signed };
  }

  /** The person clicks Allow in that tab, on a card of the relay's. */
  async allowsInTab(tab: number, name: string, grant: PairGrant = ASK): Promise<unknown> {
    const card = { calls: this.agent.calls, matched: true };
    await this.worker.request({
      ...{ op: 'pairPrompt', tabId: tab, link: LINK, agent: this.agent.calls, state: 'new', card },
      ...{ sites: ASK.sites, askedForMs: HOUR, writeNow: true },
    });
    const sender = { id: ID, url: PAIR, frameId: 0, tab: { id: tab } };
    return this.worker.ask({ kind: 'pairAnswer', allow: true, grant, typed: '123456', name }, sender);
  }
}

export { A, B, channel, listed, Profile, phone };
