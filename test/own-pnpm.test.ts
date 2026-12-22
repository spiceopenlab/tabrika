// Tabrika's own pnpm: the one of its packages, run by this Node, by an install and an update; and an update that
// changes it, whose install removes the very pnpm that a plain run would be running. Setup runs no pnpm at all.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  constants,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { after, describe, it } from 'node:test';
import { ownPnpmEnv } from '../installer/src/release.ts';
import { setup } from '../src/cli/install.ts';
import { ownPnpm, pnpmAt, pnpmFolder, toolsKept } from '../src/platform/pnpm.ts';
import { copiesIn, type Pnpm, pnpmForUpdate, sweepCopies, type UpdatePnpm } from '../src/update/pnpm.ts';
import { pnpmVersion } from '../src/version/version.ts';

const ROOT = join(import.meta.dirname, '..');
const WANTED = pnpmVersion(readFileSync(join(ROOT, 'package.json'), 'utf8'));

const folders: string[] = [];
after(() => {
  for (const folder of folders) rmSync(folder, { recursive: true, force: true });
});
const newFolder = (): string => {
  const folder = mkdtempSync(join(tmpdir(), 'tabrika-pnpm-'));
  folders.push(folder);
  return folder;
};

/** A stand-in for pnpm, which reads its files as pnpm does: its worker only once an install has begun. Its `install`
 * takes the code folder's `node_modules` away and puts version `next` there; each run is noted in `ran`. */
const PNPM = (version: string, next: string): Record<string, string> => ({
  'package.json': `{ "name": "pnpm", "version": "${version}", "type": "commonjs" }\n`,
  'bin/pnpm.cjs': "require('../dist/pnpm.cjs');\n",
  'dist/pnpm.cjs': `const { appendFileSync, mkdirSync, rmSync, writeFileSync } = require('node:fs');
const args = process.argv.slice(2);
if (args[0] === '--version') return console.log('${version}');
const note = (line) => appendFileSync('ran', \`${version} \${line}\\n\`);
if (args.includes('install')) {
  rmSync('node_modules', { recursive: true, force: true });
  require('./worker.cjs');
  for (const folder of ['bin', 'dist']) mkdirSync(\`node_modules/pnpm/\${folder}\`, { recursive: true });
  writeFileSync('node_modules/pnpm/package.json', '{ "name": "pnpm", "version": "${next}" }');
  writeFileSync('node_modules/pnpm/dist/pnpm.cjs', '');
  writeFileSync('node_modules/pnpm/bin/pnpm.cjs', "if (process.argv[2] === '--version') console.log('${next}'); else require('node:fs').appendFileSync('ran', '${next} ' + process.argv.slice(2).join(' ') + '\\\\n');\\n");
}
note(args.join(' '));
note(\`switches: \${process.env.npm_config_manage_package_manager_versions}, node of scripts: \${process.env.npm_config_scripts_prepend_node_path}\`);
`,
  'dist/worker.cjs': 'module.exports = {};\n',
});

const names = (root: string, version: string): void =>
  writeFileSync(join(root, 'package.json'), `{ "name": "tabrika", "packageManager": "pnpm@${version}" }\n`);

/** A code folder with its own pnpm, laid out as pnpm lays a package: `node_modules/pnpm` is a link into `.pnpm`. */
function codeFolder(version: string, next = version): { root: string; home: string; ran: () => string[] } {
  const base = newFolder();
  const [root, home] = [join(base, 'app'), join(base, 'home')];
  const real = join(root, 'node_modules', '.pnpm', `pnpm@${version}`, 'node_modules', 'pnpm');
  for (const [path, text] of Object.entries(PNPM(version, next))) {
    mkdirSync(dirname(join(real, path)), { recursive: true });
    writeFileSync(join(real, path), text);
  }
  symlinkSync(real, join(root, 'node_modules', 'pnpm'), 'junction');
  names(root, version);
  mkdirSync(home);
  return { root, home, ran: () => readFileSync(join(root, 'ran'), 'utf8').trimEnd().split('\n') };
}

/** What an update runs once its folder moved: the packages, then the new code's setup. */
const update = async (pnpm: Pnpm): Promise<number> =>
  (await pnpm(['install', '--frozen-lockfile'])) && (await pnpm(['run', '--silent', 'setup', '--keep-relay'])) ? 0 : 1;
