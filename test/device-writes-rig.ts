// An agent a device allowed, at work in a browser profile, and its first changes there: what test/device-writes.test.ts
// drives. The relay and the page hold here only what each holds in truth, and the passkey signs the very text the page
// would, so a rule of the extension's alone stands between a wrong answer and the site.
import assert from 'node:assert/strict';
import { type DeviceWrite, type Signing, writeChallenge } from '../extension/src/device-allow.ts';
import { writeCardAddress, writeNoticeId } from '../extension/src/grant-rules.ts';
import type { PairingItem, PairPrompt, Site } from '../extension/src/protocol.ts';
import { A, CRM, channel, DOCS, FakeAgent, HOUR, LINK, linkId, Rig, type Taken } from './device-allow-rig.ts';
import { RELAY_KEY, ROOM } from './device-profile.ts';
import type { FakePasskey, Wrong } from './fake-passkey.ts';
import { events, ID, PAIR, settled, type Worker } from './fake-worker.ts';

export const MAIL = 'mail.example.com';
export const SITES: Site[] = [
  { host: CRM, write: true },
  { host: DOCS, write: false },
  { host: MAIL, write: true },
];

/** A first change as the profile gives it to a device. */
export interface Write {
  pairing: string;
  site: string;
  until: string;
  nonce: string;
}

/** What one answer has other than a right one, as `Other` of an Allow. */
export interface OtherWrite {
  link?: string;
  site?: string;
  nonce?: string;
  signed?: Partial<DeviceWrite>;
  channel?: Partial<Signing>;
  answer?: Wrong;
  by?: FakePasskey;
  passed?: Record<string, unknown>;
}

/** What the browser keeps of a pairing. */
export interface Kept {
  id: string;
  writeAllowed: string[];
  writeAsks: { site: string; at: number; answer?: string }[];
  device?: unknown;
}

/** One device's agent at work: its link, and the tab it works in. */
export class Working {
  readonly rig: Rig;
  readonly link: string;
  readonly tab: number;

  constructor(rig: Rig, link = LINK, tab = 7) {
    this.rig = rig;
    this.link = link;
    this.tab = tab;
  }

  /** A profile whose person allowed an agent on their iPhone, which works in a tab there; `also`: the passkey of a second
   * device of theirs, which it holds too. */
  static async start({ sites = SITES, also }: { sites?: Site[]; also?: FakePasskey } = {}): Promise<Working> {
    const rig = await Rig.start();
    if (also !== undefined) {
      await rig.profile.wait(60_000); // the first device's word is said for a minute
      await rig.add(2, also);
    }
    const working = new Working(rig);
    await working.starts(sites);
    return working;
  }

  /** The same person's second device allows an agent of its own. */
  async second(passkey: FakePasskey): Promise<Working> {
    const rig = Object.assign(Object.create(this.rig) as Rig, { passkey, agent: new FakeAgent('invoice-helper') });
    const other = new Working(rig, linkId('m'), 8);
    await other.starts(SITES, [await this.item()], 'Invoices');
    return other;
  }

  /** The device allows the agent, the relay lists its pairing, after those in `list`, and its tab is held. */
  async starts(sites: Site[], list: readonly PairingItem[] = [], name = 'Research'): Promise<void> {
    const { rig, link, tab } = this;
    const { worker } = rig;
    await rig.opens(link, { sites });
    assert.deepEqual(await rig.allows({ link, name, grant: { sites, forMs: HOUR } }), { taken: true });
    worker.tabs.push({ id: tab, groupId: 5, windowId: 1, url: `https://${CRM}/` });
    const { owners } = worker.stored.local as { owners: object };
    worker.stored.local.owners = { ...owners, [tab]: { agent: rig.agent.calls, groupId: 5 } };
    await rig.lists([...list, await this.item({ sites })]);
  }

  item(more: Partial<PairingItem> = {}): Promise<PairingItem> {
    return this.rig.item({ id: this.link, sites: SITES, ...more });
  }

  get worker(): Worker {
    return this.rig.worker;
  }

  /** What the browser keeps of the pairing. */
  get kept(): Kept {
    const found = (this.worker.stored.local.grants as Kept[]).find(({ id }) => id === this.link);
    assert.ok(found !== undefined, 'the pairing is held');
    return found;
  }

  /** The agent's page tries to change this site, and the browser blocks it. */
  async blocked(site = CRM): Promise<void> {
    Object.assign(globalThis, { chrome: this.worker.chrome });
    this.worker.event('webRequest.onErrorOccurred').fire({
      ...{ tabId: this.tab, method: 'POST', url: `https://${site}/contacts` },
      ...{ initiator: `https://${site}`, error: 'net::ERR_BLOCKED_BY_CLIENT' },
    });
    await settled();
  }

