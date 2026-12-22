// The tools the installer needs on a computer: which are missing, which are there and do not start, and which Windows'
// Smart App Control blocks; the installer's own pnpm, so that nobody installs one.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, describe, it } from 'node:test';
import { asideOf, ownPnpmEnv, pnpmBeside, unfinishedCopy, versionIn } from '../installer/src/release.ts';
import {
  type Checked,
  nodeProblem,
  ownPnpmLine,
  type Ran,
  type Start,
  smartAppControlOn,
  startError,
  startOf,
  stoppedLine,
  toolsProblems,
} from '../installer/src/starts.ts';
import { system32, type Tool, type ToolRun } from '../installer/src/windows.ts';
import { system32 as system32OfTheApp } from '../src/platform/system.ts';

const NODE = 'C:\\Program Files\\nodejs\\node.exe';
const LAUNCHER = 'C:\\npm\\node_modules\\agent-browser\\bin\\agent-browser.js';
const PROGRAM = 'C:\\npm\\node_modules\\agent-browser\\bin\\agent-browser.exe';

/** agent-browser through npm's `.cmd`, whose script runs under Node and says that its program did not start. */
const byLauncher: Ran = { status: 1, stdout: '', stderr: 'Error executing binary: spawn UNKNOWN\r\n' };
/** The program run directly: spawnSync's own error. */
const directly: Ran = {
  status: null,
  stdout: null,
  stderr: null,
  error: Object.assign(new Error(`spawnSync ${PROGRAM} UNKNOWN`), { code: 'UNKNOWN', errno: -4094 }),
};

/** reg.exe's answer for Smart App Control's state, with what it was asked. */
const registry = (state: number | undefined) => {
  const asked: string[][] = [];
  const run: ToolRun = (file, args) => {
    asked.push([file, ...args]);
    return state === undefined
      ? {
          status: 1,
          stdout: '',
          stderr: 'ERROR: The system was unable to find the specified registry key or value.\r\n',
        }
      : {
          status: 0,
          stdout: `\r\nHKEY_LOCAL_MACHINE\\SYSTEM\\CurrentControlSet\\Control\\CI\\Policy\r\n    VerifiedAndReputablePolicyState    REG_DWORD    0x${state.toString(16)}\r\n\r\n`,
          stderr: '',
        };
  };
  return { asked, run };
};

const running = (printed: string): Start => ({ is: 'running', printed });
/** The three tools as the installer asks them: each one's answer, all well unless said otherwise. */
const tools = (answers: Partial<Record<'git' | 'pnpm' | 'agent-browser', Start>>, tool?: Tool): Checked[] => [
  { name: 'git', tool, start: answers.git ?? running('git version 2.56.1.windows.1') },
  { name: 'pnpm', tool, start: answers.pnpm ?? running('10.34.6') },
  { name: 'agent-browser', tool, start: answers['agent-browser'] ?? running('agent-browser 0.45.1') },
];
const absent: Start = { is: 'absent' };
const problemsOf = (windows: boolean, checked: Checked[]) => toolsProblems(windows, checked, '10.34.6');
/** The one problem of these tools, or none. */
const problemOf = (windows: boolean, checked: Checked[]): string | undefined => {
  const problems = problemsOf(windows, checked);
  assert.ok(problems.length < 2, problems.join('\n'));
  return problems[0];
};

