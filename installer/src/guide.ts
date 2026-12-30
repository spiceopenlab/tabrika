// What `npx tabrika` prints on a computer without Tabrika: the steps an AI agent (or a person) follows to install it,
// with the clicks that stay the person's. The npm page and the README say the same.
import { readFileSync } from 'node:fs';
import { clicks } from './browsers.ts';
import { commandLine, indented, npmLine, npxLine, powershellQuoted, shellQuoted } from './checks.ts';
import { signerFingerprints } from './release.ts';

/** Where the guide's steps point on this computer. */
export interface GuidePlaces {
  windows: boolean;
  /** The extension's folder, the one the person pastes into Load unpacked. */
  extension: string;
  /** The `tabrika` command, by its full path, for a shell whose PATH is older than the install. */
  command: string;
  /** Tabrika's code folder when Tabrika is on this computer already. */
  installed?: string;
  /** The version the commands pin, `npx --yes tabrika@<version>`: this package's own when none is given. */
  version?: string;
  /** The fingerprint of each release key this package carries (`SHA256:…`): its release-signers.txt's when none is
   * given. */
  signers?: string[];
}

/** This package's own folder, the one beside `src` (and `dist`): its package.json and release-signers.txt. */
const PACKAGE = new URL('../', import.meta.url);

/** The fingerprints of the keys this package carries: its own release-signers.txt (put there when it is published),
 * or in a checkout the repository's. */
function ownSigners(): string[] {
  for (const file of ['release-signers.txt', '../release-signers.txt']) {
    try {
      return signerFingerprints(readFileSync(new URL(file, PACKAGE), 'utf8'));
    } catch {}
  }
  return [];
}

const README = 'https://github.com/spiceopenlab/tabrika';

/** Git Bash's spelling of a Windows path to the `tabrika` script beside `tabrika.cmd`: `C:\\a\\tabrika.cmd` is
 * `/c/a/tabrika`. */
export function gitBashCommand(command: string): string {
  const drive = /^([A-Za-z]):\\(.*)$/.exec(command.replace(/\.cmd$/i, ''));
  return drive === null ? command : `/${drive[1]?.toLowerCase()}/${drive[2]?.replaceAll('\\', '/')}`;
}

/** The install guide for this computer. */
export function installGuide({
  windows,
  extension,
  command,
  installed,
  version = (JSON.parse(readFileSync(new URL('package.json', PACKAGE), 'utf8')) as { version: string }).version,
  signers = ownSigners(),
}: GuidePlaces): string {
  const computer = windows ? 'PC' : 'Mac';
  const tabrika = (...args: string[]): string => commandLine(windows, args);
  const tools = windows
    ? `   node --version            24 or later: from https://nodejs.org, its own installer
   git --version             Git for Windows: from https://git-scm.com/download/win, its own installer
   agent-browser.cmd --version
                             0.45 or later; if missing: ${npmLine(true, 'install --global agent-browser')}
                             "spawn UNKNOWN": it is there, and Windows blocks it. Go on: the install says what works`
    : `   node --version            24 or later
   git --version
   agent-browser --version   0.45 or later
   Any missing: brew install git node agent-browser   (brew upgrade agent-browser when too old)
   No Homebrew? Get it at https://brew.sh first.`;
  const place = windows ? ' in Windows PowerShell, in a normal window (never as administrator)' : '';
  const apart = windows
    ? `
   Inside an app Windows keeps apart (the Claude desktop app is one) this stops at once and changes nothing: ask the
   person to run it in Windows PowerShell from the Start menu, or in that app's own Terminal panel.`
    : '';
  const edgeToo = windows ? ' (In Edge the page is\n   edge://extensions, in Brave brave://extensions.)' : '';
  const steps = clicks({
    windows,
    app: 'the browser it opened',
    page: 'chrome://extensions',
    folder: extension,
  });
  const npx = (...args: string[]): string => npxLine(windows, version, args);
  const oldPath = windows
    ? `A new terminal has the short command, ${tabrika()}. One opened before the install runs it by its full path:
     PowerShell:  & ${powershellQuoted(command)} status
     Git Bash:    ${shellQuoted(gitBashCommand(command))} status`
    : `A new terminal has the short command, tabrika, once ~/.local/bin is on the PATH (the install prints the line
   that adds it). Until then run it by its full path:
     ${command} status`;
  const keys =
    signers.length === 0
      ? ''
      : `
   The download must be signed by one of the release keys this package carries (SHA256 fingerprints):
${signers.map((fingerprint) => `     ${fingerprint}`).join('\n')}`;
  const blocked = windows
    ? `
   When the install ended with "Windows' Smart App Control blocks agent-browser", agents on this PC browse with
   Tabrika's own driver, with the same tabrika commands: say so, and that the browser also works for an agent on
   another computer, by a remote link. Leave Smart App Control on.`
    : '';
  return `Tabrika lets AI agents use this person's own browser (Chrome, Brave or Edge), with their sign-ins, in
background tabs that never take their screen. ${
    installed === undefined
      ? `It is not installed on this ${computer} yet.`
      : `It is on this ${computer} already, in ${installed}: ${tabrika('status')} says which browsers are
connected, and steps 2 to 4 with another browser's name add it.`
  }

To install it (an AI agent does steps 1, 2, 4 and 5; step 3 is the person's):

1. Check the tools, and ask the person before you install any of them:
${tools}

2. Run this${place}:
     ${npx('install', 'chrome')}
   For Edge or Brave, write edge or brave in place of chrome. Keep the version: npx runs that installer and
   no other, and it installs the newest signed release of Tabrika, never one older than itself.
   Start it in the background or with a timeout over 10 minutes: it checks this ${computer}, checks that the download
   is a signed release, sets Tabrika up, opens the browser, then waits up to 10 minutes for the person's clicks.${apart}${keys}

3. While it waits, tell the person these clicks, and wait for them. Never make them yourself.${edgeToo}
${indented(steps.join('\n'), 3)}
   The command then prints "✓ Tabrika <version> is connected to Google Chrome.", ${version} or newer.

4. Tell the person, in one sentence: after a new install every agent on this computer may use that browser, the tabs they
   opened too, without asking them, and to be asked about each one first they click the Tabrika icon and switch off This
   computer. Then open a page:
     ${npx('open', 'https://example.com')}
     ${npx('get', 'title')}
   A browser that had Tabrika before may still ask, in a tab: they click Allow, once, within 2 minutes. Then run it again.
   If no web page loads, ask the person to restart the browser once, then run it again.
   ${oldPath}

5. Tell the person that agents get the tabrika skill from their next session: a session already running does not see
   it. ${tabrika('status')} lists the connected browsers, and ${tabrika('done')} closes your tabs.${blocked}

If a step stops, the command says why, what to do, and the line that runs it again: running it again always goes on from
where it stopped.
Exit 2: the command is not written right. Exit 3: something to do first (a tool or the browser is missing or too old,
the port is taken${windows ? ', an administrator window, or an app Windows keeps apart' : ''}).
Exit 4: Tabrika's own relay does not answer. Exit 5: the download or setup failed. Exit 6: the extension was not loaded
in 10 minutes, so the clicks of step 3 are still to do.
${windows ? 'Never run it as administrator, never turn off an antivirus or unblock files, and never' : 'Never'} click in the browser for the person.

Guide: ${README}#install-${windows ? 'windows' : 'macos'}`;
}
