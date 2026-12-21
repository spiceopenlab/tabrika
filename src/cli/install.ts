// `tabrika install [browser]`: sets Tabrika up on this Mac or PC (the relay, the host, the command and the skill), then
// walks the person through the one step a browser keeps for itself. Chrome refuses an extension added by a script, a
// flag or a policy on a computer no company manages, so the person loads it once per browser; every update after that
// loads by itself (src/update). The Windows browser steps are in ./windows.ts.
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { argsOf, type Command, spawnOptions } from '../platform/command.ts';
import { ownPnpm } from '../platform/pnpm.ts';
import type { System } from '../platform/system.ts';
import { type ToolOptions, toolCommand } from './windows.ts';

/** The browsers `tabrika install` knows, by the name agents give `TABRIKA_BROWSER`. */
export const INSTALLABLE: Readonly<Record<string, { app: string; page: string }>> = {
  chrome: { app: 'Google Chrome', page: 'chrome://extensions' },
  brave: { app: 'Brave Browser', page: 'brave://extensions' },
  edge: { app: 'Microsoft Edge', page: 'edge://extensions' },
};

export const ROOT = fileURLToPath(new URL('../../', import.meta.url));
export const EXTENSION_FOLDER = fileURLToPath(new URL('../../extension', import.meta.url));

/** The pnpm that runs setup in the code folder `root`: Tabrika's own; for a folder without one, the person's, by its
 * name on macOS and by its full path on Windows (`home`'s tools.json, else found on PATH). A line when there is none. */
export function setupPnpm(root: string, options: ToolOptions): { pnpm: Command; env: NodeJS.ProcessEnv } | string {
  const own = ownPnpm(root);
  if (own !== undefined) return { pnpm: own, env: own.env };
  const pnpm = toolCommand('pnpm', options);
  return typeof pnpm === 'string' ? pnpm : { pnpm, env: process.env };
}

/** Runs setup from this folder: builds the extension, installs the host and the skill, restarts the relay. */
export function setup(system: System = 'darwin', home?: string): boolean {
  const found = setupPnpm(ROOT, { system, env: process.env, ...(home === undefined ? {} : { home }) });
  if (typeof found === 'string') {
    console.error(found);
    return false;
  }
  const { pnpm, env } = found;
  const args = argsOf(pnpm, ['run', '--silent', 'setup']);
  return spawnSync(pnpm.file, args, spawnOptions({ cwd: ROOT, stdio: 'inherit', env })).status === 0;
}

export function isInstalled(app: string): boolean {
  return existsSync(`/Applications/${app}.app`) || existsSync(`${process.env.HOME}/Applications/${app}.app`);
}

/** Opens the browser's extensions page with the extension's folder on the clipboard, and says what to click. */
/** Opens the browser's extensions page, in the given profile's window when one is named (its folder name, e.g.
 * "Profile 1", as chrome://version shows it under "Profile Path"). */
export function openExtensionsPage({ app, page }: { app: string; page: string }, profile?: string): void {
  spawnSync('pbcopy', spawnOptions({ input: EXTENSION_FOLDER }));
  if (profile === undefined) spawnSync('open', ['-a', app, page], spawnOptions());
  else spawnSync('open', ['-na', app, '--args', `--profile-directory=${profile}`, page], spawnOptions());
  console.log(`In ${app}, on its extensions page (if it did not open, type ${page} in its address bar):
  1. Turn on "Developer mode", top right.
  2. Click "Load unpacked", press Cmd+Shift+G, paste with Cmd+V (the folder is on your clipboard:
     ${EXTENSION_FOLDER}), press Enter, then click "Select".
  3. On the Tabrika card, click "Details" and turn on "Allow access to file URLs".
This is the only time: from now on Tabrika updates itself.`);
}
