// `tabrika install [browser]`: sets Tabrika up on this Mac or PC (the relay, the host, the command and the skill), then
// walks the person through the one step a browser keeps for itself. Chrome refuses an extension added by a script, a
// flag or a policy on a computer no company manages, so the person loads it once per browser; every update after that
// loads by itself (src/update). The Windows browser steps are in ./windows.ts.
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnOptions } from '../platform/command.ts';

/** The browsers `tabrika install` knows, by the name agents give `TABRIKA_BROWSER`. */
export const INSTALLABLE: Readonly<Record<string, { app: string; page: string }>> = {
  chrome: { app: 'Google Chrome', page: 'chrome://extensions' },
  brave: { app: 'Brave Browser', page: 'brave://extensions' },
  edge: { app: 'Microsoft Edge', page: 'edge://extensions' },
};

export const ROOT = fileURLToPath(new URL('../../', import.meta.url));
export const EXTENSION_FOLDER = fileURLToPath(new URL('../../extension', import.meta.url));

/** Runs setup in the code folder `root`, this one unless a test gives its own: builds the extension, installs the host
 * and the skill, restarts the relay. Its script (scripts/setup.ts) runs with this Node, and no pnpm: the person's could
 * fetch another version of itself to run, a program Windows' Smart App Control may not start. Whether it worked. */
export function setup(root: string = ROOT): boolean {
  const script = join(root, 'scripts', 'setup.ts');
  return spawnSync(process.execPath, [script], spawnOptions({ cwd: root, stdio: 'inherit' })).status === 0;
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
