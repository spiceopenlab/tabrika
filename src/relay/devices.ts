// The phones and other browsers the person added to their hubs (0.21.0), and this computer's room on each of those hubs:
// `<tabrika home>/devices.json`. It holds what opens each room (its seat's secret, this computer's private key for that
// hub), so only this user reads it, and none of it is ever said. The relay alone writes it, whole (relay-devices.ts).
// Every part of it is checked as it is read: a file that is not exactly what Tabrika writes is set aside, and one a
// later Tabrika wrote is left as it is.
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { fromBase64url, toBase64url } from '../../extension/src/bytes.ts';
import { ES256, goodName, isCredential, RS256 } from '../../extension/src/device-knock.ts';
import type { Device, Hub } from '../../extension/src/protocol.ts';
import { meetingPointHost } from './config.ts';
import type { PushTo } from './device-talk.ts';
import { newKeyPair } from './noise.ts';
import { pushTaken, type Vapid, vapidIn } from './push.ts';
import { randomId, randomSecret } from './remote.ts';
import { codeOf, messageOf, patiently, type Say, setAside, writeWhole } from './whole-file.ts';

/** The most devices one hub's room keeps: with every hub full, their list still fits one message to a browser. */
export const DEVICES_MAX = 10;
/** The most browser profiles that hold one device. */
export const INSTALLS_MAX = 40;
/** The longest name of a browser kept with a device. */
const BROWSER_NAME_MAX = 120;
/** The longest email address there is. */
const EMAIL_MAX = 254;
/** A passkey's public key, SPKI DER in base64url, at most. */
const KEY_TEXT_MAX = 1366;

/** A device as the file keeps it. `credential`, `alg` and `key`: its passkey's id, kind and public key; `installs`: the
 * browser profiles whose extension said it holds that key; `pending`: its saving is not done yet, so it is in no list,
 * and it is dropped unless the browser that saves it says so in time; `count`: the last count its passkey answered with
 * (0.22.0), none for one that counts nothing; `push`: where its notifications go (0.24.0), none while they are off. */
export interface HeldDevice {
  credential: string;
  alg: number;
  key: string;
  shared: boolean;
  name: string;
  email: string;
  added: string;
  used: string;
  addedIn: string;
  installs: string[];
  pending?: true;
  count?: number;
  push?: PushTo;
}

/** This computer's room on one hub. `hub` and `host`: the hub's id and its address, and it is that hub's only while both
 * are; `seat`: the secret that opens the room as this computer; `key` and `secret`: this computer's X25519 key pair for
 * that hub alone; `owner`: the hash of the email its first device signed in with (`ownerOf`), once one was added;
 * `lost`: the hub said it has no such room, and it is never asked for it again; `names`: what each browser profile that
 * holds a device is called on the devices (0.22.0), as its extension last said it, for one that is not open; `vapid`: what
 * its devices' notifications are signed with (0.24.0), made as the first of them signs in. */
export interface Home {
  hub: string;
  host: string;
  room: string;
  seat: string;
  key: string;
  secret: string;
  owner?: string;
  lost?: true;
  names?: Record<string, string>;
  vapid?: Vapid;
  devices: HeldDevice[];
}

/** Where the devices are kept. */
export const devicesPath = (home: string): string => join(home, 'devices.json');

/** What a hub's room keeps of the email its devices sign in with: the SHA-256 of the room and the email. */
export const ownerOf = (room: string, email: string): string =>
  createHash('sha256').update(`${room}\n${email}`).digest('base64url');

/** Whether a home is this hub's: the same id at another address is another server. */
export const isHomeOf = (home: Home, hub: Pick<Hub, 'id' | 'host'>): boolean =>
  home.hub === hub.id && home.host === hub.host;

/** One email address as a hub gives it: trimmed, in lower case, with nothing unseen in it. */
export const goodEmail = (email: unknown): email is string =>
  typeof email === 'string' &&
  email.length <= EMAIL_MAX &&
  email === email.toLowerCase() &&
  /^[^\s@\p{C}\p{Z}]+@[^\s@\p{C}\p{Z}]+$/u.test(email);

