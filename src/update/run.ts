// One update of a Tabrika folder, from its first look to its last step (main.ts runs it, with the lock): it finishes the
// one before when that did not (unfinished.ts), then moves the folder to the newest signed release and sets it up. What
// may take long (the fetch, pnpm) runs while this program goes on, so it keeps its lock written (lock.ts).
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join, win32 } from 'node:path';
import { commandLine, forTerminal, powershellQuoted } from '../../installer/src/checks.ts';
import { gitEnv, INSTALLED_BY } from '../../installer/src/windows.ts';
import type { System } from '../platform/system.ts';
import { declared } from '../version/version.ts';
import type { Held } from './lock.ts';
import { type Pnpm, pnpmForUpdate, runHeld, sweepCopies, type UpdatePnpm } from './pnpm.ts';
import { backToRelease, checkTag, git as gitIn, gitSetup } from './release.ts';
import { clearUnfinished, markUnfinished, readUnfinished, type Unfinished } from './unfinished.ts';
import { type Checkout, chooseRelease, mayReset, OPT_OUT, SIGNERS, skipReason } from './update.ts';

/** The script that sets up a code folder, run by Node. */
const SETUP_SCRIPT = join('scripts', 'setup.ts');

/** A line of the update's log, its commands as this computer's terminal takes them. */
export const stamped = (line: string): string =>
  `${new Date().toISOString()} tabrika update: ${forTerminal(process.platform === 'win32', line)}`;

/** What an update says when the person turned updates off: that nothing was updated, and the lines that allow it. */
export function optedOutLine(home: string, system: System): string {
  const windows = system === 'win32';
  const file = windows ? win32.join(home, OPT_OUT) : join(home, OPT_OUT);
  const allow = windows ? `Remove-Item -LiteralPath ${powershellQuoted(file)}` : `rm "${file}"`;
  return `Tabrika did not update: automatic updates are off. To allow them, run this, then update again:\n  ${allow}\n  ${commandLine(windows, ['update'])}`;
}

type GitAnswer = { ok: boolean; out: string };

export interface UpdateOptions {
  /** The code folder. */
  root: string;
  /** Tabrika's own folder. */
  home: string;
  system: System;
  /** Where the lines go: the log, or the terminal of `tabrika update`. */
  out?: (line: string) => void;
  err?: (line: string) => void;
  /** Fetches main and the release tags; the tests fetch from a repository of their own. */
  fetch?: () => GitAnswer | Promise<GitAnswer>;
  /** The lock it holds (lock.ts). */
  held?: Held;
}

/** How long a fetch may take: a network that stopped answering never holds an update for ever. */
const FETCH_MS = 10 * 60_000;

/** git in the code folder, waited for while this program goes on. */
function gitLater(root: string, args: string[], held: Held | undefined): Promise<GitAnswer> {
  const tools = gitSetup();
  if (typeof tools === 'string') return Promise.resolve({ ok: false, out: tools });
  return new Promise((resolve) => {
    const child = spawn(tools.file, [...tools.always, ...args], {
      cwd: root,
      env: tools.scrub ? gitEnv(process.env) : process.env,
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: FETCH_MS,
      windowsHide: true,
      ...(held === undefined ? {} : { signal: held.signal }),
    });
    const said: Buffer[] = [];
    child.stdout?.on('data', (chunk: Buffer) => said.push(chunk));
    child.stderr?.on('data', (chunk: Buffer) => said.push(chunk));
    child.on('error', (error) => said.push(Buffer.from(error.message)));
    child.on('close', (status) => resolve({ ok: status === 0, out: Buffer.concat(said).toString('utf8').trim() }));
  });
}

/** The folder an update works on. */
class Folder {
  readonly root: string;
  readonly home: string;
  readonly system: System;
  readonly held: Held | undefined;
  private told = false;
  readonly say: (line: string) => void;
  readonly warn: (line: string) => void;

  constructor({ root, home, system, held, out = console.log, err = console.error }: UpdateOptions) {
    this.root = root;
    this.home = home;
    this.system = system;
    this.held = held;
    this.say = (line) => out(stamped(line));
    this.warn = (line) => err(stamped(line));
  }

  git(...args: string[]): GitAnswer {
    return gitIn(this.root, ...args);
  }

  /** Whether the npm installer made this copy (its mark in .git), so nothing in its tree is a person's own work. */
  installerCopy(): boolean {
    return existsSync(join(this.root, '.git', INSTALLED_BY));
  }

  version(): string {
    return declared(readFileSync(join(this.root, 'package.json'), 'utf8'));
  }

