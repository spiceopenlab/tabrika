// Installs Tabrika for this user: the relay as a LaunchAgent (on Windows, started now and at each sign-in), the native
// messaging host for each browser installed, the `tabrika` command and the agents' skill. Run it again after moving
// this folder or changing Node.
//   pnpm run setup [--port 9340] [--keep-relay] [--installing]
// --keep-relay (the automatic update's): a relay whose job is unchanged keeps running; it restarts itself on the new
// code once no agent is at work (Relay's `onStale`: none connected, or all silent for 10 minutes with no command
// waiting), so an update never cuts a command off. A relay older than 0.11.0, which cannot prove itself to this code,
// restarts at once: its agents cannot reach it through this code anyway.
// --installing (`tabrika install`'s): says one line, as the install says the clicks, the command and the PATH itself.
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readlinkSync,
  rmdirSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { pathAdvice, windowsPathAdvice } from '../cli/prerequisites.ts';
import { makePrivateFolders, markRelayStarted, NO_SID, toolPath } from '../cli/windows.ts';
import { currentSid, elevationRefusal } from '../platform/acl.ts';
import { pathOf, readTools, resolveCommand, spawnOptions, writeTools } from '../platform/command.ts';
import { toolsKept } from '../platform/pnpm.ts';
import { requireSupported, windowsFolders } from '../platform/system.ts';
import { configIfValid, configOrExit, homeOf } from '../relay/config.ts';
import { relayAnswers, startRelay, stopRelay } from '../relay/start.ts';
import { SIGNERS } from '../update/update.ts';
import {
  BROWSER_FOLDERS,
  HOST_NAME,
  hostManifest,
  hostScript,
  launchAgent,
  RELAY_LABEL,
  SKILL_FOLDERS,
  trustedExtensions,
} from './files.ts';
import { agentsAtWork, relayAtWork, relayBusy } from './relay-busy.ts';
import { isTabrikaSkill, linksTo, windowsSetup } from './windows.ts';

const ROOT = resolve(import.meta.dirname, '../..');
const LIBRARY = join(homedir(), 'Library');

const { values } = parseArgs({
  options: { port: { type: 'string' }, 'keep-relay': { type: 'boolean' }, installing: { type: 'boolean' } },
});
if (requireSupported() === 'win32') process.exit(await setUpWindows());
const trusted = trustedExtensions(ROOT);
if (typeof trusted === 'string') {
  console.error(trusted);
  process.exit(1);
}
const [id] = trusted; // the folder's copy, which `tabrika install` loads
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
const browsers = Object.entries(BROWSER_FOLDERS).filter(([, folder]) =>
  existsSync(join(LIBRARY, 'Application Support', folder)),
);
for (const [, folder] of browsers) {
  const hosts = join(LIBRARY, 'Application Support', folder, 'NativeMessagingHosts');
  mkdirSync(hosts, { recursive: true });
  writeFileSync(join(hosts, `${HOST_NAME}.json`), hostManifest(host, trusted));
}

// The relay, restarted so that it runs this code on this port: at once, or, with --keep-relay, an unchanged job and agents
// at work (or no answer in time), by itself once none is connected. An idle relay restarts at once, as does one that
// answers but proves nothing (`relayBusy`).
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
const busy = running && relayBusy(await relayAtWork(config));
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

if (values.installing === true) {
  console.log('Tabrika is set up on this Mac.');
  process.exit(0);
}
console.log(`Tabrika is set up.
  relay:    127.0.0.1:${config.port} (LaunchAgent ${RELAY_LABEL}, log ~/Library/Logs/tabrika-relay.log)
  host:     ${host}, for ${browsers.map(([name]) => name).join(', ') || 'no browser found'}
  command:  ${command}
  skill:    ${skills.join(', ') || 'no coding agent found'}

Once per browser, \`tabrika install chrome\` (or brave, edge) loads the extension, id ${id}; it updates itself after.`);
const advice = pathAdvice(process.env.PATH ?? '', homedir());
if (advice !== undefined) console.log(`\n${advice}`);

/** Setup on Windows (src/setup/windows.ts says what it makes): Tabrika's folder made and given to the person alone
 * before the token exists, then the host and its registry values, the tools found, the command on the PATH, the
 * skill's junctions, the relay's start at sign-in, and the relay restarted on this code. Never run as administrator,
 * where what it made would belong to Administrators. The exit status. */