/** A browser's name as it is kept with a device: one line, bounded. */
export const browserText = (name: string): string =>
  [...name.replace(/[\p{C}\p{Zl}\p{Zp}\s]+/gu, ' ').trim()].slice(0, BROWSER_NAME_MAX).join('').trim() || 'a browser';

/** A room for a hub that has none of this computer's: its id, its secret and its key are new, each time. */
export async function newHome({ id, host }: Pick<Hub, 'id' | 'host'>): Promise<Home> {
  const { key, secret } = await newKeyPair();
  return {
    hub: id,
    host,
    room: randomId(),
    seat: randomSecret(),
    key: toBase64url(key),
    secret: toBase64url(secret),
    devices: [],
  };
}

/** The names a home keeps once it holds these devices: those of the browser profiles that hold one still. */
export function namesHeld({ names }: Pick<Home, 'names'>, devices: readonly HeldDevice[]): Pick<Home, 'names'> {
  if (names === undefined) return {};
  const held = Object.entries(names).filter(([install]) => devices.some(({ installs }) => installs.includes(install)));
  return { names: Object.fromEntries(held) };
}

/** A home without the device whose saving is not done. */
export const withoutPending = (home: Home): Home => ({
  ...home,
  devices: home.devices.filter(({ pending }) => pending === undefined),
});

/** Whether a device is in the list with that passkey: its id or its key. */
export const isKept =
  (credential: string, key: string) =>
  (device: HeldDevice): boolean =>
    device.pending === undefined && (device.credential === credential || device.key === key);

/** A device as a browser hears of it: nothing that opens the room. */
export function shownDevice(home: Home, device: HeldDevice, install: string): Device {
  const { credential, alg, key, shared, name, email, added, used, addedIn, installs } = device;
  return {
    hub: home.hub,
    room: home.room,
    relayKey: home.key,
    ...{ credential, alg, key, shared, name, email, added, used, addedIn },
    mine: installs.includes(install),
    lost: home.lost === true,
  };
}

/** The devices of these hubs, as the browser profile `install` hears of them. */
export const shownDevices = (homes: readonly Home[], hubs: readonly Hub[], install: string): Device[] =>
  homes
    .filter((home) => hubs.some((hub) => isHomeOf(home, hub)))
    .map(withoutPending)
    .flatMap((home) => home.devices.map((device) => shownDevice(home, device, install)));

// ---- reading -------------------------------------------------------------------------------------------------------

/** The homes kept, none when there is no file; a damaged file is set aside and said, and none of it is guessed.
 * Undefined while the file cannot be read (no access, a later Tabrika's): what is kept is not known then, which is not
 * the same as nothing. */
export function loadHomes(home: string, say: Say): Home[] | undefined {
  try {
    const kept = readKept(home);
    if ('homes' in kept) return kept.homes;
    setAside(devicesPath(home), kept.damaged, 'device', 'Remove your devices there, then add them again.', say);
    return [];
  } catch (error) {
    say(`the devices in ${devicesPath(home)} could not be read: ${messageOf(error)}`);
    return undefined;
  }
}

/** What the file holds: its homes (none when there is no file), or what is wrong with it. A file that cannot be read
 * throws. */
function readKept(home: string): { homes: Home[] } | { damaged: string } {
  let text: string;
  try {
    text = patiently(() => readFileSync(devicesPath(home), 'utf8'));
  } catch (error) {
    if (codeOf(error) === 'ENOENT') return { homes: [] };
    throw error;
  }
  return homesIn(text);
}

function homesIn(text: string): { homes: Home[] } | { damaged: string } {
  let kept: unknown;
  try {
    kept = JSON.parse(text);
  } catch {
    return { damaged: 'it is not JSON' };
  }
  const { v, homes } = partsOf(kept);
  // A later Tabrika's file is whole, and not this one's to read, set aside or write over.
  if (typeof v === 'number' && v > 1) throw new Error('a later Tabrika wrote it: run tabrika update');
  if (v !== 1 || !Array.isArray(homes)) return { damaged: 'it is not a list of devices' };
  const read = homes.map(homeIn);
  if (read.includes(undefined)) return { damaged: 'an entry of it is not what Tabrika writes' };
  const whole = read.filter((each) => each !== undefined);
  const twice = !allOnce(whole.map(({ hub }) => hub)) || !allOnce(whole.map(({ room }) => room));
  return twice ? { damaged: 'it holds one hub twice' } : { homes: whole };
}

