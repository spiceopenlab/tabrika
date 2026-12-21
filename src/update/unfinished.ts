// The mark of an update that has begun: written in Tabrika's folder before the code moves, and taken away only once the
// new code's packages are in and its setup succeeded. While it is there, the packages and the setup of the code in the
// folder may be half done, whatever stopped them (no network, a full disk, a computer turned off): the next update does
// them again before it looks for a newer release (run.ts), the command looks sooner than usual, and says so.
import { readFileSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { patiently, writeWhole } from '../relay/whole-file.ts';
import { LOCK_STALE_MS, updateRuns } from './lock.ts';
import { COPY } from './pnpm.ts';
import { CHECK_EVERY_MS } from './update.ts';

/** The mark's name in Tabrika's folder. */
export const UNFINISHED = 'update-unfinished';

/** The release the update was moving to, the copy of pnpm that ran it (pnpm.ts), and how many times its packages and
 * setup failed since. All are absent when the mark cannot be read: it still says that an update did not finish, and
 * what it names decides nothing. */
export interface Unfinished {
  tag?: string | undefined;
  commit?: string | undefined;
  pnpm?: string | undefined;
  tries?: number | undefined;
}

/** After this many tries that failed, an unfinished update is tried again at the usual checks only. */
export const TRIES_SOONER = 3;

/** Writes the mark whole, for this user alone. */
export function markUnfinished(home: string, { tag, commit, pnpm, tries = 0 }: Unfinished): void {
  writeWhole(join(home, UNFINISHED), `${JSON.stringify({ tag, commit, pnpm, tries })}\n`);
}

/** The mark, or undefined when no update is unfinished. */
export function readUnfinished(home: string): Unfinished | undefined {
  const path = join(home, UNFINISHED);
  if (statSync(path, { throwIfNoEntry: false }) === undefined) return undefined;
  try {
    const { tag, commit, pnpm, tries } = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>;
    const release = typeof tag === 'string' && /^v\d+\.\d+\.\d+$/.test(tag) && typeof commit === 'string';
    return {
      ...(release ? { tag, commit } : {}),
      // a name pnpm.ts makes, never a path: what it names is looked for in Tabrika's folder alone
      ...(typeof pnpm === 'string' && COPY.test(pnpm) ? { pnpm } : {}),
      ...(Number.isInteger(tries) && (tries as number) >= 0 ? { tries: tries as number } : {}),
    };
  } catch {
    return {}; // half a file, or no file at all by that name
  }
}

export function clearUnfinished(home: string): void {
  patiently(() => rmSync(join(home, UNFINISHED), { recursive: true, force: true }));
}

/** How long the command waits before it starts another check: an update left unfinished is taken up again sooner, for
 * its first few tries, after the time that lets a lock with nothing in it go (the lock of an update that died, as
 * 0.22.0 made it). */
export function checkEvery(home: string): number {
  const left = readUnfinished(home);
  return left === undefined || (left.tries ?? 0) >= TRIES_SOONER ? CHECK_EVERY_MS : LOCK_STALE_MS + 5 * 60_000;
}

/** What the command says of an update that did not finish, with what to do; undefined when there is none. */
export function unfinishedLine(home: string): string | undefined {
  const left = readUnfinished(home);
  if (left === undefined) return undefined;
  const which = left.tag === undefined ? 'an update' : `the update to ${left.tag}`;
  return updateRuns(home)
    ? `tabrika: ${which} is being finished now: try again in a minute.`
    : `tabrika: ${which} did not finish: run \`tabrika update\` to finish it now, or Tabrika takes it up again by itself.`;
}
