// The npm installer on a Windows runner, built as it is published, with its own pnpm beside it and none on PATH: it goes
// on when Smart App Control blocks agent-browser, stops when agent-browser is not here or did not start for another
// reason, and never asks for pnpm. The Tabrika it finds is a stand-in in a temporary folder (TABRIKA_APP), so nothing is
// fetched. The runner's own Smart App Control stays as it is: a module Node loads first (NODE_OPTIONS) answers for
// reg.exe, and for whoami.exe, as the runner's account is an administrator's and a person's window is not; the browser
// is an empty file in a stand-in %ProgramFiles%; and agent-browser is a script that answers as its launcher does when
// Windows blocks its program. The real
// reg.exe is asked too, for how it prints a number; and an update's copy of pnpm runs and goes. Skipped on any other
// system.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { cpSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, win32 } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { smartAppControlOn } from '../../installer/src/starts.ts';
import { findTool, runTool, system32 } from '../../installer/src/windows.ts';
import { pathOf } from '../../src/platform/command.ts';
import { pnpmFolder } from '../../src/platform/pnpm.ts';
import { copiesIn, pnpmForUpdate, sweepCopies } from '../../src/update/pnpm.ts';
import { buildInstaller } from '../../src/version/npm.ts';
import { VERSION } from '../../src/version/version.ts';

const onWindows = { skip: process.platform !== 'win32' };
const ROOT = join(import.meta.dirname, '..', '..');

/** A module Node loads before a program: reg.exe says Smart App Control is in the state `SAC_STATE` names, whoami.exe
 * says the window has the level `LEVEL` names, and every other program runs as it is. */
const REGISTRY = [
  "import cp from 'node:child_process';",
  "import { syncBuiltinESMExports } from 'node:module';",
  'const real = cp.spawnSync;',
  "const answer = () => '    VerifiedAndReputablePolicyState    REG_DWORD    0x' + process.env.SAC_STATE + '\\r\\n';",
  'const level = () => \'"Mandatory Label","Label","S-1-16-\' + process.env.LEVEL + \'",""\\r\\n\';',
  "const said = (stdout) => ({ pid: 0, output: [], stdout, stderr: '', status: 0, signal: null });",
  'cp.spawnSync = (file, args, options) => /\\\\reg\\.exe$/i.test(String(file)) ? said(answer()) : /\\\\whoami\\.exe$/i.test(String(file)) ? said(level()) : real(file, args, options);',
  'syncBuiltinESMExports();',
].join('\n');

/** The program of npm's agent-browser package when Windows does not start what it launches. */
const LAUNCHER = "console.error('Error executing binary: spawn UNKNOWN');\nprocess.exit(1);\n";

const LOCKFILE = `lockfileVersion: '9.0'

settings:
  autoInstallPeers: true
  excludeLinksFromLockfile: false

importers:

  .: {}
`;

