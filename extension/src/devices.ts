// The phones and other browsers of a browser profile (0.21.0). A device is added to a hub of this computer, and each
// profile that said yes to it keeps its key itself: what this profile keeps, how it is read back, and what a relay's list
// changes of it. A list drops a device and never adds one. No browser call here, so the tests run it in Node;
// device-door.ts keeps them.
import { fromBase64url } from './bytes.ts';
import { ES256, goodName, isCredential, type PasskeyAlg, RS256 } from './device-knock.ts';
import type { HomeDevice } from './home.ts';
import { isHubHost, isHubId } from './hubs.ts';
import type { Device } from './protocol.ts';

/** chrome.storage.local key: the devices this profile holds, those the person said Not here to, and the hubs whose
 * devices may allow a new agent here. */
export const DEVICES_KEY = 'devices';

/** A device by its hub and its passkey's id, which no two of a hub share. */
export interface DeviceName {
  hub: string;
  credential: string;
}

/** A device this profile holds: what it was when the person added it here. `count` is its passkey's own counter. */
export interface HeldDevice extends DeviceName {
  host: string;
  room: string;
  relayKey: string;
  alg: PasskeyAlg;
  key: string;
  name: string;
  email: string;
  shared: boolean;
  added: string;
  count: number;
}

/** `newAgents` (0.22.0): the hubs whose devices may allow an agent this profile does not know, by id. */
export interface KeptDevices {
  list: HeldDevice[];
  notHere: DeviceName[];
  newAgents: string[];
}

export const NO_DEVICES: KeptDevices = { list: [], notHere: [], newAgents: [] };

/** A device's name in a set. */
export const nameOf = ({ hub, credential }: DeviceName): string => `${hub} ${credential}`;
export const isNamed =
  (name: DeviceName) =>
  (each: DeviceName): boolean =>
    each.hub === name.hub && each.credential === name.credential;

// ---- what was read, each part checked ------------------------------------------------------------------------------

/** The longest address there is, and the longest public key, in base64url (device-knock.ts reads it whole). */
const EMAIL_MAX = 254;
const KEY_TEXT_MAX = 1366;
const ADDED_IN_MAX = 300;

const isBytes = (text: unknown, size: number): text is string => fromBase64url(text)?.length === size;
export const isRoom = (room: unknown): room is string => isBytes(room, 16);
export const isRelayKey = (key: unknown): key is string => isBytes(key, 32);
const isTime = (text: unknown): text is string => typeof text === 'string' && !Number.isNaN(Date.parse(text));

/** The address that signed in on the hub: refused, never repaired, when it is not one of one plain line. */
export const goodEmail = (email: unknown): email is string =>
  typeof email === 'string' && email.length <= EMAIL_MAX && /^[^\s@\p{C}\p{Z}]+@[^\s@\p{C}\p{Z}]+$/u.test(email);

/** What a value holds by name, whatever it is: nothing when it is no object. */
export const partsOf = (value: unknown): Record<string, unknown> =>
  typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : {};
const listIn = (value: unknown): readonly unknown[] => (Array.isArray(value) ? value : []);

/** The parts a device has wherever it is written; undefined when one is missing or of another shape. */
type DeviceParts = Omit<HeldDevice, 'host' | 'count'>;
function deviceParts(value: unknown): DeviceParts | undefined {
  const { hub, room, relayKey, credential, alg, key, name, email, shared, added } = partsOf(value);
  if (!isHubId(hub) || !isRoom(room) || !isRelayKey(relayKey) || !isCredential(credential)) return undefined;
  if (alg !== ES256 && alg !== RS256) return undefined;
  if (typeof key !== 'string' || key === '' || fromBase64url(key, KEY_TEXT_MAX) === undefined) return undefined;
  if (!goodName(name) || !goodEmail(email) || typeof shared !== 'boolean' || !isTime(added)) return undefined;
  return { hub, room, relayKey, credential, alg, key, name, email, shared, added };
}

/** What was kept; anything that is no device or no answer is dropped, and so is a second one of a name. */
export function keptDevicesIn(stored: unknown): KeptDevices {
  const { list, notHere, newAgents } = partsOf(stored);
  const held: HeldDevice[] = [];
  for (const each of listIn(list)) {
    const parts = deviceParts(each);
    const { host, count } = partsOf(each);
    if (parts === undefined || !isHubHost(host) || held.some(isNamed(parts))) continue;
    if (typeof count !== 'number' || !Number.isSafeInteger(count) || count < 0) continue;
    held.push({ ...parts, host, count });
  }
  const refused = listIn(notHere).flatMap((each): DeviceName[] => {
    const { hub, credential } = partsOf(each);
    return isHubId(hub) && isCredential(credential) ? [{ hub, credential }] : [];
  });
  const hubs = listIn(newAgents).filter(isHubId);
  return followSwitches({ list: held, notHere: refused, newAgents: [...new Set(hubs)] });
}

/** A device as the relay says it; undefined for anything else. */
export function deviceIn(said: unknown): Device | undefined {
  const parts = deviceParts(said);
  const { used, addedIn, mine, lost } = partsOf(said);
  if (parts === undefined || !isTime(used) || typeof addedIn !== 'string' || addedIn.length > ADDED_IN_MAX) {
    return undefined;
  }
  return typeof mine === 'boolean' && typeof lost === 'boolean' ? { ...parts, used, addedIn, mine, lost } : undefined;
}

