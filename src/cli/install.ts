// `tabrika install [browser]`: sets Tabrika up on this Mac or PC (the relay, the host, the command and the skill), then
// walks the person through the one step a browser keeps for itself. Chrome refuses an extension added by a script, a
// flag or a policy on a computer no company manages, so the person loads it once per browser; every update after that
// loads by itself (src/update). What is asked before the first change, and the clicks, are the installer's own
// (installer/src/checks.ts, browsers.ts); how a browser is opened on Windows is in ./windows.ts.
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { type Browser, clicks, FILE_ACCESS } from '../../installer/src/browsers.ts';
import { portProblem, portTaken } from '../../installer/src/checks.ts';
import { spawnOptions } from '../platform/command.ts';
import type { Config } from '../relay/config.ts';
import type { BrowserStatus } from '../relay/relay.ts';
import { relayAnswers } from '../relay/start.ts';
import { storeAsk } from '../relay/store-copy.ts';
import { trustedExtensions } from '../setup/files.ts';
import { BLOCKED_INSTALL } from './agent-browser.ts';

export const ROOT = fileURLToPath(new URL('../../', import.meta.url));
export const EXTENSION_FOLDER = fileURLToPath(new URL('../../extension', import.meta.url));

/** Runs setup in the code folder `root`, this one unless a test gives its own: builds the extension, installs the host
 * and the skill, restarts the relay. Its script (scripts/setup.ts) runs with this Node, and no pnpm: the person's could
 * fetch another version of itself to run, a program Windows' Smart App Control may not start. It is told that an
 * install runs it, which says the rest itself. Whether it worked. */
export function setup(root: string = ROOT): boolean {
  const script = join(root, 'scripts', 'setup.ts');
  return (
    spawnSync(process.execPath, [script, '--installing'], spawnOptions({ cwd: root, stdio: 'inherit' })).status === 0
  );
}

/** Whether the program on the port is the relay launchd keeps on a Mac: the process of its job (`job`, its domain and
 * label) is one that listens there. A job that is only loaded proves nothing: it may be waiting for that very port. */
export function launchdHolds(
  port: number,
  job: string,
  ask: (file: string, args: string[]) => string = (file, args) =>
    spawnSync(file, args, spawnOptions({ encoding: 'utf8' })).stdout ?? '',
): boolean {
  const pid = /^\s*pid = (\d+)$/m.exec(ask('launchctl', ['print', job]))?.[1];
  if (pid === undefined) return false;
  return ask('/usr/sbin/lsof', ['-nP', `-iTCP:${port}`, '-sTCP:LISTEN', '-t'])
    .split('\n')
    .includes(pid);
}

/** Why the relay cannot have its port, or undefined: no program is on it, or one that setup restarts, this person's own
 * relay (it proves it holds the token) or, on a Mac, the one launchd keeps (`kept`), however old. */
export async function portHeld(
  port: number,
  config: Config | undefined,
  {
    windows,
    kept = () => false,
    taken = portTaken,
    ours = relayAnswers,
  }: {
    windows: boolean;
    kept?: () => boolean;
    taken?: (port: number) => Promise<boolean>;
    ours?: (config: Config) => Promise<boolean>;
  },
): Promise<string | undefined> {
  if (!(await taken(port))) return undefined;
  if ((config !== undefined && (await ours(config))) || kept()) return undefined;
  return portProblem(port, windows);
}

/** What the person clicks, and that it is for once. */
export const steps = (browser: Browser, windows: boolean, folder: string = EXTENSION_FOLDER): string =>
  [
    ...clicks({ windows, app: browser.app, page: browser.page, folder }),
    'This is the only time: from now on Tabrika updates itself.',
  ].join('\n');

/** Opens the browser's extensions page with the extension's folder on the clipboard, in the given profile's window when
 * one is named (its folder name, e.g. "Profile 1", as chrome://version shows it under "Profile Path"), and says what to
 * click there. */
export function openExtensionsPage(browser: Browser, profile?: string): void {
  const { app, page } = browser;
  spawnSync('pbcopy', spawnOptions({ input: EXTENSION_FOLDER }));
  if (profile === undefined) spawnSync('open', ['-a', app, page], spawnOptions());
  else spawnSync('open', ['-na', app, '--args', `--profile-directory=${profile}`, page], spawnOptions());
  console.log(`In ${app}:\n${steps(browser, false)}`);
}

/** Whether the store gave its copy of the extension an id (`store/id.txt`): only then can one reach this computer. */
export function storeNamed(root: string = ROOT): boolean {
  const trusted = trustedExtensions(root);
  return Array.isArray(trusted) && trusted.length > 1;
}

/** How long `tabrika install` waits for the person to load the extension. */
export const INSTALL_WAIT_MS = 10 * 60_000;
const MINUTE = 60_000;

/** The extension connected in a browser: its version ('' for one older than 0.2.0), and `store` for a copy from the
 * store (0.29.0), which is taken by its protocol and not by its version. */
export type Connected = Pick<BrowserStatus, 'version' | 'store'>;

/** What an install says of the extension it finds connected (`now`), before it waits: nothing of one it can take as it
 * is. With none, and an id of the store's (`store`, 0.29.0), a copy from there may be in the browser already: it reaches
 * Tabrika only once setup has run, which was a moment ago, and tries again at least once a minute. `beside`: the browsers
 * whose store copy was connected before an install in a profile that is named, which no name tells from theirs. */
