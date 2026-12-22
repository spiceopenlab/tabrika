// A whole update against a repository of the test's own: signed releases in a folder beside it, a stand-in for pnpm that
// works, fails or empties node_modules as each case says, and no network. What stops an update half way (its install,
// its setup, the program killed) is taken up again by the next one, with the packages gone too; and the command and the
// update start from a folder that holds no package at all.
import assert from 'node:assert/strict';
import { execFile, spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { pathToFileURL } from 'node:url';
import { INSTALLED_BY } from '../installer/src/windows.ts';
import { proofOf } from '../src/relay/config.ts';
import { HttpMeetingPoint } from '../src/relay/remote.ts';
import { LOCK, LOCK_LONGEST_MS, LOCK_STALE_MS, locked, TAKING, updateRuns } from '../src/update/lock.ts';
import { copiesIn } from '../src/update/pnpm.ts';
import { git, signTag } from '../src/update/release.ts';
import { update } from '../src/update/run.ts';
import {
  checkEvery,
  clearUnfinished,
  markUnfinished,
  readUnfinished,
  UNFINISHED,
  unfinishedLine,
} from '../src/update/unfinished.ts';
import { CHECK_EVERY_MS, OPT_OUT, SIGNERS } from '../src/update/update.ts';
import { freePort, until } from './helpers.ts';

const ROOT = join(import.meta.dirname, '..');
const ORIGIN = 'https://github.com/spiceopenlab/tabrika.git';
const posix = { skip: process.platform === 'win32' ? 'the stand-ins on PATH are shell scripts' : false };

/** The stand-in for pnpm: notes each run in `../ran` with the release it ran for and the mark it found, and in
 * `../watched` whether the lock names it while it runs; it does what the next word of `../plan` says. An install that
 * works puts pnpm back in node_modules. */
const PNPM = {
  'package.json': '{ "name": "pnpm", "version": "10.0.0", "type": "commonjs" }\n',
  'dist/pnpm.cjs': '',
  'bin/pnpm.cjs': `const { appendFileSync, cpSync, existsSync, readFileSync, rmSync, writeFileSync } = require('node:fs');
const { dirname } = require('node:path');
if (process.argv[2] === '--version') return console.log('10.0.0');
const step = process.argv.includes('install') ? 'install' : 'setup';
const plan = readFileSync('../plan', 'utf8').split(' ').filter(Boolean);
const how = plan.shift() ?? 'works';
writeFileSync('../plan', plan.join(' '));
let mark = 'no mark';
try {
  mark = JSON.parse(readFileSync('../home/${UNFINISHED}', 'utf8')).tag ?? 'a broken mark';
} catch (error) {
  if (error.code !== 'ENOENT') mark = 'a broken mark';
}
appendFileSync('../ran', \`\${step} of \${JSON.parse(readFileSync('package.json', 'utf8')).version}, \${mark}: \${how}\\n\`);
if (existsSync('../home/${LOCK}'))
  appendFileSync('../watched', JSON.parse(readFileSync('../home/${LOCK}', 'utf8')).child === process.pid ? 'yes\\n' : 'no\\n');
if (how === 'empties') rmSync('node_modules', { recursive: true, force: true });
if (how === 'kills' || how === 'outlives') process.kill(process.ppid, 'SIGKILL');
if (how === 'outlives' || how === 'waits') setTimeout(() => process.exit(1), how === 'waits' ? 20_000 : 1500);
else if (how !== 'works') process.exit(1);
else if (step === 'install') cpSync(dirname(__dirname), 'node_modules/pnpm', { recursive: true });
`,
};
/** The new code's setup, scripts/setup.ts in a release that carries one: run by Node and no pnpm, it notes its run as
 * the stand-in for pnpm does, with its arguments and whether this Node ran it, and does what the next word of `../plan`
 * says. */
const SETUP = `const { appendFileSync, existsSync, readFileSync, writeFileSync } = require('node:fs');
const plan = readFileSync('../plan', 'utf8').split(' ').filter(Boolean);
const how = plan.shift() ?? 'works';
writeFileSync('../plan', plan.join(' '));
let mark = 'no mark';
try {
  mark = JSON.parse(readFileSync('../home/${UNFINISHED}', 'utf8')).tag ?? 'a broken mark';
} catch (error) {
  if (error.code !== 'ENOENT') mark = 'a broken mark';
}
const node = process.execPath === ${JSON.stringify(process.execPath)} ? 'this node' : process.execPath;
const version = JSON.parse(readFileSync('package.json', 'utf8')).version;
appendFileSync('../ran', \`setup by \${node} of \${version}, \${mark}: \${how} \${process.argv.slice(2).join(' ')}\\n\`);
if (existsSync('../home/${LOCK}'))
  appendFileSync('../watched', JSON.parse(readFileSync('../home/${LOCK}', 'utf8')).child === process.pid ? 'yes\\n' : 'no\\n');
if (how === 'waits') setTimeout(() => process.exit(1), 20_000);
else if (how !== 'works') process.exit(1);
`;
function putPnpm(folder: string): void {
  for (const [path, text] of Object.entries(PNPM)) {
    mkdirSync(dirname(join(folder, path)), { recursive: true });
    writeFileSync(join(folder, path), text);
  }
}

const ok = (result: { ok: boolean; out: string }): void => assert.ok(result.ok, result.out);
const saved = { ...process.env };
let dir = '';
let remote = '';
let author = '';
let signers = '';

/** Publishes a release: its commit on main and its signed tag. The lockfile changes only when `lock` does. */
function publish(version: string, lock = 'one'): void {
  writeFileSync(
    join(author, 'package.json'),
    `{\n  "name": "tabrika",\n  "version": "${version}",\n  "packageManager": "pnpm@10.0.0"\n}\n`,
  );
  writeFileSync(join(author, 'pnpm-lock.yaml'), `${lock}\n`);
  writeFileSync(join(author, '.gitignore'), 'node_modules/\n');
  ok(git(author, 'add', '--all'));
  ok(git(author, 'commit', '--quiet', '-m', `version ${version}`));
  ok(signTag(author, `v${version}`, `Tabrika ${version}`, join(dir, 'release')));
  ok(git(author, 'push', '--quiet', remote, 'main', '--tags'));
}

let folders = 0;
/** An installed copy at the newest release, with its packages in and its keys saved. */
function installed() {
  folders += 1;
  const base = join(dir, `computer-${folders}`);
  const [root, home] = [join(base, 'app'), join(base, 'home')];
  mkdirSync(home, { recursive: true });
  ok(git(base, 'clone', '--quiet', remote, root));
  ok(git(root, 'remote', 'set-url', 'origin', ORIGIN));
  writeFileSync(join(home, SIGNERS), signers);
  writeFileSync(join(base, 'plan'), '');
  putPnpm(join(root, 'node_modules', 'pnpm'));
  const lines: string[] = [];
  const ran = (): string[] =>
    existsSync(join(base, 'ran')) ? readFileSync(join(base, 'ran'), 'utf8').trimEnd().split('\n') : [];
  return {
    base,
    root,
    home,
    /** Runs one update, with its lock, as `system`; the stand-in is told what to do, one word a run. Its status, and
     * what it ran and said. */
    update: async (
      plan = '',
      system: 'darwin' | 'win32' = 'darwin',
    ): Promise<{ status: number; ran: string[]; log: string }> => {
      writeFileSync(join(base, 'plan'), plan);
      const before = ran().length;
      lines.length = 0;
      const line = (text: string): void => void lines.push(text);
      const fetch = () =>
        git(root, 'fetch', '--quiet', '--force', '--tags', remote, '+refs/heads/main:refs/remotes/origin/main');
      const status = await locked(
        home,
        () => assert.fail('another update holds the lock'),
        (held) => update({ root, home, system, out: line, err: line, fetch, held }),
      );
      // each pnpm that ran was named in the lock while it ran
      if (existsSync(join(base, 'watched'))) assert.doesNotMatch(readFileSync(join(base, 'watched'), 'utf8'), /no/);
      return { status, ran: ran().slice(before), log: lines.join('\n') };
    },
    ran,
    version: (): string =>
      (JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as { version: string }).version,
    /** Nothing of an update is left in Tabrika's folder. */
    clean: (): void => {
      assert.equal(readUnfinished(home), undefined);
      assert.deepEqual(copiesIn(home), []);
    },
  };
}

before(() => {
  // the person's own git config (signing on every commit, another signer program) never reaches these repos
  Object.assign(process.env, {
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_AUTHOR_NAME: 'Test',
    GIT_AUTHOR_EMAIL: 'test@example.com',
    GIT_COMMITTER_NAME: 'Test',
    GIT_COMMITTER_EMAIL: 'test@example.com',
  });
  dir = mkdtempSync(join(tmpdir(), 'tabrika-update-test-'));
  const made = spawnSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-C', 'release', '-f', join(dir, 'release')]);
  assert.equal(made.status, 0);
  const [type, key] = readFileSync(join(dir, 'release.pub'), 'utf8').split(' ');
  signers = `release@tabrika namespaces="git" ${type} ${key}\n`;
  remote = join(dir, 'public.git');
  author = join(dir, 'author');
  ok(git(dir, 'init', '--quiet', '--bare', '--initial-branch=main', remote));
  ok(git(dir, 'init', '--quiet', '--initial-branch=main', author));
  publish('1.0.0');
});
after(() => {
  process.env = saved;
  rmSync(dir, { recursive: true, force: true });
});

describe('an update that stops half way', () => {
  it('is marked from before the code moves until its setup worked, and leaves nothing once it did', async () => {
    const computer = installed();
    assert.deepEqual((await computer.update()).ran, [], 'the newest release already');
    computer.clean();
    publish('1.1.0', 'two');
    const { status, ran, log } = await computer.update();
    assert.equal(status, 0, log);
    assert.deepEqual(ran, ['install of 1.1.0, v1.1.0: works', 'setup of 1.1.0, v1.1.0: works']);
    assert.match(log, /tabrika update: 1\.0\.0 → 1\.1\.0\.$/);
    computer.clean();
    assert.ok(!existsSync(join(computer.home, LOCK)));
  });

  it('is taken up again by the next check: the install and the setup, for the code that is there', async () => {
    const computer = installed();
    publish('1.2.0', 'three');
    const failed = await computer.update('fails');
    assert.equal(failed.status, 1);
    assert.deepEqual(failed.ran, ['install of 1.2.0, v1.2.0: fails']);
    assert.match(failed.log, /the update to v1\.2\.0 did not finish: the next check takes it up again\./);
    const commit = git(computer.root, 'rev-parse', 'HEAD').out;
    const [pnpm] = copiesIn(computer.home);
    assert.deepEqual(readUnfinished(computer.home), { tag: 'v1.2.0', commit, pnpm, tries: 1 });
    if (process.platform !== 'win32')
      assert.equal(statSync(join(computer.home, UNFINISHED)).mode & 0o777, 0o600, 'as the files beside it');

    const again = await computer.update();
    assert.equal(again.status, 0, again.log);
    assert.deepEqual(again.ran, ['install of 1.2.0, v1.2.0: works', 'setup of 1.2.0, v1.2.0: works']);
    assert.match(again.log, /the update to v1\.2\.0 did not finish: the packages and the setup of 1\.2\.0 run again\./);
    assert.match(again.log, /finished: this folder runs 1\.2\.0\.\n.*1\.2\.0 is the newest signed release\.$/);
    computer.clean();
    assert.deepEqual((await computer.update()).ran, [], 'and only once');
  });

  it('is taken up again when its install emptied node_modules, pnpm with it, and when its setup failed', async () => {
    const computer = installed();
    publish('1.3.0', 'four');
    assert.equal((await computer.update('empties')).status, 1);
    assert.ok(!existsSync(join(computer.root, 'node_modules')));
    const [copy] = copiesIn(computer.home);
    // twice in a row: the copy that ran is still there, and runs it
    assert.equal((await computer.update('empties')).status, 1);
    assert.deepEqual(copiesIn(computer.home), [copy]);
    assert.ok(!existsSync(join(computer.root, 'node_modules')));
    assert.ok(checkEvery(computer.home) < CHECK_EVERY_MS, 'looked at again sooner');
    const setup = await computer.update('works fails');
    assert.equal(setup.status, 1);
    assert.match(setup.log, /it did not finish this time either: the next check tries again\./);
    assert.equal(readUnfinished(computer.home)?.tries, 3);
    assert.equal(checkEvery(computer.home), CHECK_EVERY_MS, 'after a few tries, at the usual checks only');
    const again = await computer.update();
    assert.equal(again.status, 0, again.log);
    assert.deepEqual(again.ran, ['install of 1.3.0, v1.3.0: works', 'setup of 1.3.0, v1.3.0: works']);
    computer.clean();
  });

  it('counts on the tries of one that did not finish when a newer release does not finish either', async () => {
    const computer = installed();
    publish('1.3.1', 'four, one');
    assert.equal((await computer.update('fails')).status, 1);
    assert.equal((await computer.update('fails')).status, 1);
    assert.equal(readUnfinished(computer.home)?.tries, 2);
    publish('1.3.2', 'four, two');
    const moved = await computer.update('fails fails');
    assert.equal(moved.status, 1, moved.log);
    // the one left is tried first, then the newer release, which writes its own mark before its install runs
    assert.deepEqual(moved.ran, ['install of 1.3.1, v1.3.1: fails', 'install of 1.3.2, v1.3.2: fails']);
    assert.deepEqual([readUnfinished(computer.home)?.tag, readUnfinished(computer.home)?.tries], ['v1.3.2', 4]);
    assert.equal(checkEvery(computer.home), CHECK_EVERY_MS, 'at the usual checks only, newer release or not');
    const again = await computer.update();
    assert.equal(again.status, 0, again.log);
    computer.clean();
  });

  it('keeps the copy of pnpm that ran it until one finished, and runs a new copy only once it answered', async () => {
    const computer = installed();
    const { home, root } = computer;
    publish('1.3.5', 'four and a half');
    assert.equal((await computer.update('fails')).status, 1);
    const [first = ''] = copiesIn(home);
    assert.equal(readUnfinished(home)?.pnpm, first);
    // the next try runs a copy of its own, and keeps the one before it with it
    assert.equal((await computer.update('fails')).status, 1);
    const second = readUnfinished(home)?.pnpm ?? '';
    assert.notEqual(second, first);
    assert.deepEqual(copiesIn(home).sort(), [first, second].sort());
    // the one before that goes only once the next copy answered
    const script = join(root, 'node_modules', 'pnpm', 'bin', 'pnpm.cjs');
    const works = readFileSync(script, 'utf8');
    writeFileSync(script, 'process.exit(3);\n');
    const broken = await computer.update('fails');
    assert.match(broken.log, /its copy of pnpm in .* does not run\./);
    assert.deepEqual(copiesIn(home).sort(), [first, second].sort(), 'nothing went: the new copy does not run');
    assert.equal(readUnfinished(home)?.pnpm, second, 'and the one that ran is the one kept');
    writeFileSync(script, works);
    assert.equal((await computer.update('fails')).status, 1);
    const third = readUnfinished(home)?.pnpm ?? '';
    assert.deepEqual(copiesIn(home).sort(), [second, third].sort());
    assert.equal((await computer.update()).status, 0);
    computer.clean();
  });

  it('is no reason to stay on it: a newer release is moved to, its packages put in though the lockfile is the same', async () => {
    const computer = installed();
    publish('1.4.0', 'five');
    assert.equal((await computer.update('works fails')).status, 1);
    publish('1.5.0', 'five');
    // that install leaves a node_modules, half made: neither it nor the lockfile says one is needed
    const { status, ran, log } = await computer.update('fails');
    assert.equal(status, 0, log);
    assert.deepEqual(ran, [
      'install of 1.4.0, v1.4.0: fails',
      'install of 1.5.0, v1.5.0: works',
      'setup of 1.5.0, v1.5.0: works',
    ]);
    computer.clean();
  });

  it('is not made of a mark that is broken or names another release: that one costs an install, and never an update', async () => {
    for (const [what, put] of [
      ['half a file', (path: string) => writeFileSync(path, '{ "tag": "v1')],
      ['nothing in it', (path: string) => writeFileSync(path, '')],
      ['another shape', (path: string) => writeFileSync(path, '[null]')],
      ['no release', (path: string) => writeFileSync(path, '{ "tag": "v9\\n; x", "commit": 3 }')],
      ['a folder', (path: string) => mkdirSync(join(path, 'x'), { recursive: true })],
      ['another release', (path: string) => writeFileSync(path, '{ "tag": "v9.9.9", "commit": "abc" }')],
      ['a path for its pnpm', (path: string) => writeFileSync(path, '{ "pnpm": "../app/node_modules/pnpm" }')],
    ] as const) {
      const computer = installed();
      const from = computer.version();
      put(join(computer.home, UNFINISHED));
      const next = `1.5.${folders}`;
      publish(next, next);
      // even when that install fails
      const { status, ran, log } = await computer.update(what === 'a folder' ? '' : 'fails');
      assert.equal(status, 0, `${what}: ${log}`);
      assert.ok(ran[0]?.startsWith(`install of ${from}, `), `${what}: ${ran.join('; ')}`);
      assert.equal(computer.version(), next, what);
      computer.clean();
    }
  });

  it('leaves no mark when the code could not move, and gives the one before its own back', async () => {
    const computer = installed();
    publish('1.6.0', 'six');
    const busy = join(computer.root, '.git', 'index.lock');
    writeFileSync(busy, ''); // git refuses to move the tree
    const { status, ran, log } = await computer.update();
    assert.equal(status, 1);
    assert.deepEqual(ran, []);
    assert.match(log, /main cannot move forward to v1\.6\.0/);
    computer.clean();

    markUnfinished(computer.home, { tag: 'v1.5.0', commit: 'abc' });
    assert.equal((await computer.update('fails')).status, 1);
    const left = readUnfinished(computer.home);
    assert.deepEqual([left?.tag, left?.commit, left?.tries], ['v1.5.0', 'abc', 1]);
    rmSync(busy);
    assert.equal((await computer.update()).status, 0);
    computer.clean();
  });

  it('is left to the person in a folder of their own, and finished where updates are off, which take no newer one', async () => {
    const computer = installed();
    publish('1.7.0', 'seven');
    assert.equal((await computer.update('fails')).status, 1);
    publish('1.8.0', 'eight');
    writeFileSync(join(computer.root, 'mine.txt'), "a person's work");
    const own = await computer.update();
    assert.deepEqual([own.status, own.ran], [0, []]);
    assert.match(
      own.log,
      /the update to v1\.7\.0 did not finish, and is left to you: the folder has changes of its own\. Run `pnpm install` and `pnpm run setup` in /,
    );
    assert.match(own.log, /left as it is: the folder has changes of its own/);
    computer.clean(); // no "did not finish" for ever, and no copy
    rmSync(join(computer.root, 'mine.txt'));

    const off = installed();
    publish('1.9.0', 'nine');
    assert.equal((await off.update('fails')).status, 1);
    publish('1.9.1', 'nine and one');
    writeFileSync(join(off.home, OPT_OUT), '');
    assert.equal((await off.update('fails')).status, 1);
    const { status, ran, log } = await off.update();
    assert.equal(status, 0, log);
    assert.deepEqual(ran, ['install of 1.9.0, v1.9.0: works', 'setup of 1.9.0, v1.9.0: works']);
    // it says that nothing was updated, and the line that allows it
    assert.match(log, /did not update: automatic updates are off/);
    assert.ok(log.includes(`"${join(off.home, OPT_OUT)}"`) || log.includes(`'${join(off.home, OPT_OUT)}'`), log);
    off.clean();
  });

  it('never begins with no pnpm to finish it', async () => {
    const computer = installed();
    publish('1.10.0', 'ten');
    const from = computer.version();
    rmSync(join(computer.root, 'node_modules', 'pnpm', 'dist'), { recursive: true }); // half a package
    const PATH = process.env.PATH;
    const bin = join(computer.base, 'bin');
    mkdirSync(bin);
    if (process.platform === 'win32') return;
    for (const tool of ['git', 'ssh-keygen'])
      writeFileSync(join(bin, tool), `#!/bin/sh\nPATH='${PATH}' exec ${tool} "$@"\n`, { mode: 0o755 });
    process.env.PATH = bin;
    try {
      const { status, log } = await computer.update();
      assert.equal(status, 1);
      assert.match(
        log,
        /left on 1\.9\.1: there is no pnpm to update it with: run `npm install --global pnpm@10\.0\.0`/,
      );
    } finally {
      process.env.PATH = PATH;
    }
    assert.equal(computer.version(), from);
    computer.clean();
  });

  it('puts a half moved copy of the installer back on its release on Windows, then moves it', posix, async () => {
    if (process.getuid?.() === 0) return; // root writes in a folder that refuses it
    const computer = installed();
    const { root } = computer;
    writeFileSync(join(root, '.git', INSTALLED_BY), '');
    // the next release changes a file, then one in a folder another program holds
    mkdirSync(join(author, 'held'), { recursive: true });
    writeFileSync(join(author, 'a.txt'), 'one\n');
    writeFileSync(join(author, 'held', 'b.txt'), 'one\n');
    publish('1.11.0', 'eleven');
    assert.equal((await computer.update('', 'win32')).status, 0);
    writeFileSync(join(author, 'a.txt'), 'two\n');
    writeFileSync(join(author, 'held', 'b.txt'), 'two\n');
    publish('1.12.0', 'twelve');
    chmodSync(join(root, 'held'), 0o555);
    try {
      const cut = await computer.update('', 'win32');
      assert.deepEqual([cut.status, cut.ran], [1, []]);
      assert.match(
        cut.log,
        /main cannot move forward to v1\.12\.0: .*\n.*the folder was left half moved; it is back on v1\.11\.0\.$/s,
      );
      assert.equal(git(root, 'status', '--porcelain').out, '');
      computer.clean();
    } finally {
      chmodSync(join(root, 'held'), 0o755);
    }
    // left half moved by an earlier one: on a Mac that is changes of its own, on Windows put back first
    writeFileSync(join(root, 'a.txt'), 'half\n');
    const mac = await computer.update();
    assert.match(mac.log, /left as it is: the folder has changes of its own/);
    const { status, log } = await computer.update('', 'win32');
    assert.equal(status, 0, log);
    assert.match(log, /the folder was left half moved; it is back on v1\.11\.0\.\n.*1\.11\.0 → 1\.12\.0\.$/);
    assert.equal(readFileSync(join(root, 'held', 'b.txt'), 'utf8'), 'two\n');
    computer.clean();
    rmSync(join(author, 'held'), { recursive: true });
    rmSync(join(author, 'a.txt'));
    ok(git(author, 'commit', '--quiet', '--all', '-m', 'no more files'));
  });
});

/** A program that runs one update with its lock, as `tabrika update` does, against the test's own repository. */
function updateProgram(root: string, home: string): [string, string[]] {
  const from = (path: string): string => JSON.stringify(pathToFileURL(join(ROOT, path)).href);
  const refs = "'+refs/heads/main:refs/remotes/origin/main'";
  const script = `
    const { locked } = await import(${from('src/update/lock.ts')});
    const { update } = await import(${from('src/update/run.ts')});
    const { git } = await import(${from('src/update/release.ts')});
    const [root, home, remote] = process.argv.slice(1);
    const fetch = () => git(root, 'fetch', '--quiet', '--force', '--tags', remote, ${refs});
    process.exitCode = await locked(home, () => 9, (held) => update({ root, home, system: 'darwin', fetch, held }));
  `;
  return [process.execPath, ['--input-type=module', '--eval', script, root, home, remote]];
}

describe('an update that was killed', () => {
  it('is taken up again at once: its lock holds no one off', async () => {
    const computer = installed();
    publish('1.13.0', 'thirteen');
    const { root, home, base } = computer;
    writeFileSync(join(base, 'plan'), 'kills');
    const [node, args] = updateProgram(root, home);
    const killed = spawnSync(node, args); // it waits for its pnpm too, which has the same output
    assert.equal(killed.signal, 'SIGKILL', String(killed.stderr));
    assert.ok(existsSync(join(home, LOCK)), 'it left its lock');
    assert.equal(readUnfinished(home)?.tag, 'v1.13.0');
    assert.equal(computer.version(), '1.13.0');
    // its pnpm has ended, but the system may not have taken it off its list yet: a moment, never a lock's wait
    await until(() => !updateRuns(home), 'its pnpm to be gone', 2_000);
    const { status, ran } = await computer.update();
    assert.equal(status, 0);
    assert.deepEqual(ran, ['install of 1.13.0, v1.13.0: works', 'setup of 1.13.0, v1.13.0: works']);
    computer.clean();
    assert.ok(!existsSync(join(home, LOCK)));
  });

  it('holds the next one off while its pnpm still runs', posix, async () => {
    const computer = installed();
    publish('1.14.0', 'fourteen');
    const { root, home, base } = computer;
    writeFileSync(join(base, 'plan'), 'outlives');
    const [node, args] = updateProgram(root, home);
    const program = spawn(node, args, { stdio: 'ignore' });
    const [, signal] = (await once(program, 'exit')) as [number | null, string | null];
    assert.equal(signal, 'SIGKILL');
    assert.ok(updateRuns(home), 'its pnpm writes node_modules still');
    assert.equal(
      await locked(
        home,
        () => 9,
        async () => 0,
      ),
      9,
    );
    await until(() => !updateRuns(home), 'its pnpm to end', 10_000);
    const { status, ran } = await computer.update();
    assert.equal(status, 0);
    assert.deepEqual(ran, ['install of 1.14.0, v1.14.0: works', 'setup of 1.14.0, v1.14.0: works']);
    computer.clean();
  });

  it('stops, with its pnpm, when another took its lock over as it looked gone, and leaves that one its lock', async () => {
    const computer = installed();
    publish('1.15.0', 'fifteen');
    const { root, home, base } = computer;
    writeFileSync(join(base, 'plan'), 'waits');
    const lines: string[] = [];
    const line = (text: string): void => void lines.push(text);
    const fetch = () =>
      git(root, 'fetch', '--quiet', '--force', '--tags', remote, '+refs/heads/main:refs/remotes/origin/main');
    const started = Date.now();
    const running = locked(
      home,
      () => 9,
      (held) => update({ root, home, system: 'darwin', out: line, err: line, fetch, held }),
      20,
    );
    const lock = join(home, LOCK);
    const child = (): number | undefined => {
      try {
        return (JSON.parse(readFileSync(lock, 'utf8')) as { child?: number }).child;
      } catch {
        return undefined; // not made yet
      }
    };
    const pnpm = await until(child, 'its pnpm', 10_000);
    await until(() => computer.ran().at(-1)?.endsWith(': waits'), 'its pnpm to be at work', 10_000);
    const other = JSON.stringify({
      id: 'another',
      pid: process.pid,
      beat: Number(process.hrtime.bigint() / 1_000_000n),
    });
    rmSync(lock);
    writeFileSync(lock, other);
    assert.equal(await running, 1);
    assert.ok(Date.now() - started < 15_000, 'its pnpm did not run to its end');
    assert.throws(() => process.kill(pnpm, 0), /ESRCH/);
    assert.match(lines.join('\n'), /another update took this one over: it goes on from here\.$/);
    assert.equal(readFileSync(lock, 'utf8'), other);
    assert.deepEqual(computer.ran().slice(-1), ['install of 1.15.0, v1.15.0: waits']);
    const left = readUnfinished(home);
    assert.deepEqual([left?.tag, left?.tries], ['v1.15.0', 0], "its mark is the other one's to finish");
    rmSync(lock);
    assert.equal((await computer.update()).status, 0);
    computer.clean();
  });
});

describe("the new code's setup", () => {
  it('runs with this Node and no pnpm, once its packages are in, and is taken up again when it failed', async () => {
    const computer = installed();
    mkdirSync(join(author, 'scripts'));
    writeFileSync(join(author, 'scripts', 'setup.ts'), SETUP);
    publish('1.16.0', 'sixteen');
    const moved = await computer.update('works fails');
    assert.equal(moved.status, 1, moved.log);
    assert.deepEqual(moved.ran, [
      'install of 1.16.0, v1.16.0: works',
      'setup by this node of 1.16.0, v1.16.0: fails --keep-relay',
    ]);
    assert.match(moved.log, /the update to v1\.16\.0 did not finish: the next check takes it up again\./);
    const again = await computer.update();
    assert.equal(again.status, 0, again.log);
    assert.deepEqual(again.ran, [
      'install of 1.16.0, v1.16.0: works',
      'setup by this node of 1.16.0, v1.16.0: works --keep-relay',
    ]);
    computer.clean();
    // the lockfile is the same: no install, and no pnpm
    publish('1.17.0', 'sixteen');
    const setUp = await computer.update();
    assert.equal(setUp.status, 0, setUp.log);
    assert.deepEqual(setUp.ran, ['setup by this node of 1.17.0, v1.17.0: works --keep-relay']);
    computer.clean();
  });

  it('stops when another update took its lock over as it looked gone', async () => {
    const computer = installed();
    publish('1.18.0', 'eighteen');
    const { root, home, base } = computer;
    writeFileSync(join(base, 'plan'), 'works waits');
    const lines: string[] = [];
    const line = (text: string): void => void lines.push(text);
    const fetch = () =>
      git(root, 'fetch', '--quiet', '--force', '--tags', remote, '+refs/heads/main:refs/remotes/origin/main');
    const running = locked(
      home,
      () => 9,
      (held) => update({ root, home, system: 'darwin', out: line, err: line, fetch, held }),
      20,
    );
    const lock = join(home, LOCK);
    await until(() => computer.ran().at(-1)?.endsWith(': waits --keep-relay'), 'its setup to be at work', 10_000);
    const setup = (JSON.parse(readFileSync(lock, 'utf8')) as { child?: number }).child;
    assert.ok(setup !== undefined, 'the lock names its setup');
    const other = JSON.stringify({
      id: 'another',
      pid: process.pid,
      beat: Number(process.hrtime.bigint() / 1_000_000n),
    });
    rmSync(lock);
    writeFileSync(lock, other);
    assert.equal(await running, 1);
    assert.throws(() => process.kill(setup, 0), /ESRCH/);
    assert.match(lines.join('\n'), /another update took this one over: it goes on from here\.$/);
    assert.equal(readFileSync(lock, 'utf8'), other);
    rmSync(lock);
    assert.equal((await computer.update()).status, 0);
    computer.clean();
    rmSync(join(author, 'scripts'), { recursive: true });
    ok(git(author, 'commit', '--quiet', '--all', '-m', 'no setup script'));
  });
});

describe('the lock of an update', () => {
  const now = (): number => Number(process.hrtime.bigint() / 1_000_000n);
  const GONE = 99_999_999;
  const home = (): string => mkdtempSync(join(dir, 'lock-'));
  /** Whether an update starts, or waits for the one the lock names. */
  const ask = async (folder: string): Promise<string> => {
    let who = 'busy';
    await locked(
      folder,
      () => 0,
      async () => {
        who = 'runs';
        const holder = JSON.parse(readFileSync(join(folder, LOCK), 'utf8')) as { pid: number; id: string };
        assert.equal(holder.pid, process.pid);
        assert.ok(updateRuns(folder));
        return 0;
      },
    );
    return who;
  };

  it('holds while its program or its pnpm runs, for as long as an install takes, and never for longer than any update', async () => {
    const folder = home();
    const lock = join(folder, LOCK);
    assert.ok(!updateRuns(folder));
    assert.equal(await ask(folder), 'runs');
    assert.deepEqual(readdirSync(folder), []);
    const hour = 60 * 60_000;
    const old = new Date(Date.now() - LOCK_STALE_MS - 1000);
    for (const [what, holder, aged, who] of [
      ['its program runs', { pid: process.ppid, beat: now() }, false, 'busy'],
      ['an install of an hour, not written since', { pid: process.ppid, beat: now() - hour }, false, 'busy'],
      ['its program was killed, its pnpm runs', { pid: GONE, child: process.ppid, beat: now() - hour }, false, 'busy'],
      ['written just now, and both gone', { pid: GONE, child: GONE, beat: now() }, false, 'runs'],
      [
        'a number that runs, not written for longer than any update',
        { pid: process.ppid, beat: now() - LOCK_LONGEST_MS - 1000 },
        false,
        'runs',
      ],
      ['written before the computer started again', { pid: process.ppid, beat: now() + hour }, false, 'runs'],
      ['nothing in it, made now', undefined, false, 'busy'],
      ['nothing in it, long ago', undefined, true, 'runs'],
    ] as const) {
      writeFileSync(lock, holder === undefined ? '' : JSON.stringify({ id: 'other', ...holder }));
      if (aged) utimesSync(lock, old, old);
      assert.equal(updateRuns(folder), who === 'busy', what);
      assert.equal(await ask(folder), who, what);
      rmSync(lock, { force: true });
    }
  });

  it('is written again while it runs, with the pnpm it runs, and taken away by its own update only', async () => {
    const folder = home();
    const lock = join(folder, LOCK);
    const read = () => JSON.parse(readFileSync(lock, 'utf8')) as { id: string; beat: number; child?: number };
    const status = await locked(
      folder,
      () => 9,
      async (held) => {
        const first = read();
        await new Promise((resolve) => setTimeout(resolve, 100));
        assert.ok(read().beat > first.beat, 'written again');
        held.child(4242);
        assert.equal(read().child, 4242);
        held.child(undefined);
        assert.equal(read().child, undefined);
        assert.ok(!held.signal.aborted);
        // another update took it over
        rmSync(lock);
        writeFileSync(lock, JSON.stringify({ ...first, id: 'other' }));
        await until(() => held.signal.aborted, 'it to see so');
        return 3;
      },
      20,
    );
    assert.equal(status, 3);
    assert.equal(read().id, 'other');
  });

  it('is taken over by one update at a time, and what 0.22.0 left of one it took over goes', async () => {
    const folder = home();
    const [lock, taking] = [join(folder, LOCK), join(folder, TAKING)];
    const dead = JSON.stringify({ id: 'dead', pid: GONE, beat: now() });
    writeFileSync(lock, dead);
    writeFileSync(taking, '');
    assert.equal(await ask(folder), 'busy', 'another takes it over now');
    assert.equal(readFileSync(lock, 'utf8'), dead);
    const old = new Date(Date.now() - 20 * 60_000);
    utimesSync(taking, old, old); // that one died while it did
    assert.equal(await ask(folder), 'busy');
    assert.ok(!existsSync(taking));
    for (const name of ['update.lock.123', 'update.lock.456']) writeFileSync(join(folder, name), '');
    utimesSync(join(folder, 'update.lock.123'), old, old);
    assert.equal(await ask(folder), 'runs');
    assert.deepEqual(readdirSync(folder), ['update.lock.456'], 'one being taken over this very moment stays');
  });
});

describe('what the command says of an update that did not finish', () => {
  it('names it and what to do, or that it is being finished, and looks again sooner', () => {
    const home = mkdtempSync(join(dir, 'home-'));
    assert.equal(unfinishedLine(home), undefined);
    assert.equal(checkEvery(home), CHECK_EVERY_MS);
    markUnfinished(home, { tag: 'v2.0.0', commit: 'abc' });
    assert.equal(
      unfinishedLine(home),
      'tabrika: the update to v2.0.0 did not finish: run `tabrika update` to finish it now, or Tabrika takes it up again by itself.',
    );
    assert.ok(checkEvery(home) < 60 * 60_000 && checkEvery(home) > LOCK_STALE_MS);
    writeFileSync(
      join(home, LOCK),
      JSON.stringify({ id: 'x', pid: process.ppid, beat: Number(process.hrtime.bigint() / 1_000_000n) }),
    );
    assert.match(unfinishedLine(home) ?? '', /the update to v2\.0\.0 is being finished now: try again in a minute/);
    rmSync(join(home, LOCK));
    writeFileSync(join(home, UNFINISHED), 'x');
    assert.match(unfinishedLine(home) ?? '', /^tabrika: an update did not finish: run/);
    // what it names of its pnpm is a name of Tabrika's folder, never a path
    for (const pnpm of ['../app/node_modules/pnpm', '/tmp/x', 'update-pnpm-..', 'update-pnpm-a1B2c3/..']) {
      writeFileSync(join(home, UNFINISHED), JSON.stringify({ tag: 'v2.0.0', commit: 'abc', pnpm, tries: 1.5 }));
      assert.deepEqual(readUnfinished(home), { tag: 'v2.0.0', commit: 'abc' }, pnpm);
    }
    markUnfinished(home, { tag: 'v2.0.0', commit: 'abc', pnpm: 'update-pnpm-a1B2c3', tries: 2 });
    assert.deepEqual(readUnfinished(home), { tag: 'v2.0.0', commit: 'abc', pnpm: 'update-pnpm-a1B2c3', tries: 2 });
    assert.ok(checkEvery(home) < CHECK_EVERY_MS);
    markUnfinished(home, { tag: 'v2.0.0', commit: 'abc', tries: 3 });
    assert.equal(checkEvery(home), CHECK_EVERY_MS, 'after a few tries, at the usual checks only');
    clearUnfinished(home);
    assert.equal(unfinishedLine(home), undefined);
  });
});

describe('a folder with no package at all', () => {
  /** This repository's code alone, as a checkout of main whose packages are gone, with an update left unfinished and
   * the copy of pnpm it kept. `git fetch` fails, so nothing leaves the computer; `launchctl`, `claude` and `codex` are
   * stand-ins. */
  async function bare() {
    const base = mkdtempSync(join(dir, 'bare-'));
    const [root, home, bin] = [join(base, 'app'), join(base, 'home'), join(base, 'bin')];
    for (const path of ['src', 'installer', 'extension/src', 'package.json', 'pnpm-lock.yaml', 'release-signers.txt'])
      cpSync(join(ROOT, path), join(root, path), { recursive: true, filter: (from) => !from.includes('node_modules') });
    writeFileSync(join(root, '.gitignore'), 'node_modules/\n');
    ok(git(base, 'init', '--quiet', '--initial-branch=main', root));
    ok(git(root, 'add', '--all'));
    ok(git(root, 'commit', '--quiet', '-m', 'a release'));
    ok(git(root, 'remote', 'add', 'origin', ORIGIN));
    ok(git(root, 'update-ref', 'refs/remotes/origin/main', 'HEAD'));
    ok(git(root, 'branch', '--quiet', '--set-upstream-to=origin/main'));
    for (const folder of [home, bin, join(base, 'Library', 'Logs')]) mkdirSync(folder, { recursive: true });
    writeFileSync(join(home, SIGNERS), signers);
    writeFileSync(join(base, 'plan'), '');
    putPnpm(join(home, 'update-pnpm-a1B2c3'));
    markUnfinished(home, { tag: 'v7.7.7', commit: 'abc' });
    const PATH = process.env.PATH;
    writeFileSync(
      join(bin, 'git'),
      `#!/bin/sh\n[ "$1" = fetch ] && { echo no network >&2; exit 1; }\nPATH='${PATH}' exec git "$@"\n`,
    );
    // and the agents' programs, so an uninstall asks none of the person's own
    for (const name of ['launchctl', 'claude', 'codex']) writeFileSync(join(bin, name), '#!/bin/sh\nexit 0\n');
    for (const name of ['git', 'launchctl', 'claude', 'codex']) chmodSync(join(bin, name), 0o755);
    const port = await freePort();
    const env = {
      ...process.env,
      PATH: `${bin}:${PATH}`,
      HOME: base,
      TABRIKA_HOME: home,
      TABRIKA_PORT: String(port),
    };
    const run = (...args: string[]) =>
      new Promise<{ code: unknown; stdout: string; stderr: string }>((resolve) => {
        execFile(
          process.execPath,
          args,
          { cwd: root, env, encoding: 'utf8', timeout: 60_000 },
          (error, stdout, stderr) => resolve({ code: error?.code ?? 0, stdout, stderr }),
        );
      });
    return { root, home, port, run, ran: () => readFileSync(join(base, 'ran'), 'utf8').trimEnd().split('\n') };
  }

  it('is finished by an update, which loads none', posix, async () => {
    const { root, home, run, ran } = await bare();
    assert.ok(!existsSync(join(root, 'node_modules')));
    const { code, stdout, stderr } = await run('src/update/main.ts');
    assert.equal(code, 1, stderr);
    assert.match(stdout, /tabrika update: finished: this folder runs /);
    assert.match(stderr, /could not fetch the releases: no network/, 'it went on to look for a newer one');
    assert.equal(ran().length, 2);
    assert.match(ran().join('\n'), /^install of .*, v7\.7\.7: works\nsetup of .*, v7\.7\.7: works$/);
    assert.equal(readUnfinished(home), undefined);
    assert.ok(existsSync(join(root, 'node_modules', 'pnpm', 'package.json')));
  });

  it('runs the command, which says so and starts that update in the background sooner than usual', posix, async () => {
    const { home, run, ran } = await bare();
    const version = await run('src/cli/main.ts', 'version');
    assert.equal(version.code, 0, version.stderr);
    assert.match(version.stderr, /^tabrika: the update to v7\.7\.7 did not finish: run `tabrika update`/);
    // the last check was 25 minutes ago: too soon for another, but for the one left unfinished
    const last = new Date(Date.now() - 25 * 60_000);
    writeFileSync(join(home, 'update-checked'), '');
    utimesSync(join(home, 'update-checked'), last, last);
    const command = await run('src/cli/main.ts', 'open', 'https://example.com');
    assert.equal(command.code, 4, command.stderr);
    assert.match(command.stderr, /^tabrika: the (update to v7\.7\.7|relay is not running)/);
    await until(
      () => !existsSync(join(home, UNFINISHED)) && !existsSync(join(home, LOCK)),
      'the update to finish',
      20_000,
    );
    assert.match(ran().join('\n'), /^install of .*: works\nsetup of .*: works$/);
  });

  it(
    'says so in `tabrika status`, with the relay running and with it down, and to a command it stops',
    posix,
    async () => {
      const { home, port, run } = await bare();
      writeFileSync(join(home, 'update-checked'), ''); // just now: no update starts in the background
      for (const args of [['status'], ['open', 'https://example.com']]) {
        const { code, stderr } = await run('src/cli/main.ts', ...args);
        assert.equal(code, 4, stderr);
        assert.match(stderr, /^tabrika: the update to v7\.7\.7 did not finish: run `tabrika update`.*\n$/, args[0]);
      }
      // a relay proves it holds the token before the command talks to it
      const token = Buffer.from(readFileSync(join(home, 'token'), 'utf8').trim());
      const relay = createServer(({ url = '' }, response) => {
        const nonce = /^\/proof\/(\w+)$/.exec(url)?.[1];
        response.end(JSON.stringify(nonce ? { proof: proofOf(token, nonce) } : { relay: '0.22.1', browsers: [] }));
      });
      relay.listen(port, '127.0.0.1');
      await once(relay, 'listening');
      try {
        const { code, stderr } = await run('src/cli/main.ts', 'status');
        assert.equal(code, 3, stderr);
        assert.match(stderr, /^tabrika: the update to v7\.7\.7 did not finish: .*\ntabrika: no browser/);
        clearUnfinished(home);
        assert.doesNotMatch((await run('src/cli/main.ts', 'status')).stderr, /did not finish/);
      } finally {
        relay.close();
      }
    },
  );

  it('is not taken away while an update runs, which would set it up again', posix, async () => {
    const { home, run } = await bare();
    const beat = Number(process.hrtime.bigint() / 1_000_000n);
    writeFileSync(join(home, LOCK), JSON.stringify({ id: 'x', pid: process.pid, beat }));
    const { code, stderr } = await run('src/cli/main.ts', 'uninstall', '--yes');
    assert.equal(code, 3, stderr);
    assert.equal(
      stderr,
      'tabrika: an update runs now. Run `tabrika uninstall --yes` again once it is done, in a few minutes.\n',
    );
    assert.ok(existsSync(join(home, UNFINISHED)) && existsSync(join(home, SIGNERS)), 'nothing was taken away');
  });

  it('still reaches a meeting point once the packages are there', async () => {
    const at = new HttpMeetingPoint(`127.0.0.1:${await freePort()}`);
    await assert.rejects(at.control('id', 'secret'), /the meeting point 127\.0\.0\.1:\d+: .*ECONNREFUSED/);
  });
});