/** Runs `test` with another PATH. */
function withPath(path: string, test: () => void): void {
  const saved = process.env.PATH;
  process.env.PATH = path;
  try {
    test();
  } finally {
    process.env.PATH = saved;
  }
}
const quiet = { say: (line: string): void => assert.fail(line) };
const found = (root: string, home: string, keep?: string): UpdatePnpm => {
  const pnpm = pnpmForUpdate(root, home, { ...quiet, keep });
  assert.ok(typeof pnpm !== 'string', String(pnpm));
  return pnpm;
};

describe("Tabrika's own pnpm", () => {
  it('is the version packageManager names, a script this Node runs', () => {
    const own = ownPnpm(ROOT);
    assert.ok(own !== undefined, 'package.json depends on it');
    assert.equal(own.file, process.execPath);
    const answer = spawnSync(own.file, [...own.prefix, '--version'], { encoding: 'utf8', env: own.env, cwd: ROOT });
    assert.equal(answer.stdout.trim(), WANTED, answer.stderr);
  });

  it('stays the one that runs in a folder whose package.json names another, and lends its scripts this Node', () => {
    const own = ownPnpm(ROOT);
    assert.ok(own !== undefined);
    const folder = newFolder();
    writeFileSync(
      join(folder, 'package.json'),
      JSON.stringify({ name: 'newer', packageManager: 'pnpm@12.0.0', scripts: { which: 'node which.cjs' } }),
    );
    writeFileSync(join(folder, 'which.cjs'), 'console.log(process.execPath);\n');
    // a pnpm that would go and fetch the other one finds no registry, and stops
    const nowhere = { PNPM_HOME: join(folder, 'home'), npm_config_registry: 'http://127.0.0.1:1/' };
    // another node, first on PATH, is not the one a script gets
    const bin = join(folder, 'bin');
    mkdirSync(bin);
    writeFileSync(join(bin, 'node'), '#!/bin/sh\necho another node\n', { mode: 0o755 });
    const PATH = [bin, process.env.PATH].join(delimiter);
    const env = ownPnpmEnv({ ...process.env, ...nowhere, PATH, npm_config_fetch_retries: '0' });
    const run = (...args: string[]) =>
      spawnSync(own.file, [...own.prefix, ...args], { encoding: 'utf8', env, cwd: folder, timeout: 60_000 });
    const version = run('--version');
    assert.equal(version.stdout.trim(), WANTED, version.stderr);
    // the option an update gives it is one it takes, before any command
    const which = run('--config.confirm-modules-purge=false', 'run', '--silent', 'which');
    assert.equal(which.stdout.trim(), process.execPath, which.stderr);
  });

  it('is not what setup runs: setup needs no pnpm, in node_modules or on PATH', () => {
    // a code folder with its setup script and stand-ins for its steps, which note the Node that ran them
    const root = newFolder();
    writeFileSync(
      join(root, 'package.json'),
      '{ "name": "tabrika", "type": "module", "packageManager": "pnpm@10.0.0" }',
    );
    mkdirSync(join(root, 'scripts'));
    cpSync(join(ROOT, 'scripts', 'setup.ts'), join(root, 'scripts', 'setup.ts'));
    cpSync(join(ROOT, 'installer', 'src'), join(root, 'installer', 'src'), { recursive: true });
    const standIn = (name: string): string =>
      [
        "import { appendFileSync } from 'node:fs';",
        `const node = process.execPath === ${JSON.stringify(process.execPath)} ? 'this node' : process.execPath;`,
        `appendFileSync('ran', [${JSON.stringify(name)}, ...process.argv.slice(2), node].join(' ') + '\\n');`,
        `if (process.env.TABRIKA_TEST_FAILS === ${JSON.stringify(name)}) process.exit(4);`,
      ].join('\n');
    for (const [path, name] of [
      ['scripts/build-id.ts', 'build-id'],
      ['node_modules/typescript/bin/tsc', 'tsc'],
      ['src/setup/main.ts', 'install'],
    ] as const) {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), standIn(name));
    }
    // TypeScript's packages, which setup takes its compiler from
    const compiler = join(root, 'node_modules', '@typescript', `typescript-${process.platform}-${process.arch}`);
    mkdirSync(compiler, { recursive: true });
    writeFileSync(join(compiler, 'package.json'), '{}');
    writeFileSync(
      join(root, 'node_modules', 'typescript', 'package.json'),
      '{ "name": "typescript", "type": "module" }',
    );
    const ran = (): string[] => readFileSync(join(root, 'ran'), 'utf8').trimEnd().split('\n');
    // the only pnpm on PATH fails, and notes that it ran
    const bin = newFolder();
    writeFileSync(join(bin, 'pnpm'), `#!/bin/sh\necho pnpm >> '${join(root, 'ran')}'\nexit 1\n`, { mode: 0o755 });
    assert.equal(existsSync(pnpmFolder(root)), false, 'and none in node_modules');
    const saved = process.env.TABRIKA_TEST_FAILS;
    try {
      withPath(bin, () => {
        assert.ok(setup(root));
        assert.deepEqual(ran(), [
          'build-id this node',
          'tsc -p extension this node',
          'tsc -p extension/page this node',
          'build-id --built this node',
          'install --installing this node',
        ]);
        rmSync(join(root, 'ran'));
        process.env.TABRIKA_TEST_FAILS = 'tsc';
        assert.equal(setup(root), false, 'a step that fails is a setup that failed');
        assert.deepEqual(
          ran(),
          ['build-id this node', 'tsc -p extension this node'],
          'and the steps after it never run',
        );
      });
    } finally {
      if (saved === undefined) delete process.env.TABRIKA_TEST_FAILS;
      else process.env.TABRIKA_TEST_FAILS = saved;
    }
  });

  it('is not the one of node_modules when an install that stopped left half of it, or another version of it', () => {
    for (const [what, spoil] of [
      ['no dist', (folder: string) => rmSync(join(folder, 'dist', 'pnpm.cjs'))],
      ['no script', (folder: string) => rmSync(join(folder, 'bin', 'pnpm.cjs'))],
      ['no package.json', (folder: string) => rmSync(join(folder, 'package.json'))],
      ['half a package.json', (folder: string) => writeFileSync(join(folder, 'package.json'), '{ "name": "pn')],
      ['another package', (folder: string) => writeFileSync(join(folder, 'package.json'), '{ "version": "10.0.0" }')],
    ] as const) {
      const { root } = codeFolder('10.0.0');
      assert.ok(ownPnpm(root) !== undefined);
      spoil(pnpmFolder(root));
      assert.equal(ownPnpm(root), undefined, what);
    }
    const { root } = codeFolder('10.0.0');
    names(root, '10.1.0');
    assert.equal(ownPnpm(root), undefined, 'the version package.json names');
    writeFileSync(join(root, 'package.json'), '{ "name": "tabrika" }');
    assert.equal(ownPnpm(root), undefined, 'none named');
    assert.equal(ownPnpm(newFolder()), undefined, 'no package.json');
  });

  it('is looked for by setup on Windows only for a folder without its own', () => {
    assert.deepEqual(toolsKept(codeFolder('10.0.0').root), ['git', 'agent-browser']);
    assert.deepEqual(toolsKept(newFolder()), ['git', 'pnpm', 'agent-browser']);
  });
});

