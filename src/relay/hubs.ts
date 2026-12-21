// The hubs the person saved (0.20.0): each a meeting point they deployed (broker/), a server a link from another computer
// goes through. They are kept in `<tabrika home>/hubs.json`, read at each use, and written by the relay (a page of the
// extension asks it) and by `tabrika meeting-point`, two programs that may write at once: each change is made whole
// under a lock file, on the list as it is by then, so both are kept, in the order they took the lock. The one address
// kept before 0.20.0 (`meeting-point`) moves in the first time the list is read.
import { randomBytes } from 'node:crypto';
import {
  closeSync,
  existsSync,
  fsyncSync,
  linkSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import type { Hub } from '../../extension/src/protocol.ts';
import { meetingPointHost, meetingPointPath } from './config.ts';
import { linkBrowserSeat, type MeetingPoint, MeetingPointError, randomId, randomSecret, seatHash } from './remote.ts';

/** The most hubs a person may add. */
export const HUBS_MAX = 20;
/** The longest name of a hub. */
export const HUB_NAME_MAX = 40;

/** Where the hubs are kept. */
export const hubsPath = (home: string): string => join(home, 'hubs.json');

/** Says one line about the list to whoever reads it: the relay's log, the command's stderr. */
export type Say = (line: string) => void;

/** A change of the list that was not made; its message is one plain sentence for the person. */
export class HubError extends Error {}

export const NAME_WHY = `Give the hub a name of 1 to ${HUB_NAME_MAX} characters.`;
export const HOST_WHY = 'Write the address like tabrika.yourname.com, with no https:// and no path.';
export const FULL_WHY = `You have ${HUBS_MAX} hubs already, the most Tabrika keeps: remove one first.`;
export const GONE_WHY = 'That hub is not saved any more.';
export const BUSY_WHY = 'Another change of your hubs is being made: try again in a moment.';

/** What no name shows: control characters, direction marks and other characters with no shape of their own. */
const UNSEEN = /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/gu;

/** A hub's name as it is kept: one line, with nothing unseen that would reorder or hide the words around it; undefined
 * when nothing is left of it, or more than `HUB_NAME_MAX` characters are: a long name is refused, never cut. */
export function hubName(text: string): string | undefined {
  const name = text.replace(/\s+/gu, ' ').replace(UNSEEN, '').replace(/ {2,}/g, ' ').trim();
  return name !== '' && [...name].length <= HUB_NAME_MAX ? name : undefined;
}

/** The name of a hub the person gave none: its host, as much of it as a name holds. */
const hostName = (host: string): string => host.slice(0, HUB_NAME_MAX);

// ---- reading -------------------------------------------------------------------------------------------------------

/** The hubs saved now, oldest first. It moves in the address kept before 0.20.0, and sets aside a file that is damaged,
 * saying so: none of its hubs is guessed. Undefined while the list cannot be read or put right (no access, a full disk):
 * nothing is known of it then, which is not the same as no hub. */
export function loadHubs(home: string, say: Say, waitMs = LOCK_WAIT_MS): Hub[] | undefined {
  try {
    // The old address first, then the list: when it is gone here, whoever moved it had written the list before.
    if (!existsSync(meetingPointPath(home))) {
      const kept = readKept(home);
      if ('hubs' in kept) return kept.hubs;
    }
    return locked(home, waitMs, (still) => settled(home, still, say));
  } catch (error) {
    say(`the hubs in ${hubsPath(home)} could not be read: ${messageOf(error)}`);
    return undefined;
  }
}

/** The lists set aside because they were damaged, which the person may delete. */
export function damagedLists(home: string): string[] {
  try {
    return readdirSync(home)
      .filter((name) => /^(?:hubs\.json|meeting-point)\.damaged-/.test(name))
      .sort()
      .map((name) => join(home, name));
  } catch {
    return [];
  }
}

/** What the file holds: its hubs (none when there is no file), or what is wrong with it. A file that cannot be read
 * throws. */
function readKept(home: string): { hubs: Hub[] } | { damaged: string } {
  let text: string;
  try {
    text = patiently(() => readFileSync(hubsPath(home), 'utf8'));
  } catch (error) {
    if (codeOf(error) === 'ENOENT') return { hubs: [] };
    throw error;
  }
  let kept: unknown;
  try {
    kept = JSON.parse(text);
  } catch {
    return { damaged: 'it is not JSON' };
  }
  const { v, hubs } = (typeof kept === 'object' && kept !== null ? kept : {}) as { v?: unknown; hubs?: unknown };
  // A later Tabrika's list is whole, and not this one's to read, set aside or write over.
  if (typeof v === 'number' && v > 1) throw new Error('a later Tabrika wrote it: run tabrika update');
  if (v !== 1 || !Array.isArray(hubs)) return { damaged: 'it is not a list of hubs' };
  const read = hubs.map(hubIn);
  if (read.includes(undefined)) return { damaged: 'an entry of it is not a hub' };
  const whole = read.filter((hub) => hub !== undefined);
  const twice = new Set(whole.map(({ id }) => id)).size < whole.length || hostsOf(whole).size < whole.length;
  return twice ? { damaged: 'it holds one hub twice' } : { hubs: whole };
}

/** An entry of the file as a hub, each part exactly as Tabrika writes it; undefined when it is not one. */
function hubIn(entry: unknown): Hub | undefined {
  if (typeof entry !== 'object' || entry === null) return undefined;
  const { id, name, host, everyProfile } = entry as { [Part in keyof Hub]?: unknown };
  if (typeof id !== 'string' || !/^[A-Za-z0-9_-]{22}$/.test(id)) return undefined;
  if (typeof name !== 'string' || hubName(name) !== name) return undefined;
  if (typeof host !== 'string' || meetingPointHost(host) !== host) return undefined;
  if (typeof everyProfile !== 'boolean') return undefined;
  return { id, name, host, everyProfile };
}

export const hostsOf = (hubs: readonly Hub[]): Set<string> => new Set(hubs.map(({ host }) => host));

/** The list once it is put right, under the lock: a damaged file set aside, and the address kept before 0.20.0 moved
 * in. That file goes only once the list holding it is on disk: a stop in between leaves both, and the next read finds
 * the host in the list already, so one hub. */
function settled(home: string, still: () => void, say: Say): Hub[] {
  const kept = readKept(home);
  if ('damaged' in kept) {
    still();
    setAside(hubsPath(home), kept.damaged, say);
  }
  const hubs = 'damaged' in kept ? [] : kept.hubs;
  const old = meetingPointPath(home);
  let text: string;
  try {
    text = patiently(() => readFileSync(old, 'utf8'));
  } catch (error) {
    if (codeOf(error) === 'ENOENT') return hubs;
    throw error;
  }
  const host = meetingPointHost(text);
  if (host === undefined) {
    still();
    setAside(old, 'it is not an address', say);
    return hubs;
  }
  const moved = hostsOf(hubs).has(host) ? hubs : [...hubs, newHub(hubs, host)];
  if (moved !== hubs) {
    still();
    write(home, moved);
  }
  rmSync(old, { force: true });
  return moved;
}

/** Renames a damaged file aside, the time in its name, and says so: never deleted, and nothing in it is guessed. */
function setAside(path: string, why: string, say: Say): void {
  const aside = `${path}.damaged-${new Date().toISOString().replace(/[:.]/g, '-')}`;
  patiently(() => renameSync(path, aside));
  say(`${path} is damaged (${why}), so no hub is read from it: it is kept as ${aside}. Save your hubs again.`);
}

// ---- changing ------------------------------------------------------------------------------------------------------

/** A hub not saved yet: on in each browser profile when it is the first, else off until the person switches it on. */
const newHub = (hubs: readonly Hub[], host: string, name = hostName(host)): Hub => ({
  id: randomId(),
  name,
  host,
  everyProfile: hubs.length === 0,
});

/** Saves a hub at a host (cleaned, `meetingPointHost`), or gives the one saved there its new name: a host is one hub. */
export function addHub(
  home: string,
  host: string,
  name: string | undefined,
  say: Say,
  waitMs = LOCK_WAIT_MS,
): { hub: Hub; added: boolean } {
  return change<{ hub: Hub; added: boolean }>(home, say, waitMs, (hubs) => {
    const known = hubs.find((each) => each.host === host);
    if (known !== undefined) {
      const hub = { ...known, name: name ?? known.name };
      return { hubs: hubs.map((each) => (each === known ? hub : each)), answer: { hub, added: false } };
    }
    if (hubs.length >= HUBS_MAX) throw new HubError(FULL_WHY);
    const hub = newHub(hubs, host, name);
    return { hubs: [...hubs, hub], answer: { hub, added: true } };
  });
}

/** Gives the hub with this id a new name (cleaned, `hubName`). */
export function renameHub(home: string, id: string, name: string, say: Say, waitMs = LOCK_WAIT_MS): Hub {
  return change(home, say, waitMs, (hubs) => {
    const hub = { ...hubOf(hubs, id), name };
    return { hubs: hubs.map((each) => (each.id === id ? hub : each)), answer: hub };
  });
}

/** Removes the hub with this id from the list; the server itself stays. */
export function removeHub(home: string, id: string, say: Say, waitMs = LOCK_WAIT_MS): Hub {
  return change(home, say, waitMs, (hubs) => ({
    hubs: hubs.filter((each) => each.id !== id),
    answer: hubOf(hubs, id),
  }));
}

function hubOf(hubs: readonly Hub[], id: string): Hub {
  const hub = hubs.find((each) => each.id === id);
  if (hub === undefined) throw new HubError(GONE_WHY);
  return hub;
}

/** Makes one change of the list as it is once the lock is held, and writes it whole. */
function change<T>(home: string, say: Say, waitMs: number, make: (hubs: Hub[]) => { hubs: Hub[]; answer: T }): T {
  return locked(home, waitMs, (still) => {
    const { hubs, answer } = make(settled(home, still, say));
    still();
    write(home, hubs);
    return answer;
  });
}

/** Writes the list to a new private file, on disk, then renames it over the old one: a reader never finds half of it. */
function write(home: string, hubs: readonly Hub[]): void {
  const path = hubsPath(home);
  const draft = `${path}.${process.pid}.${randomBytes(4).toString('hex')}`;
  try {
    const file = openSync(draft, 'wx', 0o600);
    try {
      writeFileSync(file, `${JSON.stringify({ v: 1, hubs }, null, 2)}\n`);
      fsyncSync(file);
    } finally {
      closeSync(file);
    }
    patiently(() => renameSync(draft, path));
  } finally {
    rmSync(draft, { force: true });
  }
}

// ---- two writers at once -------------------------------------------------------------------------------------------

/** How old a lock is once its holder must have stopped without freeing it: a change takes milliseconds. */
const LOCK_STALE_MS = 5_000;
/** How long a change waits for the lock before it is given up: long enough to outlast one left behind. */
const LOCK_WAIT_MS = 8_000;
/** The same in the relay, which serves every agent on the thread that waits: a change given up is asked again, and a
 * list not read now is read at its next use. */
export const RELAY_WAIT_MS = 300;
const LOCK_POLL_MS = 5;

/** The lock went to another program while its holder was stopped for a while (a laptop asleep): nothing was written. */
class LockLost extends Error {}

/** Runs `work` while no other program changes the list, by a lock file only one can make. `work` calls `still` just
 * before it writes: a holder that lost the lock meanwhile writes nothing and starts again on the list as it is by
 * then. */
function locked<T>(home: string, waitMs: number, work: (still: () => void) => T): T {
  const lock = `${hubsPath(home)}.lock`;
  const mine = `${process.pid} ${randomBytes(8).toString('hex')}\n`;
  const holds = (): boolean => textOf(lock) === mine;
  const until = performance.now() + waitMs;
  for (;;) {
    if (!taken(lock, mine)) {
      freeStale(lock);
      if (performance.now() > until) throw new HubError(BUSY_WHY);
      pause(LOCK_POLL_MS);
      continue;
    }
    try {
      return work(() => {
        if (!holds()) throw new LockLost();
      });
    } catch (error) {
      if (!(error instanceof LockLost)) throw error;
    } finally {
      if (holds()) rmSync(lock, { force: true });
    }
  }
}

/** Makes the lock file, or says that another program holds it. */
function taken(lock: string, mine: string): boolean {
  let file: number;
  try {
    file = openSync(lock, 'wx', 0o600);
  } catch (error) {
    // On Windows a lock being removed right now answers EPERM, not EEXIST.
    if (codeOf(error) === 'EEXIST' || (process.platform === 'win32' && held(codeOf(error)))) return false;
    throw error;
  }
  try {
    writeFileSync(file, mine);
    return true;
  } catch (error) {
    // a full disk: a lock that names no holder would keep every change waiting
    rmSync(lock, { force: true });
    throw error;
  } finally {
    closeSync(file);
  }
}

/** Frees a lock whose holder stopped. It is renamed first, which one program alone can do; when what was renamed is a
 * newer lock (another program freed the old one a moment before), it is put back. */
function freeStale(lock: string): void {
  const old = textOf(lock);
  const aside = `${lock}.${process.pid}.${randomBytes(4).toString('hex')}`;
  try {
    if (Math.abs(Date.now() - statSync(lock).mtimeMs) < LOCK_STALE_MS) return;
    renameSync(lock, aside);
    if (textOf(aside) !== old) linkSync(aside, lock);
  } catch {
    // freed or taken meanwhile: the next try sees how it stands
  } finally {
    rmSync(aside, { force: true });
  }
}

/** Runs a step on a file again for a moment while another program holds it open, which only Windows refuses. */
function patiently<T>(step: () => T): T {
  for (let tries = 1; ; tries += 1) {
    try {
      return step();
    } catch (error) {
      if (process.platform !== 'win32' || tries >= 20 || !held(codeOf(error))) throw error;
      pause(25);
    }
  }
}

const held = (code: string): boolean => ['EPERM', 'EACCES', 'EBUSY'].includes(code);

/** Waits without giving the thread back: a change is one step for the program that makes it. */
function pause(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function textOf(path: string): string | undefined {
  try {
    return readFileSync(path, 'utf8');
  } catch {
    return undefined;
  }
}

const codeOf = (error: unknown): string => (error as NodeJS.ErrnoException | undefined)?.code ?? '';
const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

// ---- the check before a hub is saved -------------------------------------------------------------------------------

/** Why a host does not answer as a hub: what was heard, and whether anything answered at all. */
export interface HubProblem {
  answered: boolean;
  message: string;
}

/** Why the host does not answer as a hub, or undefined when it does: it makes a room and ends it, the first steps of
 * every remote pairing. The room holds two hashes of random secrets and is gone at once; nothing sent names another
 * hub, or says that one is saved. */
export async function hubProblem(meetingPoint: MeetingPoint): Promise<HubProblem | undefined> {
  const id = randomId();
  const agentSeat = randomSecret();
  try {
    await meetingPoint.create(id, seatHash(agentSeat), seatHash(linkBrowserSeat(randomSecret())));
  } catch (error) {
    return { answered: error instanceof MeetingPointError && error.status !== 0, message: messageOf(error) };
  }
  try {
    await meetingPoint.end(id, agentSeat);
  } catch (error) {
    return { answered: true, message: `it made a room but did not end it: ${messageOf(error)}` };
  }
  return undefined;
}