const allOnce = (list: readonly string[]): boolean => new Set(list).size === list.length;

const partsOf = (part: unknown): Record<string, unknown> =>
  typeof part === 'object' && part !== null ? (part as Record<string, unknown>) : {};

/** Whether a text is base64url of exactly that many bytes. */
const isBytes = (text: unknown, size: number): text is string => fromBase64url(text)?.length === size;

/** An id as hubs.ts and link.ts take a hub's and a browser profile's. */
const isId = (text: unknown): text is string => typeof text === 'string' && /^[A-Za-z0-9_-]{22}$/.test(text);

/** An entry of the file as a home, built of the parts named here alone; undefined when one is missing or of another
 * shape. */
function homeIn(entry: unknown): Home | undefined {
  const { hub, host, room, seat, key, secret, owner, lost, names, vapid, devices } = partsOf(entry);
  if (!isId(hub) || !isBytes(room, 16)) return undefined;
  if (typeof host !== 'string' || meetingPointHost(host) !== host) return undefined;
  if (!isBytes(seat, 32) || !isBytes(key, 32) || !isBytes(secret, 32)) return undefined;
  if (owner !== undefined && !isBytes(owner, 32)) return undefined;
  if (lost !== undefined && lost !== true) return undefined;
  const called = names === undefined ? undefined : namesIn(names);
  if (names !== undefined && called === undefined) return undefined;
  if (!Array.isArray(devices)) return undefined;
  // what only the notifications need never sets the file aside: without it they are off, and the device's page turns them
  // on again
  const signs = vapidIn(vapid);
  const read = devices.map((each) => deviceIn(each, signs !== undefined)).filter((each) => each !== undefined);
  if (read.length !== devices.length || !allOnce(read.map(({ credential }) => credential))) return undefined;
  // a device is kept in the same write as its room's owner
  if (owner === undefined && read.some(({ pending }) => pending === undefined)) return undefined;
  return {
    hub,
    host,
    room,
    seat,
    key,
    secret,
    ...(owner === undefined ? {} : { owner }),
    ...(lost === undefined ? {} : { lost }),
    ...(called === undefined ? {} : { names: called }),
    ...(signs === undefined ? {} : { vapid: signs }),
    devices: read,
  };
}

/** The names of browser profiles, by install. */
function namesIn(names: unknown): Record<string, string> | undefined {
  const all = Object.entries(partsOf(names));
  const good = all.every(([install, name]) => isId(install) && typeof name === 'string' && browserText(name) === name);
  return good && !Array.isArray(names) ? (Object.fromEntries(all) as Record<string, string>) : undefined;
}

/** `signs`: its home has the key its notifications were turned on with: an address is worth nothing without it. */
function deviceIn(entry: unknown, signs: boolean): HeldDevice | undefined {
  const { credential, alg, key, shared, name, email, added, used, addedIn, installs, pending, count, push } =
    partsOf(entry);
  if (!isCredential(credential) || (alg !== ES256 && alg !== RS256)) return undefined;
  if (typeof key !== 'string' || key === '' || fromBase64url(key, KEY_TEXT_MAX) === undefined) return undefined;
  if (typeof shared !== 'boolean' || !goodName(name) || !goodEmail(email)) return undefined;
  if (!isTime(added) || !isTime(used)) return undefined;
  if (typeof addedIn !== 'string' || browserText(addedIn) !== addedIn) return undefined;
  if (!Array.isArray(installs) || installs.length > INSTALLS_MAX) return undefined;
  const held = installs.filter(isId);
  if (held.length !== installs.length || !allOnce(held)) return undefined;
  if (pending !== undefined && pending !== true) return undefined;
  if (count !== undefined && !(typeof count === 'number' && Number.isInteger(count) && count > 0)) return undefined;
  const device = { credential, alg, key, shared, name, email, added, used, addedIn, installs: held };
  // checked again as it is read: the file may hold what an earlier rule took
  const to = signs ? pushTaken(push) : undefined;
  return {
    ...device,
    ...(pending === undefined ? {} : { pending }),
    ...(count === undefined ? {} : { count }),
    ...(to === undefined ? {} : { push: to }),
  };
}