  lockHash(): string {
    return createHash('sha256')
      .update(readFileSync(join(this.root, 'pnpm-lock.yaml')))
      .digest('hex');
  }

  checkout(): Checkout {
    const branch = this.git('rev-parse', '--abbrev-ref', 'HEAD').out;
    const upstream = this.git('rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}');
    const changes = this.git('status', '--porcelain').out !== '';
    const ahead = upstream.ok && this.git('rev-list', '--count', '@{u}..HEAD').out !== '0';
    const origin = this.git('remote', 'get-url', 'origin');
    return {
      branch,
      upstream: upstream.ok ? upstream.out : '',
      dirty: changes || ahead,
      origin: origin.ok ? origin.out : '',
      ahead,
    };
  }

  /** Puts the installer's copy, left half moved, back on its own signed release; whether it did. */
  putBack(): boolean {
    const back = backToRelease(this.root, join(this.home, SIGNERS));
    if (back.problem !== undefined) {
      this.warn(`the folder is left half moved: ${back.problem}.`);
      return false;
    }
    this.say(`the folder was left half moved; it is back on ${back.tag}.`);
    return true;
  }

  /** Whether another update took the lock over, as this one looked gone: then it says so, and does nothing more. */
  lost(): boolean {
    if (this.held?.signal.aborted !== true) return false;
    if (!this.told) this.warn('another update took this one over: it goes on from here.');
    this.told = true;
    return true;
  }

  /** The pnpm to run, or undefined (said why). `keep`: the copy the update left unfinished ran. */
  pnpm(keep?: string): UpdatePnpm | undefined {
    const pnpm = pnpmForUpdate(this.root, this.home, {
      say: (line) => this.warn(`${line}.`),
      system: this.system,
      keep,
      held: this.held,
    });
    if (typeof pnpm !== 'string') return pnpm;
    this.warn(`left on ${this.version()}: ${pnpm}.`);
    return undefined;
  }

  /** The packages, when `install` says they may have changed, then the new code's setup; whether both worked. */
  async setUp(pnpm: Pnpm, install: boolean): Promise<boolean> {
    if (install && !(await pnpm(['install', '--frozen-lockfile']))) return false;
    if (this.lost()) return false;
    // Builds the extension and sets up the new code. The relay keeps running while agents work and restarts on the new
    // code once none is connected, or at once when none is, or when it is too old to prove itself to this code; each
    // browser's extension then reloads itself (relay.ts, `restartIfStale`). It runs with this Node, and no pnpm: the
    // person's could fetch another version of itself, a program Windows may not start. Code without that script, older
    // than any an update moves to, has pnpm run it as before.
    const script = join(this.root, SETUP_SCRIPT);
    if (!existsSync(script)) return await pnpm(['run', '--silent', 'setup', '--keep-relay']);
    return await runHeld({ file: process.execPath, prefix: [script] }, ['--keep-relay'], {
      cwd: this.root,
      held: this.held,
      say: (line) => this.warn(`${line}.`),
      name: 'its setup',
    });
  }

  /** Nothing is left to finish: the mark goes first, then the copies of pnpm kept for another try. A mark that will not
   * go costs one more install at the next check, never the update. */
  done(): void {
    try {
      clearUnfinished(this.home);
      sweepCopies(this.home);
    } catch (error) {
      this.warn(`could not remove its mark in ${this.home}: ${(error as Error).message}`);
    }
  }
}