async function setUpWindows(): Promise<number> {
  const env = process.env;
  const profile = homedir();
  const stop = (line: string): number => {
    console.error(line);
    return 1;
  };
  const refusal = elevationRefusal('win32');
  if (refusal !== undefined) return stop(refusal);
  const sid = currentSid();
  if (sid === undefined) return stop(NO_SID);
  const extensions = trustedExtensions(ROOT);
  if (typeof extensions === 'string') return stop(extensions);
  const [id] = extensions; // the folder's copy, which `tabrika install` loads
  const home = homeOf(env, 'win32');
  const plan = windowsSetup({
    root: ROOT,
    node: process.execPath,
    env,
    profile,
    folders: windowsFolders(env, profile),
    home,
    extensions,
  });
  if (typeof plan === 'string') return stop(plan);
  const unshared = makePrivateFolders(plan.folders, profile, sid);
  if (unshared !== undefined) return stop(unshared);
  // The relay of the port saved before, stopped below when --port changes it.
  const before = values.port !== undefined && existsSync(join(home, 'token')) ? configIfValid(env, 'win32') : undefined;
  if (values.port !== undefined) writeFileSync(join(home, 'port'), `${values.port}\n`);
  const config = configOrExit(env, 'win32');
  writeFileSync(join(config.home, SIGNERS), readFileSync(join(ROOT, SIGNERS), 'utf8'));

  for (const { path, text } of plan.files) {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text);
  }
  const failed: string[] = [];
  for (const { what, run } of plan.runs) {
    const result = spawnSync(run.file, run.args, spawnOptions({ env: run.env, encoding: 'utf8', timeout: 30_000 }));
    if (result.status !== 0) {
      const said = `${result.stderr ?? ''}${result.stdout ?? ''}`.trim() || result.error?.message || 'no reason given';
      failed.push(`could not set ${what}: ${said}`);
    }
  }

  // git and agent-browser by their full paths, found again now: the update and the CLI run them from tools.json. pnpm
  // too, only for a folder without Tabrika's own.
  const tools = readTools(config.home);
  const kept = toolsKept(ROOT);
  if (!kept.includes('pnpm')) delete tools.pnpm;
  for (const name of kept) {
    const found = resolveCommand(name, { system: 'win32', path: toolPath(env) });
    if (typeof found === 'string') {
      delete tools[name];
      console.warn(found);
    } else tools[name] = found.prefix[0] ?? found.file;
  }
  writeTools(config.home, tools);

  // The skill, as a junction in each coding agent's skills folder on this PC (a junction needs no administrator, a
  // link does). Something else already named tabrika there is left alone.
  const skills: string[] = [];
  for (const link of plan.skillLinks) {
    if (!existsSync(dirname(dirname(link)))) continue;
    mkdirSync(dirname(link), { recursive: true });
    const current = lstatSync(link, { throwIfNoEntry: false });
    if (current !== undefined) {
      const target = current.isSymbolicLink() ? readlinkSync(link) : undefined;
      if (target !== undefined && linksTo(target, plan.skill)) {
        skills.push(link);
        continue;
      }
      if (target === undefined || !isTabrikaSkill(target)) {
        console.warn(`left ${link} as it is: it is not Tabrika's link`);
        continue;
      }
      try {
        unlinkSync(link); // a junction to another folder of Tabrika's (it was moved): its target stays
      } catch {
        rmdirSync(link);
      }
    }
    symlinkSync(plan.skill, link, 'junction');
    skills.push(link);
  }

  // The relay, restarted on this code and port; with --keep-relay and agents at work it restarts itself once idle.
  const busy = values['keep-relay'] === true && ((await agentsAtWork(config)) ?? 0) > 0;
  if (!busy) {
    if (before !== undefined && before.port !== config.port) await stopRelay(before);
    if (!(await stopRelay(config)) && (await relayAnswers(config))) {
      failed.push('the relay running did not stop, so it still runs the code it started with: sign out and in again');
    } else {
      startRelay({ system: 'win32', env, home: config.home });
      markRelayStarted(config.home);
    }
  }

  if (values.installing === true) {
    for (const line of failed) console.error(`tabrika: ${line}`);
    if (failed.length === 0) console.log('Tabrika is set up on this PC.');
    return failed.length === 0 ? 0 : 1;
  }
  console.log(`Tabrika is set up.
  relay:    127.0.0.1:${config.port} (started now and at each sign-in, log in ${join(config.home, 'logs')})
  host:     ${plan.host}, for Chrome, Edge, Brave and Chromium
  command:  ${plan.command} (and ${join(plan.bin, 'tabrika')} for Git Bash), its folder now on your PATH
  skill:    ${skills.join(', ') || 'no coding agent found'}

Once per browser, \`tabrika.cmd install chrome\` (or brave, edge) loads the extension, id ${id}; it updates itself after.`);
  const advice = windowsPathAdvice(pathOf(env), plan.bin);
  if (advice !== undefined) console.log(`\n${advice}`);
  for (const line of failed) console.error(`tabrika: ${line}`);
  return failed.length === 0 ? 0 : 1;
}
