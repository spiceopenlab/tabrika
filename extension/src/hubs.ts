// The hubs of a browser profile (0.20.0). A hub is a meeting point the person deployed (broker/) and saved: a server a link
// from another computer goes through. The relay keeps the list, one for the computer; which of them are on in this
// profile is the profile's own, and so is the key it shows through each. No browser call here, so the tests run it in
// Node; hub-door.ts keeps the choices, key-store.ts the keys.
import type { Hub, PairingItem } from './protocol.ts';

/** chrome.storage.local key: the hubs as a connected relay last listed them, and this profile's own choices. */
export const HUBS_KEY = 'hubs';

const HUB_ID = /^[A-Za-z0-9_-]{1,64}$/;
/** A hub's address: a DNS name, lower case, with no scheme, port or path, as the relay reads it (config.ts there). */
const HUB_HOST = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,61}[a-z0-9]$/;

/** The hub of this computer's own agents (0.31.0), "This computer" on every page, by an id no hub of the relay's can have.
 * It is in no list of hubs: this browser keeps whether it is on (local-agents.ts), and the relay never hears of it. */
export const LOCAL_HUB = 'this computer';

export const isHubId = (id: unknown): id is string => typeof id === 'string' && HUB_ID.test(id);
export const isHubHost = (host: unknown): host is string => typeof host === 'string' && HUB_HOST.test(host);

/** The hubs a relay listed, or that were kept, each part checked: anything else is dropped, and so is a second hub of
 * one id or one host. */
export function hubsFrom(said: unknown): Hub[] {
  if (!Array.isArray(said)) return [];
  const hubs: Hub[] = [];
  for (const each of said as unknown[]) {
    if (typeof each !== 'object' || each === null) continue;
    const { id, name, host, everyProfile } = each as Record<string, unknown>;
    if (!isHubId(id) || typeof name !== 'string' || !isHubHost(host)) continue;
    if (hubs.some((hub) => hub.id === id || hub.host === host)) continue;
    hubs.push({ id, name, host, everyProfile: everyProfile === true });
  }
  return hubs;
}

/** The hubs of a relay's list when each entry of it is one; undefined for any other list, of which nothing is known then:
 * a hub left out of it in silence would lose its key and the person's choice here for good. */
export function wholeList(said: readonly unknown[]): Hub[] | undefined {
  const hubs = hubsFrom(said);
  return hubs.length === said.length ? hubs : undefined;
}

/** The one hub of a relay older than 0.20.0, which names its host alone, with no id to change it by. */
export const olderHub = (host: string): Hub => ({ id: '', name: host, host, everyProfile: true });

/** An address as the person typed or pasted it, as the relay will read it: lower case, with no `https://` before it, and
 * no `/` or dot after it; undefined when it is not one. */
export function hubHost(typed: string): string | undefined {
  const host = typed
    .trim()
    .toLowerCase()
    .replace(/^https:\/\//, '')
    .replace(/\/$/, '')
    .replace(/\.$/, '');
  return HUB_HOST.test(host) ? host : undefined;
}

// ---- which are on in this profile ----------------------------------------------------------------------------------

/** What this profile keeps of the hubs: the relay's last list, and the hubs the person switched on or off here, by id. */
export interface KeptHubs {
  list: Hub[];
  on: Record<string, boolean>;
}

/** What was kept, each part checked. */
export function keptHubsIn(stored: unknown): KeptHubs {
  const { list, on } = (typeof stored === 'object' && stored !== null ? stored : {}) as {
    list?: unknown;
    on?: unknown;
  };
  const choices = Object.entries(typeof on === 'object' && on !== null ? on : {}).filter(
    (each): each is [string, boolean] => HUB_ID.test(each[0]) && typeof each[1] === 'boolean',
  );
  return { list: hubsFrom(list), on: Object.fromEntries(choices) };
}

/** Whether a hub is on in this profile: as the person chose here, else as its `everyProfile` says. */
export const hubOn = (hub: Hub, on: KeptHubs['on']): boolean =>
  hub.id === '' || (Object.hasOwn(on, hub.id) ? on[hub.id] === true : hub.everyProfile);

/** What is kept once a connected relay listed `list`: the choice of a hub it no longer lists goes with it, and a hub the
 * person added on this profile's page (`added`: its id, as the relay answered, and the host they typed) is on here, once
 * the list names that id at that host. */
export function followHubs(kept: KeptHubs, list: readonly Hub[], added: ReadonlyMap<string, string>): KeptHubs {
  const chosen = list.flatMap(({ id, host }): [string, boolean][] => {
    if (added.get(id) === host) return [[id, true]];
    return Object.hasOwn(kept.on, id) ? [[id, kept.on[id] === true]] : [];
  });
  return { list: [...list], on: Object.fromEntries(chosen) };
}

/** The pairings of a list made through a hub that is off in this profile: switched off while an Allow of it was under way,
 * or while the relay was away. A pairing whose hub the relay does not list is the relay's to end. */
export const offPairings = (list: readonly PairingItem[], hubs: readonly Hub[], on: KeptHubs['on']): string[] =>
  list.flatMap(({ id, hub }) => {
    const through = hub === undefined ? undefined : hubs.find((each) => each.id === hub);
    return through !== undefined && !hubOn(through, on) ? [id] : [];
  });

// ---- one key for each hub ------------------------------------------------------------------------------------------

/** The key every version before 0.20.0 made, one for the profile, and the hub it is kept for since. */
export const OWN_KEY = 'browser';
export const OWN_KEY_FOR = 'browser for';

/** A hub's name among the keys: its id and its host, so that neither alone gives a key to another hub. */
const keyName = ({ id, host }: Hub): string => `${id} ${host}`;

/** The key this profile signs a hub's links with, and shows to its agents: the one made before 0.20.0 for the hub it is
 * kept for (`ownFor`), which is the first `everyProfile` one that asks, so that the agents known then stay known; every
 * other hub has its own, so that no agent and no server can tell from a key that two hubs meet in one browser. An older
 * relay's one hub has no id: it goes by its host. */
export function keyOf(hub: Hub, ownFor: string | undefined): string {
  if (hub.id === '') return ownFor === undefined || ownFor.endsWith(` ${hub.host}`) ? OWN_KEY : keyName(hub);
  return ownFor === keyName(hub) || (ownFor === undefined && hub.everyProfile) ? OWN_KEY : keyName(hub);
}

/** The hub the key made before 0.20.0 is kept for from now on; undefined for an older relay's, which has no id yet. */
export const keptFor = (hub: Hub): string | undefined => (hub.id === '' ? undefined : keyName(hub));

/** What becomes of the keys once a connected relay listed `hubs`: those of a hub no longer listed go (`drop`), the
 * profile's first one too, so a hub added again starts with a new key; and the first one is kept for the `everyProfile`
 * hub (`ownFor`), when it was for none yet. */
export function keysPlan(
  kept: readonly string[],
  ownFor: string | undefined,
  hubs: readonly Hub[],
): { drop: string[]; ownFor?: string } {
  const names = new Set(hubs.map(keyName));
  const first = hubs.find(({ everyProfile }) => everyProfile);
  const claimed = ownFor ?? (first === undefined || !kept.includes(OWN_KEY) ? undefined : keyName(first));
  const own = claimed !== undefined && names.has(claimed);
  return {
    drop: kept.filter((key) => (key === OWN_KEY || key === OWN_KEY_FOR ? !own : !names.has(key))),
    ...(own && ownFor === undefined ? { ownFor: claimed } : {}),
  };
}