/** Runs one update; its exit status. */
export async function update(options: UpdateOptions): Promise<number> {
  const folder = new Folder(options);
  const { root, home, system } = folder;
  const tools = gitSetup();
  if (typeof tools === 'string') {
    folder.warn(`cannot check a signed release here: ${tools}.`);
    return 1;
  }
  const optedOut = existsSync(join(home, OPT_OUT));
  let state = folder.checkout();
  // An earlier move an antivirus held (Windows): back on its own release first, then this check moves it again.
  if (system === 'win32' && mayReset(state, { installer: folder.installerCopy(), optedOut }) && folder.putBack())
    state = folder.checkout();
  // An update that began is finished even where new ones are turned off. A folder with work of a person's own is theirs:
  // its packages and setup are left to them.
  let left = readUnfinished(home);
  const own = skipReason(state, false);
  if (left !== undefined && own !== undefined) {
    folder.warn(
      `the update to ${left.tag ?? 'a release'} did not finish, and is left to you: ${own}. Run \`pnpm install\` and \`pnpm run setup\` in ${root} to finish it.`,
    );
    folder.done();
    left = undefined;
  }
  const finished = left === undefined || (await finish(folder, left));
  if (folder.lost()) return 1;
  const skip = skipReason(state, optedOut);
  if (skip !== undefined) {
    folder.say(optedOut ? optedOutLine(home, system) : `left as it is: ${skip}.`);
    return finished || !optedOut ? 0 : 1;
  }
  // One that still does not finish is no reason to stay: a newer release may be what mends it.
  // --force: a tag moved on the server replaces the old one here, and is checked like any other
  const fetched = await (options.fetch?.() ??
    gitLater(root, ['fetch', '--quiet', '--force', '--tags', 'origin', 'main'], folder.held));
  if (folder.lost()) return 1;
  if (!fetched.ok) {
    folder.warn(`could not fetch the releases: ${fetched.out}`);
    return 1;
  }
  const from = folder.version();
  const tags = folder.git('tag', '--list', 'v*').out.split('\n').filter(Boolean);
  const head = folder.git('rev-parse', 'HEAD').out;
  const commits = new Map<string, string>();
  const choice = chooseRelease(tags, from, (tag) => {
    const checked = checkTag(root, tag, join(home, SIGNERS), { above: head });
    if (checked.commit !== undefined) commits.set(tag, checked.commit);
    return checked.problem;
  });
  for (const { tag, why } of choice.skipped) folder.warn(`${tag} left aside: ${why}.`);
  if (choice.tag === undefined) {
    folder.say(`${from} is the newest signed release.`);
    return finished ? 0 : 1;
  }
  return move(
    folder,
    { tag: choice.tag, commit: commits.get(choice.tag) ?? '' },
    finished ? undefined : readUnfinished(home),
  );
}

/** Does the packages and the setup of the code in the folder again, for an update that did not finish; whether they
 * worked this time. One more try that failed is counted in its mark. */
async function finish(folder: Folder, left: Unfinished): Promise<boolean> {
  const { home } = folder;
  const tag = left.tag ?? 'a release';
  folder.warn(`the update to ${tag} did not finish: the packages and the setup of ${folder.version()} run again.`);
  const pnpm = folder.pnpm(left.pnpm);
  if (pnpm !== undefined && (await folder.setUp(pnpm.run, true))) {
    folder.done();
    folder.say(`finished: this folder runs ${folder.version()}.`);
    return true;
  }
  if (folder.lost()) return false;
  folder.warn('it did not finish this time either: the next check tries again.');
  try {
    // the copy that ran this try is the one kept with it
    markUnfinished(home, { ...left, pnpm: pnpm?.copy ?? left.pnpm, tries: (left.tries ?? 0) + 1 });
  } catch (error) {
    folder.warn(`could not write in ${home}: ${(error as Error).message}`);
  }
  return false;
}

/** Moves the folder to a release that was checked, and sets it up. `left`: the update before it, still unfinished, whose
 * packages may be half in. */
async function move(
  folder: Folder,
  to: { tag: string; commit: string },
  left: Unfinished | undefined,
): Promise<number> {
  const { root, home, system } = folder;
  const pnpm = folder.pnpm(left?.pnpm);
  if (pnpm === undefined) return 1;
  const mark = { ...to, pnpm: pnpm.copy };
  try {
    markUnfinished(home, mark);
  } catch (error) {
    folder.warn(`left on ${folder.version()}: could not write in ${home}: ${(error as Error).message}`);
    return 1;
  }
  const [from, lock] = [folder.version(), folder.lockHash()];
  // the commit that was checked, never the tag's name again: a tag moved since cannot slip in
  const moved = folder.lost() ? { ok: false, out: '' } : folder.git('merge', '--ff-only', '--quiet', to.commit);
  if (!moved.ok) {
    if (folder.lost()) return 1;
    folder.warn(`main cannot move forward to ${to.tag}: ${moved.out}`);
    // On Windows another program may have held a file (EBUSY, EPERM): the next check tries again from its own release.
    if (system === 'win32' && folder.installerCopy() && folder.checkout().dirty) folder.putBack();
    // nothing of this one was set up: only what the one before left is still to finish
    if (left === undefined) folder.done();
    else markUnfinished(home, left);
    return 1;
  }
  const install = left !== undefined || folder.lockHash() !== lock || !existsSync(join(root, 'node_modules'));
  if (!(await folder.setUp(pnpm.run, install))) {
    if (folder.lost()) return 1;
    folder.warn(`the update to ${to.tag} did not finish: the next check takes it up again.`);
    // on top of one that did not finish either, the count goes on: else a newer release would undo the cap
    markUnfinished(home, { ...mark, tries: (left?.tries ?? 0) + 1 });
    return 1;
  }
  folder.done();
  folder.say(`${from} → ${folder.version()}.`);
  return 0;
}