describe('the npm installer on Windows', onWindows, () => {
  let dir = '';
  let main = '';
  let gitFolder = '';

  /** Runs `install chrome` with git and, when `browser`, agent-browser on PATH. */
  const install = (state: number, browser: boolean, level = 8192): { status: number | null; out: string } => {
    const env: NodeJS.ProcessEnv = {};
    // Windows' names have no case: one PATH, this test's
    for (const [name, value] of Object.entries(process.env)) if (name.toUpperCase() !== 'PATH') env[name] = value;
    env.Path = [gitFolder, ...(browser ? [join(dir, 'bin')] : [])].join(';');
    env.LOCALAPPDATA = join(dir, 'local');
    env.TABRIKA_APP = join(dir, 'app');
    env.ProgramFiles = join(dir, 'programs');
    env.TABRIKA_HOME = join(dir, 'state');
    env.TABRIKA_PORT = '9'; // no program listens there, whatever the runner has on Tabrika's own
    env.SAC_STATE = String(state);
    env.LEVEL = String(level);
    env.NODE_OPTIONS = `--import=data:text/javascript,${encodeURIComponent(REGISTRY)}`;
    delete env.NODE_TEST_CONTEXT;
    const ran = spawnSync(process.execPath, [main, 'install', 'chrome'], {
      cwd: dir,
      encoding: 'utf8',
      env,
      timeout: 120_000,
      windowsHide: true,
    });
    return { status: ran.status, out: `${ran.stdout ?? ''}${ran.stderr ?? ''}` };
  };

  before(() => {
    const temp = join(homedir(), 'AppData', 'Local', 'Temp');
    mkdirSync(temp, { recursive: true });
    dir = realpathSync.native(mkdtempSync(join(temp, 'tabrika-installer-')));
    const own = join(dir, 'node_modules', 'tabrika');
    mkdirSync(own, { recursive: true });
    assert.equal(buildInstaller(ROOT, VERSION, own).problem, undefined);
    main = join(own, 'dist', 'main.js');
    symlinkSync(realpathSync(pnpmFolder(ROOT)), join(dir, 'node_modules', 'pnpm'), 'junction');
    const git = findTool('git', { path: pathOf(process.env), node: process.execPath });
    assert.ok(typeof git === 'object', `git found: ${git}`);
    gitFolder = win32.dirname(git.file);
    mkdirSync(join(dir, 'bin'));
    writeFileSync(join(dir, 'bin', 'agent-browser.cmd'), '@node "%~dp0\\launcher.cjs" %*\r\n');
    writeFileSync(join(dir, 'bin', 'launcher.cjs'), LAUNCHER);
    const chrome = join(dir, 'programs', 'Google', 'Chrome', 'Application');
    mkdirSync(join(chrome, '159.0.8154.110'), { recursive: true });
    writeFileSync(join(chrome, 'chrome.exe'), '');
    mkdirSync(join(dir, 'app', 'src', 'cli'), { recursive: true });
    writeFileSync(join(dir, 'app', 'package.json'), '{ "name": "app", "packageManager": "pnpm@12.0.0" }\n');
    writeFileSync(join(dir, 'app', 'pnpm-lock.yaml'), LOCKFILE);
    writeFileSync(
      join(dir, 'app', 'src', 'cli', 'main.ts'),
      "console.log('the app runs', ...process.argv.slice(2));\n",
    );
  });

  after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }));

  it('goes on when Smart App Control blocks agent-browser, with no pnpm on PATH', () => {
    const { status, out } = install(1, true);
    assert.equal(status, 0, out);
    assert.match(out, /the app runs install chrome/);
  });

  it('stops when agent-browser did not start for another reason, and says that', () => {
    const { status, out } = install(0, true);
    assert.equal(status, 3, out);
    assert.match(out, /agent-browser is installed \(.+launcher\.cjs\) and did not start: Error executing binary/);
    assert.match(out, /Install it again: npm\.cmd install --global agent-browser@latest/);
    assert.match(out, /npx\.cmd --yes tabrika@\S+ install chrome\s*$/, 'the line to run again');
    assert.doesNotMatch(out, /not installed|the app runs/);
  });

  it('says an administrator window and a missing tool together, before anything runs', () => {
    const { status, out } = install(0, false, 12288);
    assert.equal(status, 3, out);
    assert.match(out, /npm\.cmd install --global agent-browser/);
    assert.match(out, /normal window, not as administrator/);
    assert.doesNotMatch(out, /the app runs/);
  });

  it('asks for agent-browser alone when it is not here', () => {
    const { status, out } = install(1, false);
    assert.equal(status, 3, out);
    assert.match(out, /npm\.cmd install --global agent-browser\s/);
    assert.doesNotMatch(out, /pnpm/);
  });
});

describe("what Windows' own programs say of Smart App Control", onWindows, () => {
  it('reads a number as reg.exe prints one, and answers whatever this PC has', (t) => {
    const key = 'HKLM\\SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion';
    const { status, stdout } = runTool(
      system32(process.env, 'reg.exe'),
      ['query', key, '/v', 'CurrentMajorVersionNumber'],
      process.env,
    );
    assert.equal(status, 0);
    assert.match(stdout, /^\s*CurrentMajorVersionNumber\s+REG_DWORD\s+0x0*a\s*$/m);
    t.diagnostic(`Smart App Control is ${smartAppControlOn(process.env) ? 'on' : 'not on'} here`);
  });
});

describe('the pnpm of an update on Windows', onWindows, () => {
  it('runs from its copy, which goes with the others, but for one a program still holds', async () => {
    const temp = join(homedir(), 'AppData', 'Local', 'Temp');
    mkdirSync(temp, { recursive: true });
    const home = mkdtempSync(join(temp, 'tabrika-update-'));
    const find = async (keep?: string): Promise<string> => {
      const pnpm = pnpmForUpdate(ROOT, home, { say: (line) => assert.fail(line), keep });
      assert.ok(typeof pnpm !== 'string', String(pnpm));
      assert.ok(await pnpm.run(['--version']));
      return pnpm.copy ?? assert.fail('a copy');
    };
    try {
      // each keeps the one before it, as the update that did not finish ran it
      const held = await find();
      const free = await find(held);
      const used = await find(free);
      assert.deepEqual(copiesIn(home).sort(), [free, used].sort(), 'the oldest went');
      cpSync(join(home, used), join(home, held), { recursive: true }); // one an antivirus still holds
      // Windows removes no folder that is a program's current one
      const holder = spawn(process.execPath, ['--eval', "console.log('here'); setInterval(() => {}, 1000)"], {
        cwd: join(home, held),
        stdio: ['ignore', 'pipe', 'inherit'],
        windowsHide: true,
      });
      const gone = once(holder, 'exit');
      try {
        await once(holder.stdout, 'data');
        sweepCopies(home, used);
        const left = copiesIn(home);
        assert.ok(!left.includes(free) && left.includes(used), left.join(' '));
        assert.ok(existsSync(join(home, held)), 'the held one stays, and nothing failed');
        await find();
      } finally {
        holder.kill();
        await gone;
      }
      sweepCopies(home);
      assert.deepEqual(copiesIn(home), []);
    } finally {
      rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    }
  });
});