describe("the installer's tools", () => {
  it('names on a Mac the Homebrew packages to install first, an agent-browser older than 0.45 included', () => {
    assert.equal(problemOf(false, tools({})), undefined);
    const both = problemOf(false, tools({ git: absent, 'agent-browser': absent })) ?? '';
    assert.match(both, /^ {2}brew install git agent-browser$/m);
    // a Mac without Homebrew is not left with a command it does not have
    assert.match(both, /No Homebrew\? Get it at https:\/\/brew\.sh first/);
    const old = problemOf(false, tools({ 'agent-browser': running('agent-browser 0.44.2') })) ?? '';
    assert.match(old, /^ {2}brew install agent-browser$/m);
    assert.equal(problemOf(false, tools({ 'agent-browser': running('agent-browser 0.45.0') })), undefined);
    // Apple's own `git` answers with an error until its tools are installed: there is no git yet
    const appleGit: Start = { is: 'stopped', said: 'xcode-select: note: No developer tools were found' };
    assert.match(problemOf(false, tools({ git: appleGit })) ?? '', /brew install git$/m);
  });

  it('names on a PC Git for Windows and the npm package, never Homebrew', () => {
    const all = problemsOf(true, tools({ git: absent, 'agent-browser': absent })).join('\n');
    assert.match(all, /Git for Windows.*https:\/\/git-scm\.com\/download\/win/);
    // PowerShell does not run npm's own script by default, and runs its .cmd
    assert.match(all, /^ {2}npm\.cmd install --global agent-browser$/m);
    assert.doesNotMatch(all, /brew/i);
    assert.doesNotMatch(problemOf(true, tools({ 'agent-browser': absent })) ?? '', /Git for Windows/);
  });

  it('asks for the pnpm Node runs, by its version, when this package has none that runs', () => {
    assert.match(problemOf(true, tools({ pnpm: absent })) ?? '', /^ {2}npm\.cmd install --global pnpm@10\.34\.6$/m);
    assert.match(problemOf(false, tools({ pnpm: absent })) ?? '', /brew install pnpm$/m);
  });

  it('says every tool at once: what is not here, and what is here and does not start', () => {
    const stopped: Start = { is: 'stopped', said: 'it ended with 1' };
    const [missing = '', broken = '', ...rest] = problemsOf(
      true,
      tools({ git: stopped, 'agent-browser': absent }, { file: 'C:\\Git\\cmd\\git.exe', prefix: [] }),
    );
    assert.deepEqual(rest, []);
    assert.match(missing, /install --global agent-browser/);
    assert.match(broken, /^git is installed .* did not start/);
  });

  it('says where the Node it needs is, when this one is too old', () => {
    assert.match(nodeProblem('22.11.0') ?? '', /24 or later.*22\.11\.0.*Install Node 24 from https:\/\/nodejs\.org/);
    for (const version of ['24.0.0', '25.1.0']) assert.equal(nodeProblem(version), undefined);
  });

  it('says a tool that is here and does not start is that, with what it printed, and how to install it again', () => {
    const tool = { file: NODE, prefix: [LAUNCHER] };
    const start = startOf(byLauncher, () => false);
    for (const [windows, again] of [
      [true, 'npm.cmd install --global agent-browser@latest'],
      [false, 'brew reinstall agent-browser (or: npm install -g agent-browser@latest)'],
    ] as const) {
      const line = problemOf(windows, tools({ 'agent-browser': start }, tool)) ?? '';
      assert.equal(
        line,
        `agent-browser is installed (${LAUNCHER}) and did not start: Error executing binary: spawn UNKNOWN. Install it again: ${again}`,
      );
      assert.doesNotMatch(line, /not installed|install these/);
    }
    const stopped: Start = { is: 'stopped', said: 'it ended with 1' };
    assert.match(
      problemOf(true, tools({ git: stopped })) ?? '',
      /Install it again: Git for Windows, from https:\/\/git-scm\.com/,
    );
    assert.match(
      problemOf(true, tools({ pnpm: stopped })) ?? '',
      /Install it again: npm\.cmd install --global pnpm@10\.34\.6$/,
    );
    assert.equal(
      stoppedLine('agent-browser', { file: 'agent-browser', prefix: [] }, 'it ended with 1.', true),
      'agent-browser is installed and did not start: it ended with 1. Install it again: npm.cmd install --global agent-browser@latest',
      'a tool run by its name says no path',
    );
  });

  it('goes on when Smart App Control blocks agent-browser, and says for git and pnpm what to install in its place', () => {
    const blocked: Start = { is: 'blocked' };
    assert.equal(problemOf(true, tools({ 'agent-browser': blocked })), undefined);
    const git = { file: 'C:\\old\\git.exe', prefix: [] };
    const line = problemOf(true, tools({ git: blocked, 'agent-browser': blocked }, git)) ?? '';
    assert.match(line, /^git is installed \(C:\\old\\git\.exe\), and Windows' Smart App Control blocks it: /);
    assert.match(line, /Install Git for Windows, from https:\/\/git-scm\.com\S+, in its place/);
    // nobody has seen that one start there: its own DLLs are not signed
    assert.match(line, /If Windows blocks that one too, Tabrika cannot be installed on this PC yet/);
    const pnpm = problemOf(true, tools({ pnpm: blocked })) ?? '';
    assert.match(pnpm, /Install one that Node runs in its place: npm\.cmd install --global pnpm@10\.34\.6$/);
    for (const said of [line, pnpm]) assert.doesNotMatch(said, /turn|unblock|administrator/i);
  });
});

describe('a tool Windows does not start', () => {
  it('is blocked only when Windows refused to start it and Smart App Control is on', () => {
    for (const refused of [byLauncher, directly]) {
      assert.deepEqual(
        startOf(refused, () => true),
        { is: 'blocked' },
      );
      const start = startOf(refused, () => false);
      assert.equal(start.is, 'stopped');
      assert.match(start.is === 'stopped' ? start.said : '', /UNKNOWN$/);
    }
    // any other failure is the tool's own, whatever Smart App Control does
    const broken: Ran = { status: 1, stdout: '', stderr: 'Error: Cannot find module\n  at x' };
    assert.deepEqual(
      startOf(broken, () => true),
      { is: 'stopped', said: 'Error: Cannot find module at x' },
    );
    const held: Ran = { status: null, error: Object.assign(new Error('spawnSync x EPERM'), { code: 'EPERM' }) };
    assert.deepEqual(
      startOf(held, () => true),
      { is: 'stopped', said: 'spawnSync x EPERM' },
    );
    assert.deepEqual(
      startOf({ status: null, signal: 'SIGKILL' }, () => true),
      {
        is: 'stopped',
        said: 'it was stopped by SIGKILL',
      },
    );
  });

  it('is absent when there is no such program, and Smart App Control is not asked about a tool that runs', () => {
    const never = (): boolean => assert.fail('nothing was refused');
    const gone: Ran = { status: null, error: Object.assign(new Error('spawnSync x ENOENT'), { code: 'ENOENT' }) };
    assert.deepEqual(startOf(gone, never), { is: 'absent' });
    assert.deepEqual(
      startOf({ status: 0, stdout: 'agent-browser 0.45.1\n' }, never),
      running('agent-browser 0.45.1\n'),
    );
    assert.deepEqual(startOf({ status: 1, stderr: 'no such option' }, never), {
      is: 'stopped',
      said: 'no such option',
    });
  });

  it("is told from one that ran and failed: only the system's error, or its launcher's line, is a start that failed", () => {
    assert.equal(startError(byLauncher), 'spawn UNKNOWN');
    assert.equal(startError(directly), `spawnSync ${PROGRAM} UNKNOWN`);
    assert.equal(startError({ status: 1, stderr: '✗ Element not found: @e9\n' }), undefined);
    assert.equal(
      startError({ status: 0, stdout: byLauncher.stderr ?? '', stderr: byLauncher.stderr ?? '' }),
      undefined,
    );
    // a page's own text comes on stdout, which is never read as the launcher's
    assert.equal(startError({ status: 1, stdout: byLauncher.stderr ?? '', stderr: 'failed' }), undefined);
  });

  it('reads Smart App Control from the registry: on is 1 alone, and an older Windows has no such value', () => {
    for (const [state, on] of [
      [1, true],
      [2, false],
      [0, false],
      [undefined, false],
      [0x10, false],
      [0x11, false],
    ] as const)
      assert.equal(smartAppControlOn({}, registry(state).run), on, String(state));
    const { asked, run } = registry(1);
    smartAppControlOn({ SystemRoot: 'D:\\Windows', PATH: 'C:\\evil' }, run);
    smartAppControlOn({ SystemRoot: 'C:\\evil' }, run);
    const query = [
      'query',
      'HKLM\\SYSTEM\\CurrentControlSet\\Control\\CI\\Policy',
      '/v',
      'VerifiedAndReputablePolicyState',
    ];
    assert.deepEqual(asked, [
      ['D:\\Windows\\System32\\reg.exe', ...query],
      ['C:\\Windows\\System32\\reg.exe', ...query],
    ]);
  });
});

describe("Windows' own programs, as the installer names them", () => {
  it('are where the rest of Tabrika finds them, whatever %SystemRoot% says', () => {
    for (const env of [
      {},
      { SystemRoot: 'D:\\Windows' },
      { SYSTEMROOT: 'd:\\WINDOWS' },
      { SystemRoot: 'C:\\Windows', SYSTEMROOT: 'D:\\Windows' },
      { SystemRoot: '' },
      { SystemRoot: 'Windows' },
      { SystemRoot: '\\Windows' },
      { SystemRoot: '\\\\server\\Windows' },
      { SystemRoot: 'D:\\evil' },
      { SystemRoot: 'D:\\Windows\\..\\Temp' },
      { SystemRoot: 'D:/Windows' },
      { SystemRoot: 'D:\\Windows\n' },
    ])
      assert.equal(system32(env, 'reg.exe'), system32OfTheApp(env, 'reg.exe'), JSON.stringify(env));
    assert.equal(system32({ SYSTEMROOT: 'D:\\Windows' }, 'reg.exe'), 'D:\\Windows\\System32\\reg.exe');
    assert.equal(system32({ SystemRoot: 'D:\\evil' }, 'reg.exe'), 'C:\\Windows\\System32\\reg.exe');
  });
});

describe("the installer's own pnpm", () => {
  const root = mkdtempSync(join(tmpdir(), 'tabrika-own-pnpm-'));
  after(() => rmSync(root, { recursive: true, force: true }));
  const PACKAGE = {
    'package.json': '{ "name": "pnpm", "version": "10.34.6" }',
    'bin/pnpm.cjs': '',
    'dist/pnpm.cjs': '',
  };
  /** Puts a pnpm package in a `node_modules`, whole unless `files` says otherwise; its script. */
  const put = (modules: string, files: Record<string, string> = PACKAGE): string => {
    for (const [path, text] of Object.entries(files)) {
      const file = join(modules, 'pnpm', path);
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, text);
    }
    return join(modules, 'pnpm', 'bin', 'pnpm.cjs');
  };

  it('is the one npm put with the package, inside it or beside it, and never one of a folder above', () => {
    const modules = join(root, 'npx', 'node_modules');
    const folder = join(modules, 'tabrika');
    mkdirSync(join(folder, 'dist'), { recursive: true });
    // Node's own search would find this one: on a PC any account may make C:\node_modules
    put(join(root, 'node_modules'));
    assert.equal(pnpmBeside(folder, '10.34.6'), undefined);
    const beside = put(modules);
    assert.equal(pnpmBeside(folder, '10.34.6'), beside);
    assert.equal(pnpmBeside(`${folder}/`, '10.34.6'), beside, 'the folder as a file URL gives it, with its slash');
    const inside = put(join(folder, 'node_modules'));
    assert.equal(pnpmBeside(folder, '10.34.6'), inside);
    // a checkout: `installer` is in no node_modules, and the folder beside it is not npm's
    const checkout = join(root, 'code', 'installer');
    mkdirSync(checkout, { recursive: true });
    put(join(root, 'code'));
    assert.equal(pnpmBeside(checkout, '10.34.6'), undefined);
  });

  it("is pnpm, whole and at the version this package names: the one beside a global install is the person's", () => {
    const cases: [string, Record<string, string>][] = [
      ['another-version', { ...PACKAGE, 'package.json': '{ "name": "pnpm", "version": "12.0.0" }' }],
      ['another-package', { ...PACKAGE, 'package.json': '{ "name": "not-pnpm", "version": "10.34.6" }' }],
      ['no-package-json', { 'bin/pnpm.cjs': '', 'dist/pnpm.cjs': '' }],
      ['half-a-package-json', { ...PACKAGE, 'package.json': '{ "name": "pnpm", "ver' }],
      ['no-dist', { 'package.json': PACKAGE['package.json'], 'bin/pnpm.cjs': '' }],
      ['no-bin', { 'package.json': PACKAGE['package.json'], 'dist/pnpm.cjs': '' }],
      ['a-folder-by-that-name', { 'package.json': PACKAGE['package.json'], 'dist/pnpm.cjs': '', 'bin/pnpm.cjs/x': '' }],
    ];
    for (const [name, files] of cases) {
      const modules = join(root, name, 'node_modules');
      put(modules, files);
      assert.equal(pnpmBeside(join(modules, 'tabrika'), '10.34.6'), undefined, name);
    }
    const modules = join(root, 'whole', 'node_modules');
    const script = put(modules);
    assert.equal(pnpmBeside(join(modules, 'tabrika'), '10.34.6'), script);
  });

  it('is said, with what it ran and why, when it is there and did not start: the pnpm of the computer runs instead', () => {
    const own = { file: NODE, prefix: ['C:\\npx\\node_modules\\pnpm\\bin\\pnpm.cjs'] };
    const ran = `${NODE} C:\\npx\\node_modules\\pnpm\\bin\\pnpm.cjs --version`;
    const refused: Ran = {
      status: null,
      error: Object.assign(new Error(`spawnSync ${NODE} UNKNOWN`), { code: 'UNKNOWN' }),
    };
    const broken: Ran = { status: 1, stdout: '', stderr: "Error: Cannot find module './worker.cjs'\r\n  at x\r\n" };
    for (const [what, answer, why] of [
      ['the system refused it', refused, `spawnSync ${NODE} UNKNOWN`],
      ['its launcher said so', { status: 1, stderr: 'Error executing binary: spawn UNKNOWN\n' }, 'spawn UNKNOWN'],
      ['it failed', broken, "Error: Cannot find module './worker.cjs' at x"],
      ['it was killed', { status: null, signal: 'SIGKILL', stdout: '', stderr: '' }, 'it was stopped by SIGKILL'],
    ] as const) {
      assert.equal(
        ownPnpmLine(own, answer),
        `its own pnpm did not run (${ran}): ${why}. It uses the pnpm of this computer instead.`,
        what,
      );
    }
  });

  it('runs, as does the pnpm of the computer, with no switch to another version of itself', () => {
    const env = ownPnpmEnv({
      PATH: '/bin',
      npm_config_manage_package_manager_versions: 'true',
      pnpm_config_pm_on_fail: 'download',
    });
    // pnpm 9 and 10: manage-package-manager-versions, under both names they read
    assert.equal(env.npm_config_manage_package_manager_versions, 'false');
    assert.equal(env.pnpm_config_manage_package_manager_versions, 'false');
    // pnpm 11, which removed that one: pm-on-fail, under its pnpm_config_ name alone
    assert.equal(env.pnpm_config_pm_on_fail, 'ignore');
    assert.equal(env.npm_config_scripts_prepend_node_path, 'true');
    assert.equal(env.PATH, '/bin');
  });
});