/** A time as `toISOString` writes it. */
function isTime(text: unknown): text is string {
  if (typeof text !== 'string') return false;
  const at = Date.parse(text);
  return !Number.isNaN(at) && new Date(at).toISOString() === text;
}

// ---- writing -------------------------------------------------------------------------------------------------------

/** What the file says of these homes: one that holds no device is not in it. */
const textOf = (homes: readonly Home[]): string =>
  `${JSON.stringify({ v: 1, homes: homes.filter(({ devices }) => devices.length > 0) }, null, 2)}\n`;

/** Writes the homes that hold a device, whole. What would not read back as it was written is never written, and neither
 * is anything over a later Tabrika's file. */
export function writeHomes(home: string, homes: readonly Home[]): void {
  const path = devicesPath(home);
  const text = textOf(homes);
  const back = homesIn(text);
  if (!('homes' in back)) throw new Error('the devices were not written: they would not read back');
  readKept(home); // throws at a later Tabrika's
  writeWhole(path, text);
}

/** Removes what a relay stopped as it wrote left beside the file: each holds what the file does. */
export function clearDrafts(home: string): void {
  for (const name of readdirSync(home)) {
    if (/^devices\.json\.\d+\.[0-9a-f]{8}$/.test(name)) rmSync(join(home, name), { force: true });
  }
}

/** The homes a running relay works with: the file's, and those of a first invite, which hold no device yet and are here
 * alone. */
export class HomeList {
  private readonly folder: string;
  private readonly say: Say;
  private homes: readonly Home[] | undefined;
  /** The last reason the file could not be read, which is said once. */
  private unread = '';
  /** What is held here did not reach the file. */
  private unsaved = false;
  private closed = false;

  constructor(folder: string, say: Say) {
    this.folder = folder;
    this.say = say;
  }

  /** Whether the file was read. */
  get known(): boolean {
    return this.homes !== undefined;
  }

  get all(): readonly Home[] {
    return this.homes ?? [];
  }

  byRoom(room: string): Home | undefined {
    return this.all.find((home) => home.room === room);
  }

  byHub(hub: Pick<Hub, 'id' | 'host'>): Home | undefined {
    return this.all.find((home) => isHomeOf(home, hub));
  }

  /** Reads the file, once it can be: whether it was read now. What a relay stopped as it wrote left there goes. */
  read(): boolean {
    if (this.homes !== undefined || this.closed) return false;
    this.homes = loadHomes(this.folder, (line) => {
      if (line !== this.unread) this.say(line);
      this.unread = line;
    });
    if (this.homes === undefined) return false;
    this.unread = '';
    try {
      clearDrafts(this.folder);
    } catch (error) {
      this.say(`what a stopped relay left beside the devices was not removed: ${messageOf(error)}`);
    }
    return true;
  }

  /** A home that holds no device yet. */
  add(home: Home): void {
    this.homes = [...this.all, home];
  }

  /** Changes one home, in the file first: a change that does not reach it throws, and is not made. */
  change(home: Home, change: Partial<Home>): void {
    if (this.closed) throw new Error('the relay closes');
    const next = this.all.map((each) => (each === home ? { ...home, ...change } : each));
    writeHomes(this.folder, next);
    this.homes = next;
    this.unsaved = false;
  }

  /** Holds what is not to be undone, whether or not the file takes it now: `retry` writes it again. Nothing while the
   * file was not read: what it holds is not known. */
  hold(next: readonly Home[]): void {
    if (this.homes === undefined) return;
    const same = textOf(next) === textOf(this.all);
    this.homes = next;
    if (!same && !this.unsaved) this.write((error) => this.say(`the devices were not saved yet: ${messageOf(error)}`));
  }

  retry(): void {
    if (this.unsaved) this.write(() => {});
  }

  /** The relay closes: another may read and write the file from now on. */
  close(): void {
    this.closed = true;
  }

  private write(failed: (error: unknown) => void): void {
    if (this.closed) return;
    this.unsaved = true;
    try {
      writeHomes(this.folder, this.all);
      this.unsaved = false;
    } catch (error) {
      failed(error);
    }
  }
}
