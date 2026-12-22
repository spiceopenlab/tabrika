// What `npx tabrika` prints on a computer without Tabrika: the steps an AI agent (or a person) follows to install it,
// with the clicks that stay the person's. The npm page and the README say the same.
import { readFileSync } from 'node:fs';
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
  const tools = windows
    ? `   node --version            24 or later: from https://nodejs.org, its own installer
   git --version             Git for Windows: from https://git-scm.com/download/win, its own installer
   agent-browser --version   0.45 or later; if missing: npm install --global agent-browser
                             "spawn UNKNOWN": it is there, and Windows blocks it. Go on: the install says what works`
    : `   node --version            24 or later
   git --version
   agent-browser --version   0.45 or later
   Any missing: brew install git node agent-browser   (brew upgrade agent-browser when too old)`;
  const page = windows
    ? `Type chrome://extensions in the address bar of the browser it opened (edge://extensions,
      brave://extensions): Windows does not let a program open that page`
    : `Go to the extensions page it opened`;
  const paste = windows
    ? `Paste it into the dialog's address bar with Ctrl+V, press Enter, then click "Select Folder"`
    : `Press Cmd+Shift+G, paste it with Cmd+V, press Enter, then click "Select"`;
  const oldPath = windows
    ? `A shell started before the install still has the old PATH: open a new
   terminal, or run the command by its full path:
     PowerShell:  & "${command}" status
     Git Bash:    "${gitBashCommand(command)}" status`
    : `When ~/.local/bin is not on the PATH, the install prints
   the line that adds it to ~/.zprofile; until then run: ${command} status`;
  const keys =
    signers.length === 0
      ? ''
      : `
   The download must be signed by one of the release keys this package carries (SHA256 fingerprints):
${signers.map((fingerprint) => `     ${fingerprint}`).join('\n')}`;
  const blocked = windows
    ? `
   When the install ended with "Windows' Smart App Control blocks agent-browser", agents on this PC cannot browse yet:
   say so, and that the browser works for an agent on another computer, by a remote link. Leave Smart App Control on.`
    : '';
  return `Tabrika lets AI agents use this person's own browser (Chrome, Brave or Edge), with their sign-ins, in
background tabs that never take their screen. ${
    installed === undefined
      ? `It is not installed on this ${computer} yet.`
      : `It is on this ${computer} already, in ${installed}: tabrika status says which browsers are connected, and
steps 2 to 4 with another browser's name add it.`
  }

To install it (an AI agent does steps 1, 2, 4 and 5; step 3 is the person's):

1. Check the tools, and ask the person before you install any of them:
${tools}

2. Run${windows ? ', in a normal window (never as administrator)' : ''}:
   npx --yes tabrika@${version} install chrome          (or edge, brave)
   Keep the version in the command: npx runs that release and no other. Start it in the background or with a
   timeout over 10 minutes: it checks that the download is a signed release, sets Tabrika up, opens the browser, then
   waits up to 10 minutes for the person's clicks.${keys}

3. While it waits, tell the person these clicks, and wait for them. Never make them yourself.
   a. ${page}.
   b. Turn on "Developer mode", top right.
   c. Click "Load unpacked". The folder is on the clipboard:
        ${extension}
      ${paste}.
   d. On Tabrika's card, click "Details" and turn on "Allow access to file URLs".
   The command then prints "✓ Tabrika <version> works in Google Chrome." and ends.

4. Check: tabrika status lists the connected browser.
   ${oldPath}

5. Tell the person that agents get the tabrika skill from their next session: a session already running does not see
   it. Then use the browser with tabrika open <url>, tabrika snapshot -i, tabrika click @e1, tabrika done.${blocked}

If a step stops, the command prints one line that says why and what to do: do it, then run step 2 again.
Exit 3: a tool or the browser is missing${windows ? ', or this is an administrator window' : ''}. Exit 5: the download was not a signed
release (nothing of it ran), setup failed, or an earlier copy could not be moved aside. Exit 6: the extension did not connect in 10 minutes: check the clicks.
${windows ? 'Never run it as administrator, never turn off an antivirus or unblock files, and never' : 'Never'} click in the browser for the person.

Guide: ${README}#install-${windows ? 'windows' : 'macos'}`;
}
