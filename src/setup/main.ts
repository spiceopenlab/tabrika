// Installs Tabrika for this user: the relay as a LaunchAgent, the native messaging host for each browser installed,
// the `tabrika` command and the agents' skill. Run it again after moving this folder or changing Node.
//   pnpm run setup [--port 9340] [--keep-relay]
// --keep-relay (the automatic update's): a relay whose job is unchanged keeps running; it restarts itself on the new
// code once no agent is at work (Relay's `onStale`: none connected, or all silent for 10 minutes with no command
// waiting), so an update never cuts a command off.
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { pathAdvice } from '../cli/prerequisites.ts';
import { configOrExit, homeOf } from '../relay/config.ts';
import { SIGNERS } from '../update/update.ts';
import {
  BROWSER_FOLDERS,
  extensionId,
  HOST_NAME,
  hostManifest,
  hostScript,
  launchAgent,
  RELAY_LABEL,
  SKILL_FOLDERS,
} from './files.ts';
import { agentsAtWork } from './relay-busy.ts';

const ROOT = resolve(import.meta.dirname, '../..');
const LIBRARY = join(homedir(), 'Library');

const { values } = parseArgs({ options: { port: { type: 'string' }, 'keep-relay': { type: 'boolean' } } });
if (values.port !== undefined) {
  mkdirSync(homeOf(), { recursive: true, mode: 0o700 });
  writeFileSync(join(homeOf(), 'port'), `${values.port}\n`);
}
const config = configOrExit();
const node = process.execPath;

// The release keys the next update checks a new release against (src/update/update.ts): this folder's own, which came
// with a release already checked or with the person's own install, never with the release being checked.
mkdirSync(config.home, { recursive: true, mode: 0o700 });
writeFileSync(join(config.home, SIGNERS), readFileSync(join(ROOT, SIGNERS), 'utf8'));

// The host, and a manifest naming it in each browser installed.
const host = join(config.home, 'host');
writeFileSync(host, hostScript(node, join(ROOT, 'src/host/main.ts')));
chmodSync(host, 0o755);
const { key } = JSON.parse(readFileSync(join(ROOT, 'extension/manifest.json'), 'utf8')) as { key: string };
const id = extensionId(key);
const browsers = Object.entries(BROWSER_FOLDERS).filter(([, folder]) =>
  existsSync(join(LIBRARY, 'Application Support', folder)),
);
for (const [, folder] of browsers) {
  const hosts = join(LIBRARY, 'Application Support', folder, 'NativeMessagingHosts');
  mkdirSync(hosts, { recursive: true });
  writeFileSync(join(hosts, `${HOST_NAME}.json`), hostManifest(host, id));
}

// The relay, restarted so that it runs this code on this port: at once, or, with --keep-relay, an unchanged job and agents
// at work, by itself once none is connected (an idle relay restarts at once: nobody is cut off).
const plist = join(LIBRARY, 'LaunchAgents', `${RELAY_LABEL}.plist`);
const job = {
  node,
  entry: join(ROOT, 'src/relay/main.ts'),
  folder: ROOT,
  log: join(LIBRARY, 'Logs/tabrika-relay.log'),
};
const domain = `gui/${process.getuid?.()}`;
const jobText = launchAgent(job);
const running = spawnSync('launchctl', ['print', `${domain}/${RELAY_LABEL}`]).status === 0;
const unchanged = existsSync(plist) && readFileSync(plist, 'utf8') === jobText;
const busy = running && (await agentsAtWork(config)) !== 0;
if (!(values['keep-relay'] === true && running && unchanged && busy)) {
  writeFileSync(plist, jobText);
  spawnSync('launchctl', ['bootout', `${domain}/${RELAY_LABEL}`]);
  let started = false;
  for (let tries = 0; tries < 20 && !started; tries++) {
    // launchd may still be stopping the old relay: try again until it takes the new one.
    started = spawnSync('launchctl', ['bootstrap', domain, plist]).status === 0;
    if (!started) await new Promise((done) => setTimeout(done, 250));
  }
  if (!started) throw new Error(`launchctl could not start ${plist}`);
}

// The command, on PATH.
const command = join(homedir(), '.local/bin/tabrika');
mkdirSync(join(homedir(), '.local/bin'), { recursive: true });
rmSync(command, { force: true });
symlinkSync(join(ROOT, 'src/cli/main.ts'), command);

// The skill, linked into each coding agent's skills folder on this Mac, so it follows the folder's updates. Something
// else already named tabrika there is left alone.
const skill = join(ROOT, 'skills/tabrika');
const skills: string[] = [];
for (const folder of SKILL_FOLDERS.map((path) => join(homedir(), path))) {
  if (!existsSync(dirname(folder))) continue;
  mkdirSync(folder, { recursive: true });
  const link = join(folder, 'tabrika');
  const current = lstatSync(link, { throwIfNoEntry: false });
  if (current !== undefined && !(current.isSymbolicLink() && readlinkSync(link) === skill)) {
    if (!(current.isSymbolicLink() && readlinkSync(link).endsWith('/skills/tabrika'))) {
      console.warn(`left ${link} as it is: it is not Tabrika's link`);
      continue;
    }
    rmSync(link); // a link to another folder of Tabrika's (it was moved)
  }
  if (lstatSync(link, { throwIfNoEntry: false }) === undefined) symlinkSync(skill, link);
  skills.push(link);
}

console.log(`Tabrika is set up.
  relay:    127.0.0.1:${config.port} (LaunchAgent ${RELAY_LABEL}, log ~/Library/Logs/tabrika-relay.log)
  host:     ${host}, for ${browsers.map(([name]) => name).join(', ') || 'no browser found'}
  command:  ${command}
  skill:    ${skills.join(', ') || 'no coding agent found'}

Once per browser, \`tabrika install chrome\` (or brave, edge) loads the extension, id ${id}; it updates itself after.`);
const advice = pathAdvice(process.env.PATH ?? '', homedir());
if (advice !== undefined) console.log(`\n${advice}`);
