// What this browser profile vouched for of each remote link's agent (0.12.0): the relay asks, for a link's first
// connection, this profile's signature over the value that connection exports (`signExporter` for a link a tab of this
// profile shows; `deviceOpened`, 0.22.0, for one a device it holds opened), with the agent's key and its own signature;
// or, when the agent showed no key, whether its name looks like a saved agent's (`nameCheck`). This profile's keys, one
// for each hub (0.20.0), live in IndexedDB and are never exported; the agents the person allowed live in
// chrome.storage.local (key-store.ts). What is vouched for lives in the worker's memory alone.
import type { PairTab } from './allow-tabs.js';
import { fromBase64url } from './bytes.js';
import { askIn, askOfLink, type LinkAsk, sameAsk } from './device-grants.js';
import { hubKeys } from './key-store.js';
import {
  type AgentStore,
  isSaved,
  type KnownAgent,
  listAgents,
  lookAlike,
  lookup,
  save,
  signExporter,
  VALUE_BYTES,
  verifyAgent,
} from './known-agents.js';
import { isAgentName, type Vouched } from './pairing.js';
import type { Hub, KeyVerdict, Operations, SignedKey } from './protocol.js';

/** What this extension vouched for a remote link: the key its agent proved, with its fingerprint, and the verdict on it,
 * or that it showed none; and the name the person kept with Allow. Kept until the link ends. */
export interface LinkKey {
  key?: string;
  fingerprint?: string;
  vouched: Vouched;
  name?: string;
  /** The id of the hub the link came through (0.20.0). */
  hub?: string;
  /** The name the link gives its agent, and what it asks (0.22.0): what a device's Allow of it is held to. */
  calls?: string;
  ask?: LinkAsk;
}

/** No profile has this many links waiting at once (the relay holds 5). */
const LINKS_MAX = 32;

/** What the links need of the background (background.ts). */
export interface LinkKeysHost {
  agents: AgentStore;
  /** The tab whose card shows a remote link. */
  cardOf(link: string): NonNullable<PairTab['remote']> | undefined;
  /** The hub at a host, while it is saved and on in this profile, once a change under way landed. */
  hubAt(host: string): Promise<Hub | undefined>;
  /** A new agent's key was saved. */
  saved(fingerprint: string): Promise<void>;
}

const NO_CARD = 'tabrika: no card of this profile shows that link';
const HUB_OFF = 'tabrika: the hub of that link is off here';

export class LinkKeys {
  private readonly host: LinkKeysHost;
  private readonly links = new Map<string, LinkKey>();

  constructor(host: LinkKeysHost) {
    this.host = host;
  }

  get(link: string): LinkKey | undefined {
    return this.links.get(link);
  }

  /** The link ended. */
  delete(link: string): void {
    this.links.delete(link);
  }

  clear(): void {
    this.links.clear();
  }

  /** The person forgot an agent: nothing of its key is vouched for any more. */
  forget(fingerprint: string): void {
    for (const [link, entry] of this.links) if (entry.fingerprint === fingerprint) this.links.delete(link);
  }

  private remember(link: string, entry: LinkKey): void {
    this.links.delete(link);
    this.links.set(link, entry);
    for (const oldest of this.links.keys()) {
      if (this.links.size <= LINKS_MAX) break;
      this.links.delete(oldest);
    }
  }

  /** What this profile holds of the key an agent proved over the 32 bytes its connection exports, once the agent's own
   * signature over them verifies: nothing else is ever signed. */
  private async proved(
    value: string,
    agent: SignedKey,
    calls: string,
  ): Promise<{ bytes: Uint8Array; key: string; fingerprint: string; verdict: KeyVerdict }> {
    const bytes = fromBase64url(value);
    if (bytes?.length !== VALUE_BYTES)
      throw new Error(`tabrika: a connection's exported value is ${VALUE_BYTES} bytes`);
    const { key, sig } = (typeof agent === 'object' && agent !== null ? agent : {}) as Partial<SignedKey>;
    if (typeof key !== 'string' || typeof sig !== 'string' || !(await verifyAgent(key, sig, bytes)))
      throw new Error("tabrika: the agent's signature does not verify");
    return { bytes, key, ...(await lookup(this.host.agents, key, calls)) };
  }

