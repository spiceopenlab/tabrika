// `tabrika uninstall`: takes away what setup put on this Mac, found by looking, and only what is Tabrika's own: the
// files it names in its state folder (never the folder's other contents), the links that point into this code folder,
// the host entries it wrote. It says what only the person can take away: the extension in each browser (a browser lets
// no program remove an extension) and the code folder.
import { spawnSync } from 'node:child_process';
import { existsSync, lstatSync, readFileSync, readlinkSync, realpathSync, rmdirSync, rmSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { OPT_OUT, SIGNERS } from '../update/update.ts';
import { BROWSER_FOLDERS, HOST_NAME, RELAY_LABEL, SKILL_FOLDERS } from './files.ts';

/** The files Tabrika writes in its state folder (src/relay/config.ts, src/relay/memory.ts, src/setup/main.ts,
 * src/relay/pairing.ts, src/cli/main.ts, src/update), and nothing else of it. Removing pairings.json with the relay
 * ends every pairing. */
export const STATE_FILES: readonly string[] = [
  'token',
  'port',
  'host',
  SIGNERS,
  'relay.sock',
  'memory.json',
  'memory.json.new',
  'pairings.json',
  'agents',
  'update.lock',
  'update-checked',
  OPT_OUT,
];

export interface Where {
  /** The person's home folder. */
  user: string;
  /** Tabrika's own folder (~/.tabrika, or TABRIKA_HOME). */
  state: string;
  /** The code folder this command runs from: never removed (the person deletes it, as the list says). */
  root: string;
}

export interface Part {
  path: string;
  what: string;
}

const real = (path: string): string => {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
};

/** Whether `inner` is `outer` or inside it. */
const within = (inner: string, outer: string): boolean => {
  const path = relative(outer, inner);
  return path === '' || (path !== '..' && !path.startsWith(`..${sep}`) && !path.startsWith(sep));
};

/** Why the state folder cannot be Tabrika's own, or undefined when it can: a folder that holds the home folder, the
 * home folder itself, or the code folder. */
export function stateProblem({ user, state, root }: Where): string | undefined {
  const [home, folder, code] = [real(user), real(state), real(root)];
  if (within(home, folder)) return `${state} is, or holds, the home folder`;
  if (folder === code) return `${state} is the code folder`;
  return undefined;
}

/** A link that points at `target`, this code folder's own. */
const linkTo = (path: string, target: string): boolean => {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  return stat?.isSymbolicLink() === true && real(resolve(dirname(path), readlinkSync(path))) === real(target);
};

const ours = (manifest: string): boolean => {
  try {
    return (JSON.parse(readFileSync(manifest, 'utf8')) as { name?: unknown }).name === HOST_NAME;
  } catch {
    return false;
  }
};

/** What Tabrika put on this Mac. The state folder's files are left out when the folder cannot be its own. */
export function installedParts(where: Where): Part[] {
  const { user, state, root } = where;
  const library = join(user, 'Library');
  const parts: Part[] = [];
  const job = join(library, 'LaunchAgents', `${RELAY_LABEL}.plist`);
  if (existsSync(job)) parts.push({ path: job, what: 'the relay job (stopped first)' });
  for (const [browser, folder] of Object.entries(BROWSER_FOLDERS)) {
    const manifest = join(library, 'Application Support', folder, 'NativeMessagingHosts', `${HOST_NAME}.json`);
    if (ours(manifest)) parts.push({ path: manifest, what: `the native host's entry in ${browser}` });
  }
  const command = join(user, '.local/bin/tabrika');
  if (linkTo(command, join(root, 'src/cli/main.ts'))) parts.push({ path: command, what: 'the tabrika command' });
  for (const folder of SKILL_FOLDERS) {
    const link = join(user, folder, 'tabrika');
    if (linkTo(link, join(root, 'skills/tabrika'))) parts.push({ path: link, what: "the agents' skill" });
  }
  if (stateProblem(where) === undefined) {
    const code = real(root);
    for (const name of STATE_FILES) {
      const path = join(state, name);
      // a name of the list that is the code folder, or holds it, stays
      if (lstatSync(path, { throwIfNoEntry: false }) !== undefined && !within(code, real(path))) {
        parts.push({ path, what: "Tabrika's state (token, memory, settings)" });
      }
    }
  }
  for (const log of ['tabrika-relay.log', 'tabrika-update.log']) {
    const path = join(library, 'Logs', log);
    if (existsSync(path)) parts.push({ path, what: 'a log' });
  }
  return parts;
}

/** Runs a command: whether it worked, and what it printed. A test gives its own. */
export type Run = (command: string, args: string[]) => { ok: boolean; out: string };

const run: Run = (command, args) => {
  const result = spawnSync(command, args, { encoding: 'utf8', timeout: 20_000 });
  return { ok: result.status === 0, out: `${result.stdout ?? ''}${result.stderr ?? ''}` };
};

/** Takes the parts away, the relay stopped first, and this folder's MCP server out of Claude Code and Codex (only the
 * one `tabrika mcp add` made: a server of another name or command stays). The relay job stays when it cannot be
 * stopped. Returns what it did and what it could not do. */
export function removeParts(
  parts: Part[],
  { uid, state, root }: { uid: number; state: string; root: string },
  runner: Run = run,
): { done: string[]; failed: string[] } {
  const done: string[] = [];
  const failed: string[] = [];
  let keep: string | undefined;
  const job = parts.find(({ path }) => path.endsWith(`${RELAY_LABEL}.plist`));
  if (job !== undefined) {
    const target = `gui/${uid}/${RELAY_LABEL}`;
    const stopped = runner('launchctl', ['bootout', target]).ok || !runner('launchctl', ['print', target]).ok;
    if (!stopped) {
      keep = job.path;
      failed.push(`could not stop the relay: run  launchctl bootout ${target}  then  tabrika uninstall --yes  again`);
    }
  }
  for (const { path, what } of parts) {
    if (path === keep) continue;
    rmSync(path, { recursive: true, force: true });
    done.push(`removed ${what}: ${path}`);
  }
  try {
    rmdirSync(state); // only when nothing else is left in it
    done.push(`removed the empty folder ${state}`);
  } catch {}
  const server = join(root, 'src/mcp/main.ts');
  const clients: [string, string, string[]][] = [
    ['claude', 'Claude Code', ['--scope', 'user']],
    ['codex', 'Codex', []],
  ];
  for (const [client, name, scope] of clients) {
    if (!runner(client, ['mcp', 'get', 'tabrika']).out.includes(server)) continue;
    if (runner(client, ['mcp', 'remove', ...scope, 'tabrika']).ok)
      done.push(`removed the tabrika MCP server from ${name}`);
    else failed.push(`could not remove the tabrika MCP server from ${name}: run  ${client} mcp remove tabrika`);
  }
  return { done, failed };
}

/** What only the person can do, after. */
export function leftToPerson(root: string): string[] {
  return [
    "In each browser with Tabrika, open its extensions page (chrome://extensions, brave://extensions, edge://extensions) and click Remove on Tabrika's card: a browser lets only you remove an extension.",
    `The code folder stays: delete it with  rm -rf "${root}"`,
    'If you added ~/.local/bin to your PATH for Tabrika alone, take that line out of ~/.zprofile.',
  ];
}