  /** The same, and the person is asked. */
  async tries(site = CRM): Promise<void> {
    await this.blocked(site);
    assert.ok(this.asks.includes(site), `${site} was asked about`);
  }

  /** The rules' turn is held from here on, by an ask about this site that the browser is slow to keep, until what this
   * gives is called. */
  async busy(site: string): Promise<() => void> {
    type Storage = { storage: { local: { set(items: object): Promise<void> } } };
    const { local } = (this.worker.chrome as Storage).storage;
    const { set } = local;
    let release = (): void => {};
    const kept = new Promise<void>((done) => {
      release = done;
    });
    local.set = async (items) => {
      if ('grants' in items) await kept;
      await set(items);
    };
    await this.blocked(site);
    return () => {
      local.set = set;
      release();
    };
  }

  /** The sites whose ask is open. */
  get asks(): string[] {
    return this.kept.writeAsks.filter(({ answer }) => answer === undefined).map(({ site }) => site);
  }

  /** What the profile gives the device to answer. */
  async writes(more: Record<string, unknown> = {}): Promise<Write[]> {
    const answer = (await this.rig.asks('deviceWrites', more)) as { writes: Write[] } | { error: string };
    assert.ok('writes' in answer, JSON.stringify(answer));
    return answer.writes;
  }

  async nonce(site = CRM): Promise<string> {
    const nonce = (await this.writes()).find((each) => each.site === site)?.nonce;
    assert.ok(nonce !== undefined, `${site} waits for the device`);
    return nonce;
  }

  /** The page's Allow changes, signed and passed on. */
  async allows(other: OtherWrite = {}): Promise<Taken> {
    const { rig } = this;
    const { link = this.link, site = CRM, by = rig.passkey, signed, answer, passed } = other;
    const nonce = other.nonce ?? (await this.nonce(site));
    const h = channel(7);
    const signing = {
      ...{ host: A.host, room: ROOM, key: RELAY_KEY, h, credential: rig.passkey.credential },
      ...other.channel,
    };
    const write = { pairing: link, agent: rig.agent.calls, site, nonce, ...signed };
    const assertion = by.answer(signing.host, await writeChallenge(signing, write), answer);
    return (await rig.asks('deviceWrite', { pairing: link, site, h, nonce, assertion, ...passed })) as Taken;
  }

  /** The page's Keep it read-only. */
  async keeps(site = CRM, more: Record<string, unknown> = {}): Promise<Taken> {
    return (await this.rig.asks('deviceWrite', { pairing: this.link, site, keep: true, ...more })) as Taken;
  }

  /** How the relay heard each first change end. */
  get answers(): unknown[] {
    return events(this.worker, 'firstWriteAnswer').map(({ event: _, ...said }) => said);
  }

  /** The person opens the card of an ask from its notification. */
  async card(site = CRM): Promise<Card> {
    const { worker } = this;
    worker.event('notifications.onClicked').fire(writeNoticeId(this.link, site));
    await settled();
    const tab = worker.tabs.at(-1);
    assert.equal(tab?.url, writeCardAddress(PAIR, this.link, site));
    return new Card(worker, tab?.id ?? 0, tab?.url ?? '');
  }

  /** The hosts whose changes the browser's rules block in the agent's tab. */
  async read(): Promise<string[]> {
    type Read = { condition: { tabIds: number[]; excludedRequestMethods?: string[]; requestDomains?: string[] } };
    const { declarativeNetRequest } = this.worker.chrome as {
      declarativeNetRequest: { getSessionRules(): Promise<Read[]> };
    };
    return (await declarativeNetRequest.getSessionRules()).flatMap(({ condition }) =>
      condition.tabIds.includes(this.tab) && condition.excludedRequestMethods !== undefined
        ? (condition.requestDomains ?? [])
        : [],
    );
  }
}

/** A first change's card in a tab of the person's own. */
export class Card {
  private readonly worker: Worker;
  private readonly sender: object;
  private readonly tab: number;

  constructor(worker: Worker, tab: number, url: string) {
    this.worker = worker;
    this.tab = tab;
    this.sender = { id: ID, url, frameId: 0, tab: { id: tab } };
  }

  /** What the card's page was last told. */
  get told(): PairPrompt | undefined {
    const said = this.worker.calls.filter(({ name, args }) => name === 'tabs.sendMessage' && args[0] === this.tab);
    return (said.at(-1)?.args[1] as { prompt: PairPrompt } | undefined)?.prompt;
  }

  /** What it reads of itself. */
  async reads(): Promise<PairPrompt> {
    return (await this.worker.ask({ kind: 'pairPrompt' }, this.sender)) as PairPrompt;
  }

  answers(allow: boolean): Promise<unknown> {
    return this.worker.ask({ kind: 'pairAnswer', allow }, this.sender);
  }
}