  /** Signs the value a remote link's first connection exports, only for a link whose card this profile shows under the
   * name its link gives; and says what this profile holds of the agent's key. The key it signs with is that of the hub
   * at the host the person's link named (0.20.0), whatever the relay says of it: none for a hub that is off here, or not
   * saved. */
  async sign(request: Operations['signExporter']['request']): Promise<SignedKey & { verdict: KeyVerdict }> {
    const { link, value, agent, calls } = request;
    const card = this.host.cardOf(link);
    if (card === undefined || calls !== card.agent) throw new Error(NO_CARD);
    const { bytes, key, fingerprint, verdict } = await this.proved(value, agent, calls);
    const hub = await this.host.hubAt(card.host);
    if (hub === undefined) throw new Error(HUB_OFF);
    const signed = await signExporter(hubKeys(hub), bytes);
    const through = hub.id === '' ? {} : { hub: hub.id };
    const ask = askOfLink(card);
    this.remember(link, {
      ...{ key, fingerprint, vouched: { verdict }, calls, ...through },
      ...(ask === undefined ? {} : { ask }),
    });
    return { ...signed, verdict };
  }

  /** The same for a link a device opened (0.22.0), through this hub: no tab need show it, so what it asks is kept with
   * it, and a link opened again with another ask, another name or another agent's key is refused. */
  async open(
    hub: Hub,
    { link, value, agent, calls, sites, forMs }: Operations['deviceOpened']['request'],
  ): Promise<SignedKey & { verdict: KeyVerdict }> {
    const ask = askIn(sites, forMs);
    if (typeof calls !== 'string' || !isAgentName(calls) || ask === undefined)
      throw new Error('tabrika: that link asks nothing a pairing can hold');
    const { bytes, key, fingerprint, verdict } = await this.proved(value, agent, calls);
    const signed = await signExporter(hubKeys(hub), bytes);
    const before = this.links.get(link);
    if (before === undefined) {
      this.remember(link, { key, fingerprint, vouched: { verdict }, hub: hub.id, calls, ask });
      return { ...signed, verdict };
    }
    const same = before.key === key && before.hub === hub.id && before.calls === calls;
    if (!same || before.ask === undefined || !sameAsk(before.ask, ask))
      throw new Error('tabrika: that link was opened here with another ask');
    before.vouched = { ...before.vouched, verdict };
    return { ...signed, verdict };
  }

  /** For a remote link whose agent showed no key: the saved agent whose name its link's name looks like, if any. */
  async nameCheck({ link, calls }: Operations['nameCheck']['request']): Promise<{ looksLike?: string }> {
    const card = this.host.cardOf(link);
    if (card === undefined || calls !== card.agent) throw new Error(NO_CARD);
    if ((await this.host.hubAt(card.host)) === undefined) throw new Error(HUB_OFF);
    const looksLike = lookAlike(await listAgents(this.host.agents), calls);
    this.remember(link, { vouched: { noKey: true, looksLike } });
    return looksLike === undefined ? {} : { looksLike };
  }

  /** Once a link is allowed: the key its agent proved, saved under the name the person kept, or seen now when it was
   * known already and is still saved (a key forgotten meanwhile is not saved again). An agent that showed no key saves
   * nothing. */
  async keep({ key, fingerprint, vouched: { verdict }, name, hub }: LinkKey): Promise<KnownAgent | undefined> {
    const { agents } = this.host;
    if (key === undefined || fingerprint === undefined || verdict === undefined) return undefined;
    try {
      if (verdict.kind === 'saved')
        return (await isSaved(agents, fingerprint))
          ? await save(agents, key, verdict.name, new Date(), hub)
          : undefined;
      if (name === undefined) return undefined;
      const made = await save(agents, key, name, new Date(), hub);
      await this.host.saved(made.fingerprint);
      return made;
    } catch (error) {
      console.warn('tabrika: the agent was not saved:', error instanceof Error ? error.message : error);
      return undefined;
    }
  }
}
