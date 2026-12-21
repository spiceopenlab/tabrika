// What this browser profile takes of an Allow the person gave on a device (0.22.0): the numbers it draws for one, what a
// link asks, and the grant the device's passkey signed, kept until the relay lists the pairing, which is then held to
// that grant and to nothing the list says more. And which first changes that device may then answer (0.23.0). No browser
// call here, so the tests run it in Node; device-allows.ts and device-writes.ts run these rules.
import { type Bytes, fromBase64url } from './bytes.ts';
import { NONCE_MS, newNonce, type Signing } from './device-allow.ts';
import { goodName, isCredential } from './device-knock.ts';
import { type DeviceName, type HeldDevice, isNamed, partsOf } from './devices.ts';
import { ASK_MS, type HeldGrant, holdable } from './grant-rules.ts';
import { isHubId } from './hubs.ts';
import { nameFree } from './known-agents.ts';
import { isAgentName, validLength } from './pairing.ts';
import type { PairGrant, PairingItem, Site } from './protocol.ts';
import { assertionHolds, assertionIn } from './webauthn.ts';

// ---- a browser's numbers -------------------------------------------------------------------------------------------

/** The most numbers a profile keeps: a page in sight asks a new one every 90 seconds, for each of its links. */
export const NONCES_MAX = 8;
/** The most first changes a device is told of at once, and the numbers kept of each: every list has new ones, and the person may be
 * at their passkey with one of those before. */
export const ASKS_MAX = 8;
export const NUMBERS_EACH = 16;

/** What a number is for: one link, on one device; or, of a profile's other numbers, the ask about one site of a pairing,
 * which `link` then names (device-writes.ts). */
export interface NonceFor extends DeviceName {
  link: string;
}

/** The numbers drawn and not used yet, in the worker's memory alone: one that stopped has none, so nothing signed before
 * that counts any more. `max`: how many in all; `each`: how many of one ask, so that those of another never push out the
 * one the person is signing now. */
export class Nonces {
  readonly #kept = new Map<string, NonceFor & { at: number }>();
  readonly #max: number;
  readonly #each: number;

  constructor(max = NONCES_MAX, each = max) {
    this.#max = max;
    this.#each = each;
  }

