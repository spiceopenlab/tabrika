// An Allow the person gives on a phone or another browser of theirs (0.22.0), as this browser profile takes it. The relay
// passes it on and may have checked it: this profile decides it all the same, from what it holds itself: the device's
// own key, the agent's key it checked, the ask that link was opened with, and a number it drew for this one Allow. What
// it takes, it keeps for the link, and the pairing the relay then lists is held to that and to nothing more. The rules
// are device-grants.ts's and device-allow.ts's, the devices device-door.ts's, the links link-keys.ts's.
//
// The browser may stop the worker between any two steps. The links it vouched for and its numbers go with it, so an
// Allow under way is refused by the worker that comes after; one taken is in the session's storage by then, and is held.
import { allowChallenge } from './device-allow.js';
import type { Devices } from './device-door.js';
import {
  listedAs,
  type NonceFor,
  Nonces,
  SIGNED_KEY,
  type SignedAllow,
  signedIn,
  signedOf,
  withoutSigned,
  withSigned,
} from './device-grants.js';
import type { DeviceName, HeldDevice } from './devices.js';
import { plain } from './home-view.js';
import { type AgentStore, isSaved, listAgents, lookup, nameFree } from './known-agents.js';
import type { LinkKey, LinkKeys } from './link-keys.js';
import { grantFrom } from './pairing.js';
import type { KeyVerdict, Operations, PairGrant, PairingItem } from './protocol.js';
import { assertionHolds, assertionIn } from './webauthn.js';

/** What an Allow from a device needs of the background (background.ts). */
export interface DeviceAllowsHost {
  devices: Devices;
  links: LinkKeys;
  agents: AgentStore;
  /** This browser as the person's own devices name it, never with its account. */
  name(): Promise<string>;
}

type Asked<O extends keyof Operations> = Operations[O]['request'];
type Answered<O extends keyof Operations> = Operations[O]['result'];
type Taken = Answered<'deviceAllow'>;
const not = (why: 'passkey' | 'late' | 'changed' | 'name' | 'grant'): Taken => ({ taken: false, why });

const NOT_HELD = 'tabrika: this profile holds no such device, or its hub is off here';
const NOT_CHECKED = 'tabrika: this profile checked no agent of that link that a device may allow';

/** A link a device may allow: whose agent proved a key this profile checked, under a name that passes for no saved
 * agent's, with an ask a grant can be held to. */
interface Vouched extends LinkKey {
  key: string;
  fingerprint: string;
  calls: string;
  ask: NonNullable<LinkKey['ask']>;
}

/** What the list of a relay comes to here: the pairings to hold, what the person ticked in one a device allowed, and
 * those not held, each with what the person is told. */
export interface Given {
  list: PairingItem[];
  ticks: Map<string, readonly string[]>;
  refused: { id: string; words: string }[];
}

/** The longest name of an agent or a device in a notification. */
const NAME_MAX = 64;
/** No profile answers this many links at once. */
const TABS_MAX = 32;

export class DeviceAllows {
  private readonly host: DeviceAllowsHost;
  private readonly nonces = new Nonces();
  /** The links the person allowed in a tab of this profile, whose answer the relay may take before a device's. */
  private readonly inTabs = new Set<string>();
  /** The changes of the Allows kept, one at a time. */
  private turn: Promise<unknown> = Promise.resolve();

  constructor(host: DeviceAllowsHost) {
    this.host = host;
  }

  // ---- what the relay asks -------------------------------------------------------------------------------------------

  /** A device entered its page: how this browser is called there, and whether the device may allow a new agent here. */
  async entered(of: Asked<'deviceEntered'>): Promise<Answered<'deviceEntered'>> {
    await this.device(of);
    const [name, newAgents] = await Promise.all([this.host.name(), this.host.devices.newAgents(of.hub)]);
    return { name, newAgents };
  }

  /** A device opened a link whose agent just connected: this profile checks the agent's own signature, and says what it
   * holds of its key. */
  async opened(request: Asked<'deviceOpened'>): Promise<Answered<'deviceOpened'>> {
    const { devices, links } = this.host;
    const hub = await devices.hubOf(request);
    if (hub === undefined) throw new Error(NOT_HELD);
    const signed = await links.open(hub, request);
    await this.device(request);
    return { ...signed, newAgents: await devices.newAgents(request.hub) };
  }

  /** A number for one Allow of that link by that device. */
  async nonce(request: Asked<'deviceNonce'>): Promise<Answered<'deviceNonce'>> {
    await this.device(request);
    if (this.vouched(request) === undefined) throw new Error(NOT_CHECKED);
    return { nonce: this.nonces.give(request, Date.now()) };
  }

