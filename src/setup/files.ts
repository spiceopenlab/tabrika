// The files setup writes: the native messaging host the browsers start, its manifest, and the relay's LaunchAgent.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { shellQuoted } from '../../installer/src/checks.ts';

/** The native messaging host's name, as the extension calls it. */
export const HOST_NAME = 'dev.tabrika';
export const RELAY_LABEL = 'dev.tabrika.relay';

/**
 * The browsers that can run the extension, by their data folder in ~/Library/Application Support: each reads its
 * native messaging hosts from a NativeMessagingHosts folder in it.
 */
export const BROWSER_FOLDERS: Readonly<Record<string, string>> = {
  'Google Chrome': 'Google/Chrome',
  'Google Chrome Beta': 'Google/Chrome Beta',
  'Google Chrome Canary': 'Google/Chrome Canary',
  Chromium: 'Chromium',
  Brave: 'BraveSoftware/Brave-Browser',
  'Microsoft Edge': 'Microsoft Edge',
  Vivaldi: 'Vivaldi',
  Arc: 'Arc/User Data',
};

/** Where coding agents read their skills, under the home folder: Claude Code's, Codex's and the shared one. Setup links
 * the tabrika skill into each that exists. */
export const SKILL_FOLDERS: readonly string[] = ['.claude/skills', '.codex/skills', '.agents/skills'];

/** The id a Chromium browser gives the extension with this public key: its SHA-256's first 32 hex digits, 0-f as a-p. */
export function extensionId(publicKey: string): string {
  const digest = createHash('sha256').update(Buffer.from(publicKey, 'base64')).digest('hex').slice(0, 32);
  return [...digest].map((digit) => String.fromCharCode(97 + Number.parseInt(digit, 16))).join('');
}

/** The host the browser starts: Node on the host's code, with absolute paths, since browsers start it without PATH. */
export function hostScript(node: string, entry: string): string {
  return `#!/bin/sh\n# The Tabrika native messaging host, written by Tabrika's setup.\nexec ${shellQuoted(node)} ${shellQuoted(entry)}\n`;
}

/** The id the store gave its copy of the extension, on one line; empty while it gave none. */
const STORE_ID = 'store/id.txt';

/** The extensions that may start the host (0.29.0): the copy loaded from this code folder, whose key gives its id, first;
 * and the store's own, once `store/id.txt` holds its id. A line that says what is wrong when that file holds anything
 * else, before setup changes anything: a browser reads each id as an extension to trust. */
export function trustedExtensions(root: string): string[] | string {
  const { key } = JSON.parse(readFileSync(join(root, 'extension/manifest.json'), 'utf8')) as { key: string };
  const folder = extensionId(key);
  const store = storeIdIn(root);
  if (store === '' || store === folder) return [folder];
  if (/^[a-p]{32}$/.test(store)) return [folder, store];
  return `tabrika: ${STORE_ID} in ${root} holds no extension's id: that is 32 letters, a to p, or nothing at all. Nothing was set up.`;
}

function storeIdIn(root: string): string {
  try {
    return readFileSync(join(root, STORE_ID), 'utf8').trim();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return '';
    throw error;
  }
}

/** Lets only these extensions start the host: Tabrika's own (`trustedExtensions`). */
export function hostManifest(hostPath: string, extensions: readonly string[]): string {
  const manifest = {
    name: HOST_NAME,
    description: 'Links the Tabrika extension to the Tabrika relay on this computer.',
    path: hostPath,
    type: 'stdio',
    allowed_origins: extensions.map((id) => `chrome-extension://${id}/`),
  };
  return `${JSON.stringify(manifest, null, 2)}\n`;
}

export interface RelayJob {
  node: string;
  entry: string;
  folder: string;
  log: string;
}

/** Keeps the relay running for this user, from login on. */
export function launchAgent({ node, entry, folder, log }: RelayJob): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<!-- The Tabrika relay, written by Tabrika's setup. -->
<plist version="1.0">
<dict>
  <key>Label</key><string>${RELAY_LABEL}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${xml(node)}</string>
    <string>${xml(entry)}</string>
  </array>
  <key>WorkingDirectory</key><string>${xml(folder)}</string>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>10</integer>
  <key>StandardOutPath</key><string>${xml(log)}</string>
  <key>StandardErrorPath</key><string>${xml(log)}</string>
</dict>
</plist>
`;
}

function xml(text: string): string {
  return text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
}