describe('a copy whose install stopped before its end', () => {
  const app = '/home/a/.tabrika/app';
  const command = '/home/a/.local/bin/tabrika';
  const cli = '/home/a/.tabrika/app/src/cli/main.ts';
  /** The copy's answer: the files that are there, and the version its package.json declares. */
  const copy = (files: string[], version: string | undefined, own = '0.24.1') =>
    unfinishedCopy(
      { app, command, own },
      (path) => files.includes(path),
      () => version,
    );

  it('is one older than this installer, its code there and its tabrika command not: its version', () => {
    assert.equal(copy([cli], '0.24.0'), '0.24.0');
    assert.equal(copy([cli], '0.9.3', '0.10.0'), '0.9.3');
  });

  it('is no other folder: one whose setup ended, one as new as this installer or newer, one with no version', () => {
    assert.equal(copy([cli, command], '0.24.0'), undefined, 'its command is there');
    assert.equal(copy([cli], '0.24.1'), undefined, 'the same version');
    assert.equal(copy([cli], '0.25.0'), undefined, 'a newer one');
    assert.equal(copy([cli], undefined), undefined, 'no version that can be read');
    assert.equal(copy([], '0.24.0'), undefined, 'no Tabrika code');
  });

  it('reads the version its package.json declares, and none from one that cannot be read or declares none', () => {
    const folder = mkdtempSync(join(tmpdir(), 'tabrika-copy-'));
    try {
      assert.equal(versionIn(folder), undefined, 'no package.json');
      for (const [text, version] of [
        ['{ "name": "tabrika", "version": "0.24.0" }', '0.24.0'],
        ['{ "name": "tabrika", "vers', undefined],
        ['{ "name": "app", "packageManager": "pnpm@12.0.0" }', undefined],
        ['{ "version": "0.24.0; rm" }', undefined],
        ['[]', undefined],
      ] as const) {
        writeFileSync(join(folder, 'package.json'), text);
        assert.equal(versionIn(folder), version, text);
      }
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  });

  it('is set aside beside it, under its version, and the time too when that name is taken', () => {
    const taken = new Set<string>();
    const aside = () =>
      asideOf(
        app,
        '0.24.0',
        (path) => taken.has(path),
        () => 1_766_400_000_000,
      );
    assert.equal(aside(), '/home/a/.tabrika/app.old-0.24.0');
    taken.add('/home/a/.tabrika/app.old-0.24.0');
    assert.equal(aside(), '/home/a/.tabrika/app.old-0.24.0-1766400000000');
  });
});