  /** The device allowed that link in this profile. Its number is spent as this starts, whatever follows: of two answers
   * with one number, the second is late. Then, in order: the device; the link and its agent, as they stand now; the
   * number; the grant, within what the link asked; the name; and the passkey, over the text this profile builds from
   * its own keeping. Each wait may have changed any of it, so all of it is read again before the Allow counts. */
  async allow(request: Asked<'deviceAllow'>): Promise<Taken> {
    const inTime = this.nonces.take(request.nonce, request, Date.now());
    const device = await this.device(request);
    const link = this.vouched(request);
    if (link === undefined || !(await this.stands(request, link))) return not('changed');
    if (!inTime) return not('late');
    const { calls, ask, fingerprint, key } = link;
    const grant = grantFrom({ sites: ask.sites, askedForMs: ask.forMs, writeNow: true }, request.grant);
    if (grant === undefined) return not('grant');
    const { name } = request;
    if (!(await this.named(link, name))) return not('name');
    const count = await answered(device, request, link, grant);
    if (count === undefined) return not('passkey');
    // the hub switched off, the device removed, the agent forgotten or the switch turned off meanwhile
    const counts = async (): Promise<boolean> =>
      (await this.host.devices.held(request))?.key === device.key &&
      (await this.named(link, name)) &&
      (await this.stands(request, link));
    if (!(await counts())) return not('changed');
    if (!(await this.host.devices.counted(device, count))) return not('passkey');
    const { hub, credential } = device;
    const taken: SignedAllow = {
      ...{ link: request.link, hub, credential, device: device.name },
      ...{ agent: calls, key, fingerprint, grant, at: Date.now() },
      ...(name === undefined ? {} : { name }),
    };
    await this.change((kept) => withSigned(kept, taken, taken.at));
    if (!(await counts())) {
      await this.change((kept) => withoutSigned(kept, taken));
      return not('changed');
    }
    // a tab that shows this link too says the agent's name as it is kept
    if (name !== undefined) link.name = name;
    return { taken: true };
  }

  /** The device this profile holds, its hub on here: an error for any other. */
  private async device(of: DeviceName): Promise<HeldDevice> {
    const held = await this.host.devices.held(of);
    if (held === undefined) throw new Error(NOT_HELD);
    return held;
  }

  /** What this profile vouched for a link through this hub, when a device may allow its agent at all. */
  private vouched({ link, hub }: NonceFor): Vouched | undefined {
    const entry = this.host.links.get(link);
    if (entry === undefined || entry.hub !== hub || kindOf(entry) === undefined) return undefined;
    const { key, fingerprint, calls, ask } = entry;
    return key === undefined || fingerprint === undefined || calls === undefined || ask === undefined
      ? undefined
      : (entry as Vouched);
  }

  /** Whether the link's agent is still what it was as its key was checked: saved, the same one; or new, with no saved
   * agent it could pass for, while the person lets a device allow a new one here. */
  private async stands({ hub, link: id }: NonceFor, link: Vouched): Promise<boolean> {
    const was = link.vouched.verdict;
    const { verdict } = await lookup(this.host.agents, link.key, link.calls);
    const same =
      was?.kind === 'saved'
        ? verdict.kind === 'saved' && verdict.since === was.since
        : verdict.kind === 'unsaved' && (await this.host.devices.newAgents(hub));
    return same && this.host.links.get(id) === link;
  }

  /** Whether that name may go with the Allow: none for a saved agent, which has its own; for a new one a name that looks
   * like no saved agent's, exactly as it is kept, since the passkey signed it so. */
  private async named(link: Vouched, name: unknown): Promise<boolean> {
    if (kindOf(link) === 'saved') return name === undefined;
    if (typeof name !== 'string') return false;
    const check = nameFree(name, await listAgents(this.host.agents));
    return check.ok && check.name === name;
  }

  // ---- the tabs of the same link -------------------------------------------------------------------------------------

  /** The person's Allow in a tab of this profile left for the relay (`sent`), or the relay did not take it. */
  answeredInTab(link: string, sent: boolean): void {
    this.inTabs.delete(link);
    if (sent) this.inTabs.add(link);
    for (const oldest of this.inTabs) {
      if (this.inTabs.size <= TABS_MAX) break;
      this.inTabs.delete(oldest);
    }
  }

  /** The relay's link closed: the numbers go, as the links do. */
  lost(): void {
    this.nonces.clear();
  }

  // ---- the pairings the relay lists ----------------------------------------------------------------------------------

