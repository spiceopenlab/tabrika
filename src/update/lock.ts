// One update at a time: an agent's background check and `tabrika update` never install or set up side by side. The lock
// is a file that says which program holds it and the child it runs now (its pnpm, or the new code's setup): it holds
// while either runs, so a killed update is taken up again at once and its child, which outlives it, is still waited for. As a number is given to another
// program once the one it was is gone, the program writes the lock again every half minute while it runs, and a lock
// not written for longer than any update goes. Its clock is the computer's awake time, which a sleeping computer does
// not count, so a long install or a night with the lid closed never makes it look dead.
import { randomBytes } from 'node:crypto';
import { closeSync, ftruncateSync, openSync, readdirSync, readFileSync, rmSync, statSync, writeSync } from 'node:fs';
import { join } from 'node:path';
import { patiently } from '../relay/whole-file.ts';

export const LOCK = 'update.lock';
/** The file of the one update that takes over a lock whose update died. */
export const TAKING = 'update.lock.taking';

/** How often the program that holds the lock writes it again. */
export const BEAT_MS = 30_000;
/** A lock no longer written, whose program or pnpm still has its number, is waited for this long: no update is. */
export const LOCK_LONGEST_MS = 3 * 60 * 60_000;
/** A lock that says nothing (0.22.0 made it empty, and a lock is empty the moment it is made): by its age alone. */
export const LOCK_STALE_MS = 15 * 60_000;
/** A takeover is a moment's work, even when a scan holds a file for a while: a file of one older than this is from an
 * update that died in it. */
const TAKING_STALE_MS = 10 * 60_000;

/** What a lock says. `beat`: when it was last written, in awake time (ms). */
interface Holder {
  id: string;
  pid: number;
  child?: number | undefined;
  beat: number;
}

/** The computer's awake time, in ms: a clock every program on it reads alike, which starts again when it starts. */
const awake = (): number => Number(process.hrtime.bigint() / 1_000_000n);

const isPid = (value: unknown): value is number => Number.isInteger(value) && (value as number) > 0;

function holderOf(path: string): Holder | undefined {
  try {
    const { id, pid, child, beat } = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>;
    if (typeof id !== 'string' || !isPid(pid) || typeof beat !== 'number' || !Number.isFinite(beat)) return undefined;
    return isPid(child) ? { id, pid, child, beat } : { id, pid, beat };
  } catch {
    return undefined;
  }
}

/** Whether a program of this number runs: one of another user's runs too. */
function alive(pid: number): boolean {
  try {
    process.kill(pid, 0); // signal 0 only asks whether it is there
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ESRCH';
  }
}

/** Removes a file of the lock's, waiting a moment for a program that holds it (an antivirus, on Windows); one it cannot
 * remove stays for a later update, which looks at it the same way, and never stops this one. */
function remove(path: string): void {
  try {
    patiently(() => rmSync(path, { force: true }));
  } catch {
    // held for longer
  }
}

const ageOf = (path: string): number => Date.now() - (statSync(path, { throwIfNoEntry: false })?.mtimeMs ?? Date.now());

/** Whether the update that made this lock is gone: neither its program nor its child (its pnpm, or the new code's
 * setup) runs, or it has not written the lock for longer than any update takes. A beat later than now is from before
 * the computer started again. */
function stale(path: string): boolean {
  if (statSync(path, { throwIfNoEntry: false }) === undefined) return false;
  const holder = holderOf(path);
  if (holder === undefined) return ageOf(path) > LOCK_STALE_MS;
  const quiet = awake() - holder.beat;
  if (quiet < 0 || quiet > LOCK_LONGEST_MS) return true;
  const running = [holder.pid, holder.child].some((pid) => pid !== undefined && alive(pid));
  return !running;
}

/** Whether an update runs now. */
export function updateRuns(home: string): boolean {
  const lock = join(home, LOCK);
  return statSync(lock, { throwIfNoEntry: false }) !== undefined && !stale(lock);
}

/** Writes what the lock says through its own file: one taken over is a new file, which this never writes. */
function write(held: number, holder: Holder): void {
  const text = `${JSON.stringify(holder)}\n`;
  writeSync(held, text, 0);
  ftruncateSync(held, Buffer.byteLength(text));
}

function make(lock: string, holder: Holder): number {
  const held = openSync(lock, 'wx', 0o600);
  try {
    write(held, holder);
    return held;
  } catch (error) {
    closeSync(held);
    rmSync(lock, { force: true });
    throw error;
  }
}

/** The lock, or undefined while another update holds it. One whose update is gone is taken over by one update at a
 * time, the one that made the file `TAKING`; it looks at the lock again with it, as the lock may be a new one by now. */
function take(lock: string, holder: Holder): number | undefined {
  try {
    return make(lock, holder);
  } catch {
    if (!stale(lock)) return undefined;
  }
  const taking = join(lock, '..', TAKING);
  let turn: number;
  try {
    turn = openSync(taking, 'wx', 0o600);
  } catch {
    // another update takes it over now, or died while it did: then the next check finds it free
    if (ageOf(taking) > TAKING_STALE_MS) remove(taking);
    return undefined;
  }
  // the file says whose turn it is: one that took this long may have been taken for dead, and its turn given to another
  const mine = (): boolean => {
    try {
      return readFileSync(taking, 'utf8') === holder.id;
    } catch {
      return false;
    }
  };
  try {
    writeSync(turn, holder.id);
    if (!stale(lock) || !mine()) return undefined;
    remove(lock);
    return mine() ? make(lock, holder) : undefined;
  } catch {
    return undefined; // a new update made one in between
  } finally {
    closeSync(turn);
    if (mine()) remove(taking);
  }
}

/** The files 0.22.0 moved a lock to while it took one over (`update.lock.<number>`), left when it died then. */
export const leftoverLocks = (home: string): string[] =>
  (statSync(home, { throwIfNoEntry: false })?.isDirectory() ? readdirSync(home) : []).filter((name) =>
    /^update\.lock\.\d+$/.test(name),
  );

/** What the update holding the lock tells it while it runs. */
export interface Held {
  /** Aborted when another update took the lock over, as this one looked gone: it stops, and leaves the rest to that. */
  signal: AbortSignal;
  /** The pnpm it runs now, or undefined once it ended: the next update waits for that one too, if this is killed. */
  child(pid: number | undefined): void;
}

/** Runs `run` with the lock, or `busy` while another update holds it; its exit status. `beat`: how often it writes the
 * lock again (a test's is short). */
export async function locked(
  home: string,
  busy: () => number,
  run: (held: Held) => Promise<number>,
  beat = BEAT_MS,
): Promise<number> {
  const lock = join(home, LOCK);
  const holder: Holder = { id: randomBytes(8).toString('hex'), pid: process.pid, beat: awake() };
  const held = take(lock, holder);
  if (held === undefined) return busy();
  for (const name of leftoverLocks(home)) if (ageOf(join(home, name)) > TAKING_STALE_MS) remove(join(home, name));
  const lost = new AbortController();
  const ours = (): boolean => holderOf(lock)?.id === holder.id;
  const again = (): void => {
    try {
      holder.beat = awake();
      write(held, holder);
    } catch {
      // a disk that is full for a moment: the next beat writes it
    }
  };
  const timer = setInterval(() => (ours() ? again() : lost.abort()), beat);
  timer.unref();
  try {
    return await run({
      signal: lost.signal,
      child: (pid) => {
        holder.child = pid;
        again();
      },
    });
  } finally {
    clearInterval(timer);
    closeSync(held);
    // the lock of another update, which took this one's over, stays that update's
    if (ours()) remove(lock);
  }
}
