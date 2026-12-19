// Brings this folder to the newest signed release now (see update.ts): `tabrika update`, and the CLI's background check.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { closeSync, existsSync, openSync, readFileSync, renameSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { INSTALLED_BY } from '../../installer/src/windows.ts';
import { cachedCommand, pathOf, readTools } from '../platform/command.ts';
import { homeFor, systemOf } from '../platform/system.ts';
import { declared } from '../version/version.ts';
import { backToRelease, checkTag, git as gitIn, gitSetup } from './release.ts';
import { type Checkout, chooseRelease, mayReset, OPT_OUT, SIGNERS, skipReason } from './update.ts';

const root = join(import.meta.dirname, '../..');
const stamp = () => new Date().toISOString();
const SYSTEM = systemOf();
/** Tabrika's own folder: ~/.tabrika on macOS, %LOCALAPPDATA%\Tabrika on Windows, or TABRIKA_HOME. */
const homeOf = () => homeFor(SYSTEM, process.env);

const git = (...args: string[]) => gitIn(root, ...args);

/** Runs pnpm: by its name on macOS; on Windows by the path setup saved, or else found on PATH; never through a shell. */
function pnpm(args: string[]): boolean {
  const saved = SYSTEM === 'win32' ? readTools(homeOf()) : {};
  const { command } = cachedCommand('pnpm', saved, {
    system: SYSTEM,
    path: pathOf(process.env),
    node: process.execPath,
  });
  if (typeof command === 'string') {
    console.error(`${stamp()} ${command.replace(/^tabrika: /, 'tabrika update: ')}.`);
    return false;
  }
  return (
    spawnSync(command.file, [...command.prefix, ...args], { cwd: root, stdio: 'inherit', windowsHide: true }).status ===
    0
  );
}

/** Whether the npm installer made this copy (its mark in .git), so nothing in its tree is a person's own work. */
const installerCopy = () => existsSync(join(root, '.git', INSTALLED_BY));

/** Puts the installer's copy, left half moved, back on its own signed release; whether it did. */
function putBack(): boolean {
  const back = backToRelease(root, join(homeOf(), SIGNERS));
  if (back.problem !== undefined) {
    console.error(`${stamp()} tabrika update: the folder is left half moved: ${back.problem}.`);
    return false;
  }
  console.log(`${stamp()} tabrika update: the folder was left half moved; it is back on ${back.tag}.`);
  return true;
}

const version = () => declared(readFileSync(join(root, 'package.json'), 'utf8'));
const lockHash = () =>
  createHash('sha256')
    .update(readFileSync(join(root, 'pnpm-lock.yaml')))
    .digest('hex');

function checkout(): Checkout {
  const branch = git('rev-parse', '--abbrev-ref', 'HEAD').out;
  const upstream = git('rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}');
  const changes = git('status', '--porcelain').out !== '';
  const ahead = upstream.ok && git('rev-list', '--count', '@{u}..HEAD').out !== '0';
  const origin = git('remote', 'get-url', 'origin');
  return {
    branch,
    upstream: upstream.ok ? upstream.out : '',
    dirty: changes || ahead,
    origin: origin.ok ? origin.out : '',
    ahead,
  };
}

function update(): number {
  const tools = gitSetup();
  if (typeof tools === 'string') {
    console.error(`${stamp()} tabrika update: cannot check a signed release here: ${tools}.`);
    return 1;
  }
  const optedOut = existsSync(join(homeOf(), OPT_OUT));
  let state = checkout();
  // An earlier move an antivirus held (Windows): back on its own release first, then this check moves it again.
  if (SYSTEM === 'win32' && mayReset(state, { installer: installerCopy(), optedOut }) && putBack()) state = checkout();
  const skip = skipReason(state, optedOut);
  if (skip !== undefined) {
    console.log(`${stamp()} tabrika update: left as it is: ${skip}.`);
    return 0;
  }
  // --force: a tag moved on the server replaces the old one here, and is checked like any other
  const fetched = git('fetch', '--quiet', '--force', '--tags', 'origin', 'main');
  if (!fetched.ok) {
    console.error(`${stamp()} tabrika update: could not fetch the releases: ${fetched.out}`);
    return 1;
  }
  const [from, lock] = [version(), lockHash()];
  const tags = git('tag', '--list', 'v*').out.split('\n').filter(Boolean);
  const head = git('rev-parse', 'HEAD').out;
  const commits = new Map<string, string>();
  const choice = chooseRelease(tags, from, (tag) => {
    const checked = checkTag(root, tag, join(homeOf(), SIGNERS), { above: head });
    if (checked.commit !== undefined) commits.set(tag, checked.commit);
    return checked.problem;
  });
  for (const { tag, why } of choice.skipped) console.error(`${stamp()} tabrika update: ${tag} left aside: ${why}.`);
  if (choice.tag === undefined) {
    console.log(`${stamp()} tabrika update: ${from} is the newest signed release.`);
    return 0;
  }
  // the commit that was checked, never the tag's name again: a tag moved since cannot slip in
  const moved = git('merge', '--ff-only', '--quiet', commits.get(choice.tag) ?? '');
  if (!moved.ok) {
    console.error(`${stamp()} tabrika update: main cannot move forward to ${choice.tag}: ${moved.out}`);
    // On Windows another program may have held a file (EBUSY, EPERM): the next check tries again from its own release.
    if (SYSTEM === 'win32' && installerCopy() && checkout().dirty) putBack();
    return 1;
  }
  if (lockHash() !== lock || !existsSync(join(root, 'node_modules'))) {
    if (!pnpm(['install', '--frozen-lockfile'])) return 1;
  }
  // Builds the extension and sets up the new code. The relay keeps running while agents work and restarts on the new
  // code once none is connected, or at once when none is, or when it is too old to prove itself to this code; each
  // browser's extension then reloads itself (relay.ts, `restartIfStale`).
  if (!pnpm(['run', '--silent', 'setup', '--keep-relay'])) return 1;
  console.log(`${stamp()} tabrika update: ${from} → ${version()}.`);
  return 0;
}

/** One update at a time: an agent's background check and `tabrika update` never install or set up side by side. A
 * lock older than LOCK_STALE_MS is from an update that died, and is taken over. */
const LOCK_STALE_MS = 15 * 60_000;

/** The lock, or undefined while another update holds it. A lock left by an update that died is taken over by one
 * process only: the one whose rename moves it aside. */
function take(lock: string): number | undefined {
  try {
    return openSync(lock, 'wx', 0o600);
  } catch {
    const stale = (path: string) =>
      Date.now() - (statSync(path, { throwIfNoEntry: false })?.mtimeMs ?? Date.now()) > LOCK_STALE_MS;
    if (!stale(lock)) return undefined;
    const aside = `${lock}.${process.pid}`;
    try {
      renameSync(lock, aside);
    } catch {
      return undefined; // another update took it over first
    }
    // What was moved aside may be a lock taken over just now by another update: then it stays that update's.
    if (!stale(aside)) {
      renameSync(aside, lock);
      return undefined;
    }
    rmSync(aside, { force: true });
    try {
      return openSync(lock, 'wx', 0o600);
    } catch {
      return undefined;
    }
  }
}

function locked(run: () => number): number {
  const lock = join(homeOf(), 'update.lock');
  const held = take(lock);
  if (held === undefined) {
    console.log(`${stamp()} tabrika update: another update is running.`);
    return 0;
  }
  try {
    return run();
  } finally {
    closeSync(held);
    rmSync(lock, { force: true });
  }
}

process.exitCode = locked(update);