  /** The relay's list as the rules are to hold it (in their turn), `held` being those they hold already. One a device
   * allowed is held to what its passkey signed, and its new agent is saved under the name signed with it; one that says
   * more, or that this profile took no such Allow of, is not held. */
  async given(list: readonly PairingItem[], held: (id: string) => boolean): Promise<Given> {
    const given: Given = { list: [], ticks: new Map(), refused: [] };
    const kept = list.every(({ id }) => held(id)) ? [] : await this.read();
    for (const item of list) {
      const { id } = item;
      const signed = signedOf(kept, item);
      const how = held(id) ? 'listed' : listedAs(item, signed, this.inTabs.has(id), Date.now());
      if (how === 'over') continue;
      if (how === 'listed') given.list.push(item);
      else if (how === 'more' || how === 'unsigned') given.refused.push({ id, words: refusedWords(item, signed, how) });
      else if (await this.keeps(how.signed)) {
        given.list.push(how.held);
        given.ticks.set(id, how.signed.grant.writeNow ?? []);
      } else given.refused.push({ id, words: refusedWords(item, signed, 'changed') });
    }
    return given;
  }

  /** Whether an Allow taken still counts as its pairing starts: its device is held, its hub on, and its agent is saved
   * still, or is saved now under the name that was signed. */
  private async keeps({ hub, credential, agent, key, fingerprint, name }: SignedAllow): Promise<boolean> {
    if ((await this.host.devices.held({ hub, credential })) === undefined) return false;
    if (name === undefined && !(await isSaved(this.host.agents, fingerprint))) return false;
    const verdict: KeyVerdict = name === undefined ? { kind: 'saved', name: agent, since: '' } : { kind: 'unsaved' };
    // a name taken meanwhile leaves the agent unsaved, as at an Allow in a tab: its pairing stands
    await this.host.links.keep({
      key,
      fingerprint,
      vouched: { verdict },
      hub,
      ...(name === undefined ? {} : { name }),
    });
    return true;
  }

  // ---- what is kept --------------------------------------------------------------------------------------------------

  /** The Allows kept, once what was under way landed; none while they cannot be read, and no pairing of theirs starts. */
  private async read(): Promise<SignedAllow[]> {
    await this.turn;
    const stored = await chrome.storage.session.get(SIGNED_KEY).catch((error: unknown): Record<string, unknown> => {
      console.warn('tabrika: the Allows taken from a device were not read:', error);
      return {};
    });
    return signedIn(stored[SIGNED_KEY]);
  }

  /** Changes what is kept, in turn; rejects when it could not be, and the Allow then does not count. */
  private change(make: (kept: SignedAllow[]) => SignedAllow[]): Promise<void> {
    const next = this.turn.then(async () => {
      const stored: Record<string, unknown> = await chrome.storage.session.get(SIGNED_KEY);
      await chrome.storage.session.set({ [SIGNED_KEY]: make(signedIn(stored[SIGNED_KEY])) });
    });
    this.turn = next.catch(() => {});
    return next;
  }
}

/** What this profile holds of a link's agent, when a device may allow it: saved, or new. Never one whose name looks like
 * a saved agent's, though the person said in a tab that it is another, nor one that showed no key. */
function kindOf({ vouched: { verdict, noKey } }: LinkKey): 'saved' | 'unsaved' | undefined {
  return noKey === true || verdict === undefined || verdict.kind === 'clash' ? undefined : verdict.kind;
}

/** The count a device's passkey answered with over this very Allow; undefined when its answer does not hold. */
async function answered(
  device: HeldDevice,
  { link, h, nonce, name, assertion }: Asked<'deviceAllow'>,
  { calls, fingerprint }: Vouched,
  grant: PairGrant,
): Promise<number | undefined> {
  const said = assertionIn(assertion);
  if (said === undefined || typeof h !== 'string') return undefined;
  const { host, room, relayKey, credential } = device;
  const allow = { link, agent: calls, agentKey: fingerprint, nonce, grant, ...(name === undefined ? {} : { name }) };
  try {
    const challenge = await allowChallenge({ host, room, key: relayKey, h, credential }, allow);
    return (await assertionHolds(device, host, challenge, said))?.count;
  } catch {
    return undefined; // a line no text can hold
  }
}

/** What the person is told of a pairing that is not held. */
function refusedWords(
  { agent, device }: PairingItem,
  signed: SignedAllow | undefined,
  why: 'more' | 'unsigned' | 'changed',
): string {
  const from = plain(String(signed?.device ?? device?.name ?? ''), NAME_MAX) || 'a device';
  const said = {
    more: `it would get more than you allowed on ${from}`,
    unsigned: `this browser took no Allow of it from ${from}`,
    changed: `what you allowed on ${from} was taken back before it started`,
  }[why];
  return `Tabrika did not let ${plain(agent, NAME_MAX)} in: ${said}. Ask it for a new link.`;
}