/** The devices of a relay's list when each entry of it is one, no two of a name; undefined for any other list, of which
 * nothing is known then: a device left out of it in silence would lose its key here for good. */
export function listedDevices(said: unknown): Device[] | undefined {
  if (!Array.isArray(said)) return undefined;
  const devices = said.flatMap((each) => deviceIn(each) ?? []);
  const names = new Set(devices.map(nameOf));
  return devices.length === said.length && names.size === said.length ? devices : undefined;
}

// ---- what changes of it --------------------------------------------------------------------------------------------

/** What lets a hub's devices allow new agents goes with the last of them held here: a device added later starts with it
 * off, as the first did. */
function followSwitches(kept: KeptDevices): KeptDevices {
  return { ...kept, newAgents: kept.newAgents.filter((id) => kept.list.some(({ hub }) => hub === id)) };
}

/** Whether the relay means the device this profile holds: the very same key, in the same room. */
export const isSame = (
  held: Pick<Device, 'hub' | 'credential' | 'room' | 'relayKey' | 'alg' | 'key'>,
  device: Device,
): boolean =>
  isNamed(held)(device) &&
  held.room === device.room &&
  held.relayKey === device.relayKey &&
  held.alg === device.alg &&
  held.key === device.key;

/** What is kept once a connected relay listed `listed`. A device goes when the list names it no more, or not as one this
 * profile holds (its adding stopped halfway), and when its hub is not on here (`on`); `safe` are the ones being added
 * now, which the relay lists only once it heard they are kept. An answer Not here goes with its device. */
export function followDevices(
  { list, notHere, newAgents }: KeptDevices,
  listed: readonly Device[],
  on: ReadonlySet<string>,
  safe: ReadonlySet<string>,
): KeptDevices {
  return followSwitches({
    list: list.filter(
      (held) =>
        on.has(held.hub) && (safe.has(nameOf(held)) || listed.some((device) => device.mine && isSame(held, device))),
    ),
    notHere: notHere.filter((name) => listed.some(isNamed(name))),
    newAgents,
  });
}

/** The devices once this one is held here, whatever was answered about it before. */
export const withDevice = (kept: KeptDevices, device: HeldDevice): KeptDevices => ({
  ...kept,
  list: [...kept.list.filter((each) => !isNamed(device)(each)), device],
  notHere: kept.notHere.filter((each) => !isNamed(device)(each)),
});

export const withoutDevice = (kept: KeptDevices, name: DeviceName): KeptDevices =>
  followSwitches({ ...kept, list: kept.list.filter((each) => !isNamed(name)(each)) });

/** The devices once a hub was switched off here: its own go. What was answered Not here stays for when it is on again. */
export const withoutHub = (kept: KeptDevices, hub: string): KeptDevices =>
  followSwitches({ ...kept, list: kept.list.filter((each) => each.hub !== hub) });

export const withNotHere = (kept: KeptDevices, { hub, credential }: DeviceName): KeptDevices => ({
  ...kept,
  notHere: [...kept.notHere.filter((each) => !isNamed({ hub, credential })(each)), { hub, credential }],
});

/** The devices once a hub's may allow a new agent here, or no more (0.22.0). */
export const withNewAgents = (kept: KeptDevices, hub: string, on: boolean): KeptDevices =>
  followSwitches({ ...kept, newAgents: [...kept.newAgents.filter((id) => id !== hub), ...(on ? [hub] : [])] });

/** The devices once this one's passkey answered with this count (0.22.0): above the kept one, or 0 for a passkey that
 * counts nothing. Undefined when the device is gone or another now, or its passkey counted as far meanwhile. */
export function withCount(kept: KeptDevices, device: HeldDevice, count: number): KeptDevices | undefined {
  const held = kept.list.find(isNamed(device));
  if (held?.key !== device.key || !(count > held.count || (count === 0 && held.count === 0))) return undefined;
  return { ...kept, list: kept.list.map((each) => (each === held ? { ...held, count } : each)) };
}

/** The devices as the home page shows them, oldest first: those of the relay's list whose hub is on here, each as this
 * profile stands to it; or, with no list, the ones it holds. */
export function homeDevices(
  kept: KeptDevices,
  listed: readonly Device[] | undefined,
  on: ReadonlySet<string>,
): HomeDevice[] {
  const oldestFirst = (a: HomeDevice, b: HomeDevice): number =>
    Date.parse(a.added) - Date.parse(b.added) || (a.credential < b.credential ? -1 : 1);
  type Shown = Pick<Device, 'hub' | 'credential' | 'name' | 'email' | 'shared' | 'added'>;
  const shown = ({ hub, credential, name, email, shared, added }: Shown): Shown => ({
    hub,
    credential,
    name,
    email,
    shared,
    added,
  });
  if (listed === undefined) {
    const held = kept.list.filter(({ hub }) => on.has(hub));
    return held.map((each): HomeDevice => ({ ...shown(each), lost: false, here: 'yes' })).sort(oldestFirst);
  }
  return listed
    .flatMap((device): HomeDevice[] => {
      if (!on.has(device.hub)) return [];
      const { addedIn, lost, used } = device;
      const held = kept.list.find((each) => isSame(each, device));
      const here = held !== undefined ? 'yes' : kept.notHere.some(isNamed(device)) ? 'no' : 'ask';
      return [{ ...shown(held ?? device), used, addedIn, lost, here }];
    })
    .sort(oldestFirst);
}