describe('the pnpm an update runs', () => {
  it('outlives its own install when a release changes its version, and runs the whole update', async () => {
    // run in place, it loses its files half way: the danger this is for
    const inPlace = codeFolder('10.0.0', '10.1.0');
    const own = ownPnpm(inPlace.root);
    assert.ok(own !== undefined);
    const lost = spawnSync(own.file, [...own.prefix, 'install'], { cwd: inPlace.root, encoding: 'utf8' });
    assert.notEqual(lost.status, 0);
    assert.match(lost.stderr, /Cannot find module '\.\/worker\.cjs'/);

    const { root, home, ran } = codeFolder('10.0.0', '10.1.0');
    const pnpm = found(root, home);
    assert.deepEqual(copiesIn(home), [pnpm.copy]);
    assert.equal(await update(pnpm.run), 0);
    assert.deepEqual(ran(), [
      '10.0.0 --config.confirm-modules-purge=false install --frozen-lockfile',
      '10.0.0 switches: false, node of scripts: true',
      '10.0.0 --config.confirm-modules-purge=false run --silent setup --keep-relay',
      '10.0.0 switches: false, node of scripts: true',
    ]);
    // the next update runs the one this release brought, from a copy of its own
    names(root, '10.1.0');
    const next = found(root, home);
    assert.notEqual(next.copy, pnpm.copy);
    assert.ok(await next.run(['run', 'x']));
    assert.match(ran().at(-1) ?? '', /^10\.1\.0 .*run x$/);
  });

  it('is whole when copied: the real one goes on while its install empties node_modules, which holds it', async () => {
    // node_modules as another pnpm made it, with other settings: pnpm empties it whole, its own folder with it, and
    // would first ask a person, whom a background update does not have
    const app = (): string => {
      const root = newFolder();
      mkdirSync(join(root, 'local'));
      writeFileSync(join(root, 'local', 'package.json'), '{ "name": "local", "version": "1.0.0" }');
      const scripts = { setup: 'node setup.cjs' };
      const dependencies = { local: 'file:./local' };
      writeFileSync(
        join(root, 'package.json'),
        JSON.stringify({ name: 'app', private: true, packageManager: `pnpm@${WANTED}`, scripts, dependencies }),
      );
      writeFileSync(join(root, 'setup.cjs'), "require('node:fs').writeFileSync('done', process.execPath);\n");
      const own = ownPnpm(ROOT);
      assert.ok(own !== undefined);
      const env = { ...own.env, npm_config_virtual_store_dir: 'node_modules/.other' };
      const made = spawnSync(own.file, [...own.prefix, 'install'], { cwd: root, env, encoding: 'utf8' });
      assert.equal(made.status, 0, made.stdout + made.stderr);
      cpSync(realpathSync(pnpmFolder(ROOT)), pnpmFolder(root), { recursive: true, mode: constants.COPYFILE_FICLONE });
      return root;
    };
    const installed = (root: string): boolean =>
      existsSync(join(root, 'node_modules', 'local')) && existsSync(join(root, 'node_modules', '.modules.yaml'));

    // in place it loses its worker, and leaves the packages half made
    const inPlace = app();
    const own = ownPnpm(inPlace);
    assert.ok(own !== undefined);
    const args = [...own.prefix, '--config.confirm-modules-purge=false', 'install', '--frozen-lockfile'];
    spawnSync(own.file, args, { cwd: inPlace, env: own.env, stdio: 'ignore' });
    assert.ok(!installed(inPlace));

    const root = app();
    const home = newFolder();
    const CI = process.env.CI;
    delete process.env.CI; // where it is set, pnpm asks nothing
    try {
      const pnpm = found(root, home);
      assert.equal(await update(pnpm.run), 0);
      assert.ok(installed(root));
      assert.ok(!existsSync(pnpmFolder(root)), 'its own folder went with the rest');
      assert.equal(readFileSync(join(root, 'done'), 'utf8'), process.execPath);
      // the copy an update kept puts back what an install that stopped half way left
      assert.equal(ownPnpm(inPlace), undefined);
      const kept = found(inPlace, home);
      assert.equal(kept.copy, pnpm.copy);
      assert.equal(await update(kept.run), 0);
      assert.ok(installed(inPlace));
    } finally {
      if (CI !== undefined) process.env.CI = CI;
    }
  });

  it('is a copy with a name of its own each time, which keeps the one before it; the older ones go, but for one held', async () => {
    const { root, home } = codeFolder('10.0.0');
    const first = found(root, home).copy ?? '';
    const second = found(root, home, first).copy ?? '';
    assert.deepEqual(
      copiesIn(home).sort(),
      [first, second].sort(),
      'the one that ran the update left unfinished stays',
    );
    const third = found(root, home, second).copy ?? '';
    assert.equal(new Set([first, second, third]).size, 3);
    assert.deepEqual(copiesIn(home).sort(), [second, third].sort(), 'an older one goes once a new one runs');
    writeFileSync(join(home, 'update-pnpm-notes.txt'), "the person's own file");
    // a folder that lets nothing in it be removed stands for a file another program holds on Windows
    const held = join(home, second, 'dist');
    chmodSync(held, 0o555);
    try {
      sweepCopies(home, third);
      assert.ok(copiesIn(home).includes(third));
      if (process.platform !== 'win32' && process.getuid?.() !== 0) assert.ok(existsSync(held), 'the held one stays');
      const next = found(root, home);
      assert.ok(next.copy !== second && (await next.run(['run', 'x'])), 'and is in no way of the next');
    } finally {
      chmodSync(held, 0o755);
    }
    sweepCopies(home);
    assert.deepEqual(copiesIn(home), []);
    assert.ok(existsSync(join(home, 'update-pnpm-notes.txt')));
    sweepCopies(join(home, 'nowhere')); // no folder, nothing to do
  });

  it('is a copy an update kept when node_modules has none, whatever its version, and never one that does not run', async () => {
    const { root, home, ran } = codeFolder('10.0.0');
    const { copy = '' } = found(root, home);
    rmSync(join(root, 'node_modules'), { recursive: true });
    mkdirSync(join(root, 'node_modules'));
    names(root, '10.1.0'); // the code moved
    const kept = found(root, home);
    assert.equal(kept.copy, copy);
    assert.ok(await kept.run(['run', 'x']));
    assert.match(ran().at(-2) ?? '', /^10\.0\.0 .*run x$/);
    // of two, the one the mark names: the one that ran it
    const other = 'update-pnpm-zZ9zZ9';
    cpSync(join(home, copy), join(home, other), { recursive: true });
    assert.equal(found(root, home, other).copy, other);
    assert.equal(found(root, home, copy).copy, copy);
    // a copy that stopped half way has no package.json, which comes last; one that does not answer is not run
    rmSync(join(home, copy, 'package.json'));
    writeFileSync(join(home, other, 'dist', 'pnpm.cjs'), 'process.exit(1);\n');
    withPath(newFolder(), () => {
      assert.match(String(pnpmForUpdate(root, home, quiet)), /^there is no pnpm to update it with: /);
    });
  });

  it('is not a new copy that does not run: it goes, and the one an update kept runs instead', async () => {
    const { root, home } = codeFolder('10.0.0');
    const { copy = '' } = found(root, home);
    writeFileSync(join(pnpmFolder(root), 'dist', 'pnpm.cjs'), 'process.exit(1);\n');
    const said: string[] = [];
    const pnpm = pnpmForUpdate(root, home, { say: (line) => said.push(line), keep: copy });
    assert.ok(typeof pnpm !== 'string');
    assert.equal(pnpm.copy, copy);
    assert.match(said.join('\n'), /^its copy of pnpm in .* does not run$/);
    assert.deepEqual(copiesIn(home), [copy]);
  });

  it('is found elsewhere when its copy cannot be made, and the line says why', () => {
    const { root, home } = codeFolder('10.0.0');
    const { copy } = found(root, home);
    const said: string[] = [];
    chmodSync(home, 0o555); // no new folder can be made in it
    try {
      const pnpm = pnpmForUpdate(root, home, { say: (line) => said.push(line) });
      if (process.platform === 'win32' || process.getuid?.() === 0) return;
      assert.ok(typeof pnpm !== 'string');
      assert.equal(pnpm.copy, copy);
      assert.match(said.join('\n'), /^could not copy its pnpm to /);
    } finally {
      chmodSync(home, 0o755);
    }
  });

  it("is the person's for a folder without its own, as 0.22.0 left it, and says what to do when there is none", async () => {
    const root = newFolder();
    names(root, '10.0.0');
    const home = newFolder();
    const bin = newFolder();
    // it notes whether it may fetch another version of itself: the settings pnpm 10 reads, then pnpm 11's
    const switches =
      '$npm_config_manage_package_manager_versions/$pnpm_config_manage_package_manager_versions/$pnpm_config_pm_on_fail';
    writeFileSync(join(bin, 'pnpm'), `#!/bin/sh\n[ "$1" = --version ] && echo 10.0.0\necho "$@ ${switches}" >> ran\n`, {
      mode: 0o755,
    });
    const PATH = process.env.PATH;
    if (process.platform !== 'win32') {
      process.env.PATH = `${bin}:${PATH}`;
      try {
        const said: string[] = [];
        const pnpm = pnpmForUpdate(root, home, { say: (line) => said.push(line) });
        assert.ok(typeof pnpm !== 'string', String(pnpm));
        assert.equal(pnpm.copy, undefined);
        assert.deepEqual(said, ["Tabrika's own pnpm is not there or did not run: it runs this computer's, pnpm"]);
        assert.equal(await update(pnpm.run), 0);
        assert.equal(
          readFileSync(join(root, 'ran'), 'utf8'),
          '--version false/false/ignore\ninstall --frozen-lockfile false/false/ignore\nrun --silent setup --keep-relay false/false/ignore\n',
        );
      } finally {
        process.env.PATH = PATH;
      }
    }
    const none = 'there is no pnpm to update it with: run `npm install --global pnpm@10.0.0`, then `tabrika update`';
    withPath(newFolder(), () => {
      for (const system of ['darwin', 'win32'] as const)
        assert.equal(pnpmForUpdate(root, home, { ...quiet, system }), none, system);
    });
    // one that does not start, or says no version, is none
    const broken = newFolder();
    writeFileSync(join(broken, 'pnpm'), '#!/bin/sh\necho "$@" >> ran\n', { mode: 0o755 });
    if (process.platform !== 'win32') {
      withPath(broken, () => assert.equal(pnpmForUpdate(root, home, quiet), none, 'no version'));
      chmodSync(join(broken, 'pnpm'), 0o644);
      withPath(broken, () => assert.equal(pnpmForUpdate(root, home, quiet), none, 'does not start'));
    }
    assert.equal(typeof pnpmAt(join(root, 'nowhere')), 'undefined');
  });
});
