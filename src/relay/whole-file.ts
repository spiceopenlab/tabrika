// A small private file the relay keeps a list in (hubs.ts, devices.ts): written whole, so a reader never finds half of
// it, and set aside, never repaired by a guess, once it is damaged.
import { randomBytes } from 'node:crypto';
import { closeSync, fsyncSync, openSync, renameSync, rmSync, writeFileSync } from 'node:fs';

/** Says one line about a list to whoever reads it: the relay's log, the command's stderr. */
export type Say = (line: string) => void;

/** Writes the text to a new file only this user reads, on disk, then renames it over the old one. */
export function writeWhole(path: string, text: string): void {
  const draft = `${path}.${process.pid}.${randomBytes(4).toString('hex')}`;
  try {
    const file = openSync(draft, 'wx', 0o600);
    try {
      writeFileSync(file, text);
      fsyncSync(file);
    } finally {
      closeSync(file);
    }
    patiently(() => renameSync(draft, path));
  } finally {
    rmSync(draft, { force: true });
  }
}

/** Renames a damaged file aside, the time in its name, and says so: never deleted, and nothing in it is guessed. `what`
 * was in it, and `then` is what the person does about it. */
export function setAside(path: string, why: string, what: string, then: string, say: Say): void {
  const aside = `${path}.damaged-${new Date().toISOString().replace(/[:.]/g, '-')}`;
  patiently(() => renameSync(path, aside));
  say(`${path} is damaged (${why}), so no ${what} is read from it: it is kept as ${aside}. ${then}`);
}

/** Runs a step on a file again for a moment while another program holds it open, which only Windows refuses. */
export function patiently<T>(step: () => T): T {
  for (let tries = 1; ; tries += 1) {
    try {
      return step();
    } catch (error) {
      if (process.platform !== 'win32' || tries >= 20 || !held(codeOf(error))) throw error;
      pause(25);
    }
  }
}

/** Whether a file's error says another program holds it open. */
export const held = (code: string): boolean => ['EPERM', 'EACCES', 'EBUSY'].includes(code);

/** Waits without giving the thread back: a change is one step for the program that makes it. */
export function pause(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

export const codeOf = (error: unknown): string => (error as NodeJS.ErrnoException | undefined)?.code ?? '';
export const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));