  give({ hub, credential, link }: NonceFor, now: number): string {
    const nonce = newNonce();
    this.#kept.set(nonce, { hub, credential, link, at: now });
    const its = [...this.#kept].filter(([, of]) => isNamed({ hub, credential })(of) && of.link === link);
    for (const [old] of its.slice(0, -this.#each)) this.#kept.delete(old);
    for (const oldest of this.#kept.keys()) {
      if (this.#kept.size <= this.#max) break;
      this.#kept.delete(oldest);
    }
    return nonce;
  }

  /** Takes a number, which counts no more whatever comes of it: whether it was this link's on this device, and in time.
   * Nothing waits in here, so of two Allows with one number only the first has it. */
  take(nonce: string, of: NonceFor, now: number): boolean {
    const kept = this.#kept.get(nonce);
    this.#kept.delete(nonce);
    if (kept === undefined || !isNamed(of)(kept) || kept.link !== of.link) return false;
    const age = now - kept.at;
    return age >= 0 && age < NONCE_MS;
  }

  clear(): void {
    this.#kept.clear();
  }
}

// ---- a passkey's answer ----------------------------------------------------------------------------------------------

/** The count a device's passkey answered with over `challengeOf`, a text this profile builds of its own keeping, on
 * channel `h`; undefined when its answer does not hold. */
export async function countAnswered(
  device: HeldDevice,
  { h, assertion }: { h: unknown; assertion: unknown },
  challengeOf: (signing: Signing) => Promise<Bytes>,
): Promise<number | undefined> {
  const said = assertionIn(assertion);
  if (said === undefined || typeof h !== 'string') return undefined;
  const { host, room, relayKey, credential } = device;
  try {
    const challenge = await challengeOf({ host, room, key: relayKey, h, credential });
    return (await assertionHolds(device, host, challenge, said))?.count;
  } catch {
    return undefined; // a line no text can hold
  }
}

// ---- what a link asks ----------------------------------------------------------------------------------------------

/** What a link asks: its sites, sorted by host, and its length. */
export interface LinkAsk {
  sites: Site[];
  forMs: number;
}

/** The most sites a link asks (the relay's own limit: grant.ts). */
const SITES_MAX = 20;
const byHost = (a: Site, b: Site): number => (a.host < b.host ? -1 : a.host > b.host ? 1 : 0);

/** An ask, each part checked: sites the browser's rules can hold, each once, and a length a pairing may have. */
export function askIn(sites: unknown, forMs: unknown): LinkAsk | undefined {
  if (!holdable(sites) || sites.length > SITES_MAX || !validLength(forMs)) return undefined;
  if (new Set(sites.map(({ host }) => host)).size !== sites.length) return undefined;
  return { sites: sites.map(({ host, write }) => ({ host, write })).sort(byHost), forMs };
}

/** The ask of a link the person opened in a tab, as its own address says it (`w:crm.example.com,r:docs.example.com`):
 * undefined for a link of the older form, which names no sites. */
export function askOfLink({ sites, forMs }: { sites?: string; forMs: number }): LinkAsk | undefined {
  const named = (sites ?? '').split(',').map((part) => {
    const [, access, host] = /^([rw]):(.+)$/.exec(part) ?? [];
    return { host, write: access === 'w' };
  });
  return askIn(named, forMs);
}

/** Whether two asks are one. */
export const sameAsk = (a: LinkAsk, b: LinkAsk): boolean => JSON.stringify(a) === JSON.stringify(b);

// ---- the grant a device signed -------------------------------------------------------------------------------------

/** chrome.storage.session key: what each Allow this profile took said. The browser's session keeps it, so that a worker
 * the browser stopped in between holds the pairing to it all the same. */
export const SIGNED_KEY = 'deviceAllows';
const SIGNED_MAX = 32;

/** An Allow this profile took from a device: what its passkey signed (`grant`, and `name` for a new agent), the agent
 * as its link names it and the key it proved, and the device's name; `at`: when it was taken. */
export interface SignedAllow extends NonceFor {
  device: string;
  agent: string;
  key: string;
  fingerprint: string;
  grant: PairGrant;
  name?: string;
  at: number;
}

const LINK_ID = /^[A-Za-z0-9_-]{22}$/;
const KEY_TEXT_MAX = 1024;

const endOf = ({ grant, at }: SignedAllow): number => at + grant.forMs;

/** A grant as it was kept, its ticks on sites it changes alone. */
function grantKept(value: unknown): PairGrant | undefined {
  const { sites, forMs, writeNow } = partsOf(value);
  const ask = askIn(sites, forMs);
  if (ask === undefined) return undefined;
  if (writeNow === undefined) return ask;
  if (!Array.isArray(writeNow)) return undefined;
  const ticks = ask.sites.filter(({ host, write }) => write && writeNow.includes(host)).map(({ host }) => host);
  return ticks.length === writeNow.length ? { ...ask, writeNow: ticks } : undefined;
}

/** What was kept, each part checked: anything else is dropped, and the agent of such an Allow is not let in. */
export function signedIn(stored: unknown): SignedAllow[] {
  if (!Array.isArray(stored)) return [];
  return (stored as unknown[]).flatMap((each): SignedAllow[] => {
    const { link, hub, credential, device, agent, key, fingerprint, grant: kept, name, at } = partsOf(each);
    const grant = grantKept(kept);
    if (typeof link !== 'string' || !LINK_ID.test(link) || !isHubId(hub) || !isCredential(credential)) return [];
    if (!goodName(device) || typeof agent !== 'string' || !isAgentName(agent) || grant === undefined) return [];
    if (typeof key !== 'string' || !fromBase64url(key, KEY_TEXT_MAX)?.length) return [];
    if (typeof fingerprint !== 'string' || fromBase64url(fingerprint)?.length !== 32) return [];
    if (typeof at !== 'number' || !Number.isSafeInteger(at)) return [];
    if (name !== undefined && (typeof name !== 'string' || !nameFree(name, []).ok)) return [];
    const named = name === undefined ? {} : { name };
    return [{ link, hub, credential, device, agent, key, fingerprint, grant, ...named, at }];
  });
}

const isOf =
  (of: NonceFor) =>
  (each: NonceFor): boolean =>
    each.link === of.link && isNamed(of)(each);

/** What is kept once this Allow was taken: the last one of its link and device, and none past its end. */
export function withSigned(kept: readonly SignedAllow[], taken: SignedAllow, now: number): SignedAllow[] {
  return [...kept.filter((each) => !isOf(taken)(each) && endOf(each) > now), taken].slice(-SIGNED_MAX);
}

export const withoutSigned = (kept: readonly SignedAllow[], of: NonceFor): SignedAllow[] =>
  kept.filter((each) => !isOf(of)(each));

/** The Allow taken that a pairing of the relay's list comes from: of the device the list names, two of which may have
 * allowed one link at once and the relay taken one; or, when it names none, the last one of that link. */
export const signedOf = (kept: readonly SignedAllow[], { id, device }: PairingItem): SignedAllow | undefined =>
  kept.findLast(
    ({ link, credential }) => link === id && (device === undefined || credential === partsOf(device).credential),
  );

// ---- the pairing the relay lists -----------------------------------------------------------------------------------

/** How much later than the signed end the relay may write a pairing's: it records an Allow a moment after this profile
 * took it, and has a few seconds for each step between. The pairing ends here at the signed end all the same. */
export const RECORD_MS = 30_000;

/** What becomes of a pairing the relay lists that this profile does not hold yet: held as listed, with nothing of a
 * device in it; held as `signed` says; let go in silence, its time being over; or not held, since the list says more
 * than the person signed (`more`), or a device this profile took no Allow from (`unsigned`). */
export type Listed = 'listed' | 'over' | 'more' | 'unsigned' | { held: PairingItem; signed: SignedAllow };

/** `signed`: the Allow taken for it (`signedOf`). `inTab`: the person also allowed this link in a tab of this profile:
 * the relay takes one answer, and names a device when it was a device's. */
export function listedAs(item: PairingItem, signed: SignedAllow | undefined, inTab: boolean, now: number): Listed {
  const { device, hub, sites } = item;
  if (device === undefined && (signed === undefined || inTab)) return 'listed';
  const until = Date.parse(item.until);
  if (signed === undefined) return until <= now + RECORD_MS ? 'over' : 'unsigned';
  const end = endOf(signed);
  if (end <= now) return 'over';
  const same =
    item.agent === signed.agent && item.fingerprint === signed.fingerprint && (hub === undefined || hub === signed.hub);
  const within =
    holdable(sites) &&
    sites.every(({ host, write }) =>
      signed.grant.sites.some((kept) => kept.host === host && (kept.write || write === false)),
    );
  if (!same || !within || !(until <= end + RECORD_MS)) return 'more';
  const held = { ...item, sites: signed.grant.sites, until: new Date(Math.min(until, end)).toISOString() };
  return { held, signed };
}

// ---- the first changes of a pairing a device allowed ---------------------------------------------------------------

/** An agent's first change on `site` that waits for the person, in the pairing `grant`, until `until` (ms since the
 * epoch). */
export interface DeviceAsk {
  grant: HeldGrant;
  site: string;
  until: number;
}

/** The first changes the device `of` may answer at `now` (0.23.0), the soonest to end first: the open ones, in their 5
 * minutes, of the live pairings its own passkey allowed in this profile. What the relay says of a pairing's device
 * counts for nothing here. */
export function deviceAsks(grants: readonly HeldGrant[], of: DeviceName, now: number): DeviceAsk[] {
  return grants
    .filter(({ device }) => device !== undefined && isNamed(of)(device))
    .flatMap((grant) =>
      grant.writeAsks
        .filter(({ answer }) => answer === undefined)
        .map(({ site, at }) => ({ grant, site, until: Math.min(at + ASK_MS, Date.parse(grant.until)) })),
    )
    .filter(({ until }) => until > now)
    .sort((a, b) => a.until - b.until);
}
