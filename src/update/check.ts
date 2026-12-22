// The look for a newer release that Tabrika takes by itself, in the background, when an agent uses it: the command
// starts it (src/cli/main.ts), and on Windows the relay too (src/relay/main.ts). An app Windows keeps apart, from an
// MSIX package, can start none, as what an update puts in place there the browser never sees; the relay that starts at
// the sign-in is outside every app, and one started inside such an app says that it looks for none. One stamp serves
// both, so together they look no more often than one alone; the update itself (main.ts) holds its lock, checks the
// signature and reads the person's switch.
import { spawn } from 'node:child_process';
import { closeSync, mkdirSync, openSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { privateApp } from '../../installer/src/checks.ts';
import { spawnOptions } from '../platform/command.ts';
import type { System } from '../platform/system.ts';
import { checkEvery } from './unfinished.ts';
import { due } from './update.ts';

/** The file whose time is when the last look started. */
export const CHECKED = 'update-checked';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));

/** Starts `tabrika update` on its own, its lines in the update's log. */
function startUpdate(home: string, system: System): void {
  const windows = system === 'win32';
  const logs = windows ? join(home, 'logs') : join(homedir(), 'Library/Logs');
  if (windows) mkdirSync(logs, { recursive: true });
  const log = openSync(join(logs, windows ? 'update.log' : 'tabrika-update.log'), 'a');
  try {
    const child = spawn(
      process.execPath,
      [join(import.meta.dirname, 'main.ts')],
      // on Windows from the code folder: the current one may be a cloned repo's
      spawnOptions({ detached: true, stdio: ['ignore', log, log], cwd: windows ? ROOT : undefined }),
    );
    // one that cannot start stops neither a command nor the relay: the next look tries again
    child.on('error', () => {});
    child.unref();
  } finally {
    closeSync(log);
  }
}

/** What the relay's log and `tabrika status` say of a relay that was started inside an app Windows keeps apart (`app`). A
 * relay it starts in its own place, for newer code, is inside the app too, until the next sign-in. */
export const apartLine = (app: string): string =>
  `the relay was started inside an app that Windows keeps apart (${app}), so it looks for no update. Sign out of Windows and in again, and it does; to update now, run \`tabrika.cmd update\` in Windows PowerShell, opened from the Start menu.`;

/** Starts an update in the background when a look is due (at most every 6 hours, sooner when an update did not finish);
 * whether it did. In an app Windows keeps apart it starts none and leaves the stamp as it is, so that the next look from
 * outside is not put off. */
export function checkInBackground(
  home: string,
  system: System,
  {
    app = () => (system === 'win32' ? privateApp(process.env, homedir()) : undefined),
    start = startUpdate,
    now = Date.now(),
  }: { app?: () => string | undefined; start?: (home: string, system: System) => void; now?: number } = {},
): boolean {
  const stamp = join(home, CHECKED);
  if (!due(statSync(stamp, { throwIfNoEntry: false })?.mtimeMs, now, checkEvery(home))) return false;
  if (app() !== undefined) return false;
  writeFileSync(stamp, `${new Date(now).toISOString()}\n`);
  start(home, system);
  return true;
}