export function beforeWait(
  app: string,
  now: Connected | undefined,
  { version, store, beside = [] }: { version: string; store: boolean; beside?: readonly string[] },
): string | undefined {
  if (now === undefined) {
    if (!store) return undefined;
    const there =
      beside.length === 0
        ? ''
        : `Tabrika from the store is connected already in ${beside.join(' and ')}: if that is the profile you named, it needs nothing, and you can stop this now.\n`;
    return `${there}If ${app} has Tabrika from the store already, click nothing: it connects by itself within about a minute, and this goes on. If not:`;
  }
  if (now.store !== undefined || now.version === version) return undefined;
  return `${app} has Tabrika ${now.version || 'from before 0.2.0'}: it updates itself now.`;
}

export interface Wait {
  app: string;
  /** The version the wait is for: this folder's. */
  version: string;
  /** The extension connected in this browser now; undefined for none. */
  connected: () => Promise<Connected | undefined>;
  say: (line: string) => void;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

/** Waits until the browser's extension is connected at this version, and says so at the start and each minute, so the
 * person sees that it is their turn. How it ended: `ready`, or what is connected after 10 minutes, if anything. A copy
 * from the store is ready when the relay speaks its protocol, and else ends the wait: no minute here updates it. */
export async function waitForExtension({
  app,
  version,
  connected,
  say,
  now = Date.now,
  sleep = (ms) => new Promise((done) => setTimeout(done, ms)),
}: Wait): Promise<{ ready: boolean; found: Connected | undefined }> {
  const started = now();
  let told = 0;
  for (;;) {
    const found = await connected();
    if (found?.store !== undefined) return { ready: found.store.update === undefined, found };
    if (found?.version === version) return { ready: true, found };
    const waited = now() - started;
    if (waited >= INSTALL_WAIT_MS) return { ready: false, found };
    if (waited >= told * MINUTE) {
      const left = Math.ceil((INSTALL_WAIT_MS - waited) / MINUTE);
      const minutes = `${left} minute${left === 1 ? '' : 's'}`;
      // an older extension takes this version by itself: nothing is asked of the person
      if (found === undefined)
        say(
          told === 0
            ? `\nWaiting for you in ${app} (up to ${minutes})…`
            : `Waiting for you in ${app} (${minutes} left)…`,
        );
      else say(`Waiting for ${app} to take this version by itself (up to ${minutes})…`);
      told = Math.floor(waited / MINUTE) + 1;
    }
    await sleep(1000);
  }
}

/** What an install says when the extension did not connect in time: what is missing, the clicks, and the line that goes
 * on from here (`again`). `found`: the older extension connected there, if any. `store`: the store gave its copy an id. */
export function notLoaded(
  browser: Browser,
  {
    windows,
    version,
    found,
    again,
    store = false,
  }: { windows: boolean; version: string; found: Connected | undefined; again: string; store?: boolean },
): string {
  const { app, page } = browser;
  const then = `Then run this again, and it goes on from here:\n  ${again}`;
  if (found?.store?.update !== undefined) return `tabrika: ${storeAsk(app, found.store.update)} ${then}`;
  if (found !== undefined)
    return `tabrika: ${app} still runs Tabrika ${found.version || 'from before 0.2.0'}, not ${version}. Type ${page} in its address bar, and click the round arrow on the Tabrika card. ${then}`;
  const fromStore = store
    ? `If ${app} has Tabrika from the store, load nothing: check on ${page} that it is on, and restart ${app}.\n`
    : '';
  return `tabrika: the Tabrika extension was not loaded in ${app} in 10 minutes, so agents cannot use this browser yet. These clicks are still to do:\n${clicks({ windows, app, page, folder: EXTENSION_FOLDER }).join('\n')}\n${fromStore}${then}`;
}

/** The end of an install: what works now, the click no program can see, who may use the browser since (0.31.0; the
 * extension alone knows whether it was new there), a first page to open, and what to do when it does not load. `line` gives a command as this terminal runs it. */
export function installed(
  browser: Browser,
  {
    key,
    version,
    blocked,
    several,
    line,
    advice,
    store = false,
  }: {
    key: string;
    version: string;
    /** Smart App Control blocks agent-browser: agents of this computer browse with Tabrika's own driver. */
    blocked: boolean;
    /** Other browsers are connected too. */
    several: boolean;
    line: (args: readonly string[]) => string;
    /** The line for a terminal whose PATH has no `tabrika` command. */
    advice: string | undefined;
    /** The extension is not the folder's copy (0.29.0). */
    store?: boolean;
  },
): string {
  const { app } = browser;
  const copy = store
    ? " It came from the store, or from who manages this browser: there is nothing to load from Tabrika's folder, and the browser updates it."
    : '';
  const lines = [`✓ Tabrika ${version} is connected to ${app}.${copy}`, `If you have not yet: ${FILE_ACCESS}`];
  const restart = `If no web page loads, restart ${app} once`;
  lines.push(
    '',
    'After a new install, every agent on this computer may use this browser without asking you, the tabs you opened too. To be asked about each one first, click the Tabrika icon and switch off This computer.',
    '',
    'Try it. If a tab asks you to click Allow, click it, then run the first line again.',
    `  ${line(['open', 'https://example.com'])}`,
    `  ${line(['get', 'title'])}`,
    `${restart}, then try again.`,
    '',
    `Agents use your browser from their next session: one already running does not see the tabrika skill yet.`,
  );
  if (several)
    lines.push(
      `Several browsers are connected: with the variable TABRIKA_BROWSER set to ${key}, an agent uses ${app}.`,
    );
  if (blocked) lines.push('', BLOCKED_INSTALL);
  if (advice !== undefined) lines.push('', advice);
  return lines.join('\n');
}
