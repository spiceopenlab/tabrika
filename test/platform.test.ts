import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { homedir } from 'node:os';
import { describe, it } from 'node:test';
import {
  currentSid,
  ELEVATED,
  ELEVATION_UNKNOWN,
  elevationRefusal,
  isElevated,
  parseIntegrity,
  parseUserSid,
  WHOAMI_GROUPS,
  WHOAMI_USER,
} from '../src/platform/acl.ts';
import {
  argsOf,
  cachedCommand,
  type Lookup,
  pathOf,
  readTools,
  resolveCommand,
  searchedFolders,
  shimTarget,
  spawnOptions,
  TOOLS_FILE,
  type Tools,
  type ToolsFiles,
  writeTools,
} from '../src/platform/command.ts';
import {
  homeFor,
  OLD_WINDOWS,
  requireSupported,
  system32,
  systemOf,
  UNSUPPORTED,
  windowsFolders,
} from '../src/platform/system.ts';
import {
  clipboardRun,
  NATIVE_HOST_BROWSERS,
  nativeHostKey,
  pathAddRun,
  pathRemoveRun,
  powershellExe,
  RUN_VALUE_LIMIT,
  regAddHostArgs,
  regAddRunArgs,
  regDeleteHostArgs,
  regDeleteRunArgs,
  regExe,
  runValue,
  toastRun,
} from '../src/platform/windows.ts';
import { homeOf } from '../src/relay/config.ts';
import { HOST_NAME } from '../src/setup/files.ts';

const NODE = 'C:\\Program Files\\nodejs\\node.exe';

/** agent-browser's postinstall, which points its `.cmd` at its own native program. */
const POSTINSTALL_SHIM = '@ECHO off\r\n"%~dp0\\node_modules\\agent-browser\\bin\\agent-browser.exe" %*\r\n';

/** npm's cmd-shim, as it writes one for a package whose install scripts did not run. */
const NPM_SHIM = `@ECHO off
GOTO start
:find_dp0
SET dp0=%~dp0
EXIT /b
:start
SETLOCAL
CALL :find_dp0

IF EXIST "%dp0%\\node.exe" (
  SET "_prog=%dp0%\\node.exe"
) ELSE (
  SET "_prog=node"
  SET PATHEXT=%PATHEXT:;.JS;=;%
)

endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\node_modules\\agent-browser\\bin\\agent-browser.js" %*
`;

/** pnpm's own `.cmd`, which names its script beside its folder, twice. */
const PNPM_SHIM = `@SETLOCAL
@IF NOT DEFINED NODE_PATH (
  @SET "NODE_PATH=C:\\Users\\me\\AppData\\Local\\pnpm\\global\\5\\node_modules"
)
@IF EXIST "%~dp0\\node.exe" (
  "%~dp0\\node.exe"  "%~dp0\\..\\pnpm\\bin\\pnpm.cjs" %*
) ELSE (
  @SET PATHEXT=%PATHEXT:;.JS;=;%
  node  "%~dp0\\..\\pnpm\\bin\\pnpm.cjs" %*
)
`;

/** A Windows computer whose files are `files` (path → text), and the paths the resolver looked at; `node: null`
 * leaves the resolver its own Node. */
function windows(path: string, files: Record<string, string>, node: string | null = NODE) {
  const looked: string[] = [];
  const lookup: Lookup = {
    system: 'win32',
    path,
    isFile: (file) => {
      looked.push(file);
      return Object.hasOwn(files, file);
    },
    read: (file) => files[file] ?? '',
  };
  if (node !== null) lookup.node = node;
  return { lookup, looked };
}

describe('the system', () => {
  it('takes the Windows paths on Windows and the macOS ones elsewhere, so the tests run on Linux', () => {
    assert.equal(systemOf('win32'), 'win32');
    assert.equal(systemOf('darwin'), 'darwin');
    assert.equal(systemOf('linux'), 'darwin');
  });

  it('stops an entry point on anything but macOS and Windows 10 1809 or later, with one line', () => {
    const stop = (line: string): never => {
      throw new Error(line);
    };
    assert.equal(requireSupported({ platform: 'darwin', release: '25.0.0', stop }), 'darwin');
    assert.equal(requireSupported({ platform: 'win32', release: '10.0.22631', stop }), 'win32');
    assert.equal(requireSupported({ platform: 'win32', release: '10.0.17763', stop }), 'win32');
    assert.throws(() => requireSupported({ platform: 'linux', release: '6.8.0', stop }), { message: UNSUPPORTED });
    assert.throws(() => requireSupported({ platform: 'freebsd', release: '14.1', stop }), { message: UNSUPPORTED });
    assert.throws(() => requireSupported({ platform: 'win32', release: '10.0.17134', stop }), { message: OLD_WINDOWS });
    assert.throws(() => requireSupported({ platform: 'win32', release: '6.3.9600', stop }), { message: OLD_WINDOWS });
    assert.equal(UNSUPPORTED, 'tabrika: Tabrika runs on macOS and Windows');
  });

  it("keeps Tabrika's folders on Windows in %LOCALAPPDATA%\\Tabrika, out of the roaming profile", () => {
    const env = { LOCALAPPDATA: 'C:\\Users\\Gabriel Klein\\AppData\\Local' };
    assert.deepEqual(windowsFolders(env, 'C:\\Users\\Gabriel Klein'), {
      root: 'C:\\Users\\Gabriel Klein\\AppData\\Local\\Tabrika',
      home: 'C:\\Users\\Gabriel Klein\\AppData\\Local\\Tabrika',
      app: 'C:\\Users\\Gabriel Klein\\AppData\\Local\\Tabrika\\app',
      bin: 'C:\\Users\\Gabriel Klein\\AppData\\Local\\Tabrika\\bin',
      logs: 'C:\\Users\\Gabriel Klein\\AppData\\Local\\Tabrika\\logs',
    });
    // A copy of a Windows environment keeps the case the system gave its names.
    assert.equal(
      windowsFolders({ LocalAppData: 'C:\\Users\\Zoë\\AppData\\Local' }, 'C:\\Users\\Zoë').root,
      'C:\\Users\\Zoë\\AppData\\Local\\Tabrika',
    );
  });

  it('never takes a folder relative to the current one for %LOCALAPPDATA%, and TABRIKA_HOME moves the state alone', () => {
    for (const LOCALAPPDATA of [undefined, '', 'AppData\\Local', '\\Users\\x', '\\\\server\\share\\x']) {
      assert.equal(
        windowsFolders({ LOCALAPPDATA }, 'C:\\Users\\gabri').root,
        'C:\\Users\\gabri\\AppData\\Local\\Tabrika',
        String(LOCALAPPDATA),
      );
    }
    const moved = windowsFolders(
      { LOCALAPPDATA: 'C:\\Users\\gabri\\AppData\\Local', TABRIKA_HOME: 'C:\\Users\\gabri\\t' },
      'C:\\Users\\gabri',
    );
    assert.equal(moved.home, 'C:\\Users\\gabri\\t');
    assert.equal(moved.app, 'C:\\Users\\gabri\\AppData\\Local\\Tabrika\\app');
  });

  it('keeps ~/.tabrika and TABRIKA_HOME on macOS, as the relay reads them today', () => {
    assert.equal(homeFor('darwin', {}, homedir()), homeOf({}));
    assert.equal(homeFor('darwin', { TABRIKA_HOME: '/tmp/t' }, homedir()), homeOf({ TABRIKA_HOME: '/tmp/t' }));
    assert.equal(homeFor('darwin', { TABRIKA_HOME: '' }, homedir()), homeOf({ TABRIKA_HOME: '' }));
    assert.equal(
      homeFor('win32', { LOCALAPPDATA: 'C:\\Users\\gabri\\AppData\\Local' }, 'C:\\Users\\gabri'),
      'C:\\Users\\gabri\\AppData\\Local\\Tabrika',
    );
  });

  it("names Windows' own programs by their full path in %SystemRoot%", () => {
    assert.equal(system32({ SystemRoot: 'D:\\Windows' }, 'whoami.exe'), 'D:\\Windows\\System32\\whoami.exe');
    assert.equal(system32({ SYSTEMROOT: 'C:\\WINDOWS' }, 'icacls.exe'), 'C:\\WINDOWS\\System32\\icacls.exe');
    for (const SystemRoot of [undefined, 'Windows', '\\Windows', 'D:\\Win', 'D:\\Windows\\..\\Temp', 'D:/Windows'])
      assert.equal(system32({ SystemRoot }, 'reg.exe'), 'C:\\Windows\\System32\\reg.exe', String(SystemRoot));
    assert.equal(regExe({ SystemRoot: 'C:\\Windows' }), 'C:\\Windows\\System32\\reg.exe');
    assert.equal(
      powershellExe({ SystemRoot: 'C:\\Windows' }),
      'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
    );
  });
});

describe('resolveCommand', () => {
  it('keeps the bare name on macOS, where nothing runs through a shell or from the current folder', () => {
    assert.deepEqual(resolveCommand('agent-browser', { system: 'darwin', path: '/opt/homebrew/bin' }), {
      file: 'agent-browser',
      prefix: [],
    });
  });

  it("runs the .exe agent-browser's postinstall .cmd names, which must be there", () => {
    const { lookup } = windows('C:\\npm', {
      'C:\\npm\\agent-browser.cmd': POSTINSTALL_SHIM,
      'C:\\npm\\node_modules\\agent-browser\\bin\\agent-browser.exe': '',
    });
    assert.deepEqual(resolveCommand('agent-browser', lookup), {
      file: 'C:\\npm\\node_modules\\agent-browser\\bin\\agent-browser.exe',
      prefix: [],
    });
    const missing = windows('C:\\npm', { 'C:\\npm\\agent-browser.cmd': POSTINSTALL_SHIM });
    assert.equal(
      resolveCommand('agent-browser', missing.lookup),
      'tabrika: C:\\npm\\agent-browser.cmd runs C:\\npm\\node_modules\\agent-browser\\bin\\agent-browser.exe, which is not there',
    );
  });

  it("runs npm's .cmd as this Node plus the script it names", () => {
    const { lookup } = windows(
      'C:\\npm',
      {
        'C:\\npm\\agent-browser.cmd': '"%dp0%\\node_modules\\agent-browser\\bin\\agent-browser.js" %*',
        'C:\\npm\\node_modules\\agent-browser\\bin\\agent-browser.js': '',
      },
      null,
    );
    const command = resolveCommand('agent-browser', lookup);
    assert.ok(typeof command !== 'string');
    assert.deepEqual(
      [command.file, ...argsOf(command, ['open', 'https://a.test/?x=1&y=%PATH%'])],
      [
        process.execPath,
        'C:\\npm\\node_modules\\agent-browser\\bin\\agent-browser.js',
        'open',
        'https://a.test/?x=1&y=%PATH%',
      ],
    );
    const shim = windows('C:\\Users\\me\\AppData\\Roaming\\npm', {
      'C:\\Users\\me\\AppData\\Roaming\\npm\\agent-browser.cmd': NPM_SHIM,
      'C:\\Users\\me\\AppData\\Roaming\\npm\\node_modules\\agent-browser\\bin\\agent-browser.js': '',
    });
    assert.deepEqual(resolveCommand('agent-browser', shim.lookup), {
      file: NODE,
      prefix: ['C:\\Users\\me\\AppData\\Roaming\\npm\\node_modules\\agent-browser\\bin\\agent-browser.js'],
    });
  });

  it("reads pnpm's and Corepack's .cmd, whose script sits beside its folder", () => {
    const { lookup } = windows('C:\\Users\\me\\AppData\\Local\\pnpm\\bin', {
      'C:\\Users\\me\\AppData\\Local\\pnpm\\bin\\pnpm.cmd': PNPM_SHIM,
      'C:\\Users\\me\\AppData\\Local\\pnpm\\pnpm\\bin\\pnpm.cjs': '',
    });
    assert.deepEqual(resolveCommand('pnpm', lookup), {
      file: NODE,
      prefix: ['C:\\Users\\me\\AppData\\Local\\pnpm\\pnpm\\bin\\pnpm.cjs'],
    });
    const corepack = windows('C:\\Program Files\\nodejs', {
      'C:\\Program Files\\nodejs\\pnpm.cmd': '"%~dp0\\node_modules\\corepack\\dist\\pnpm.js" %*\r\n',
      'C:\\Program Files\\nodejs\\node_modules\\corepack\\dist\\pnpm.js': '',
    });
    assert.deepEqual(resolveCommand('pnpm', corepack.lookup), {
      file: NODE,
      prefix: ['C:\\Program Files\\nodejs\\node_modules\\corepack\\dist\\pnpm.js'],
    });
  });

  it('takes an .exe as it is, and never searches the current folder, a relative entry or another computer', () => {
    const { lookup, looked } = windows('.;bin;;  ;\\tools;\\\\server\\share;C:relative;"C:\\Program Files\\Git\\cmd"', {
      'agent-browser.exe': '',
      'bin\\git.exe': '',
      'C:\\Program Files\\Git\\cmd\\git.exe': '',
    });
    assert.deepEqual(resolveCommand('git', lookup), { file: 'C:\\Program Files\\Git\\cmd\\git.exe', prefix: [] });
    assert.equal(
      resolveCommand('agent-browser', lookup),
      'tabrika: agent-browser is not installed (not found on PATH)',
    );
    assert.ok(looked.length > 0);
    assert.ok(
      looked.every((path) => path.startsWith('C:\\Program Files\\Git\\cmd\\')),
      looked.join(', '),
    );
    assert.deepEqual(searchedFolders('.;bin;;C:\\a;D:/b'), ['C:\\a', 'D:\\b']);
  });

  it("never searches a project's node_modules\\.bin, which pnpm, npm and npx put first, for any caller", () => {
    const path = [
      'C:\\work\\repo\\node_modules\\.bin',
      'C:/work/repo/NODE_MODULES/.BIN/',
      '"C:\\work\\other\\node_modules\\.bin\\"',
      'C:\\work\\repo\\node_modules\\.bin\\..\\.bin',
      'C:\\Program Files\\Git\\cmd',
      'C:\\work\\node_modules\\.binaries',
    ].join(';');
    assert.deepEqual(searchedFolders(path), ['C:\\Program Files\\Git\\cmd', 'C:\\work\\node_modules\\.binaries']);
    const { lookup, looked } = windows(path, {
      'C:\\work\\repo\\node_modules\\.bin\\git.exe': '',
      'C:\\work\\repo\\node_modules\\.bin\\git.cmd': '"%~dp0\\git.exe" %*',
      'C:\\Program Files\\Git\\cmd\\git.exe': '',
    });
    assert.deepEqual(resolveCommand('git', lookup), { file: 'C:\\Program Files\\Git\\cmd\\git.exe', prefix: [] });
    assert.ok(
      looked.every((file) => !/node_modules\\\.bin\\/i.test(file)),
      looked.join(', '),
    );
    // The updater's own lookup, through the saved tools, gets the same folders.
    const repo = windows('C:\\work\\repo\\node_modules\\.bin', { 'C:\\work\\repo\\node_modules\\.bin\\pnpm.exe': '' });
    assert.equal(cachedCommand('pnpm', {}, repo.lookup).command, 'tabrika: pnpm is not installed (not found on PATH)');
  });

  it('refuses a batch file, even when a later folder has the program', () => {
    assert.equal(
      resolveCommand('x', windows('C:\\tools', { 'C:\\tools\\x.bat': '' }).lookup),
      'tabrika: x is a batch file, which Tabrika does not run',
    );
    assert.equal(
      resolveCommand('x', windows('C:\\tools;C:\\later', { 'C:\\tools\\x.bat': '', 'C:\\later\\x.exe': '' }).lookup),
      'tabrika: x is a batch file, which Tabrika does not run',
    );
  });

  it('refuses a .cmd in any other form, and a name that is a path', () => {
    for (const text of [
      '@echo off\r\nfoo.exe %*\r\n',
      'node "C:\\elsewhere\\x.js" %*',
      '"%~dp0\\a.js" %*\r\n"%~dp0\\b.js" %*',
      '"%~dp0\\x.ps1" %*',
      '"%~dp0\\%OTHER%\\x.js" %*',
      '"%~dp0\\C:\\x.js" %*',
    ]) {
      assert.equal(
        resolveCommand('x', windows('C:\\tools', { 'C:\\tools\\x.cmd': text, 'C:\\x.js': '' }).lookup),
        'tabrika: C:\\tools\\x.cmd runs nothing Tabrika can run without a shell',
        text,
      );
    }
    assert.equal(
      resolveCommand('..\\x', windows('C:\\tools', { 'C:\\x.exe': '' }).lookup),
      'tabrika: ..\\x is not a program name Tabrika runs',
    );
  });

  it('names only the script a .cmd runs with its arguments', () => {
    assert.equal(shimTarget('"%dp0%\\node_modules\\a\\b.js" %*'), 'node_modules\\a\\b.js');
    assert.equal(shimTarget('"%~dp0\\..\\pnpm\\bin\\pnpm.cjs" %*'), '..\\pnpm\\bin\\pnpm.cjs');
    assert.equal(shimTarget('"%~dp0\\node.exe"  "%~dp0\\x.mjs" %*'), 'x.mjs');
    assert.equal(shimTarget('node "C:\\elsewhere\\x.js" %*'), undefined);
  });

  it('reads PATH whatever case a Windows environment gives its name', () => {
    assert.equal(pathOf({ Path: 'C:\\a' }), 'C:\\a');
    assert.equal(pathOf({ PATH: 'C:\\b' }), 'C:\\b');
    assert.equal(pathOf({}), '');
  });
});

describe('spawnOptions', () => {
  it('hides the window and never passes a shell, whatever it is given', () => {
    assert.deepEqual(spawnOptions(), { windowsHide: true });
    assert.deepEqual(spawnOptions({ cwd: 'C:\\x', stdio: 'ignore' }), {
      cwd: 'C:\\x',
      stdio: 'ignore',
      windowsHide: true,
    });
    const forced = spawnOptions({ shell: true, windowsHide: false, timeout: 5 } as never) as Record<string, unknown>;
    assert.equal(forced.windowsHide, true);
    assert.equal('shell' in forced, false);
    assert.equal(forced.timeout, 5);
  });

  it('runs a program with them, its output read as text', () => {
    const result = spawnSync(
      process.execPath,
      ['-e', 'process.stdout.write("ran")'],
      spawnOptions({ encoding: 'utf8' }),
    );
    const text: string = result.stdout;
    assert.equal(text, 'ran');
  });
});

describe('the tools found', () => {
  function memory(initial: Record<string, string> = {}): ToolsFiles & { files: Record<string, string> } {
    const files = { ...initial };
    return {
      files,
      read: (path) => files[path],
      write: (path, text) => {
        files[path] = text;
      },
    };
  }
  const home = 'C:\\Users\\gabri\\AppData\\Local\\Tabrika';
  const saved = `${home}\\${TOOLS_FILE}`;

  it('are saved in tools.json and read back', () => {
    const files = memory();
    const tools: Tools = { git: 'C:\\Program Files\\Git\\cmd\\git.exe', pnpm: 'C:\\pnpm\\pnpm.cjs' };
    writeTools(home, tools, files);
    assert.deepEqual(JSON.parse(files.files[saved] ?? ''), tools);
    assert.deepEqual(readTools(home, files), tools);
  });

  it('drop a file that is missing or not theirs, and any entry that is not a full path to a program', () => {
    assert.deepEqual(readTools(home, memory()), {});
    assert.deepEqual(readTools(home, memory({ [saved]: 'not json' })), {});
    assert.deepEqual(readTools(home, memory({ [saved]: '["C:\\\\x.exe"]' })), {});
    const mixed = JSON.stringify({
      git: 'C:\\Git\\git.exe',
      relative: 'bin\\x.exe',
      share: '\\\\server\\x.exe',
      script: 'C:\\x.bat',
      number: 3,
      '..\\up': 'C:\\x.exe',
    });
    assert.deepEqual(readTools(home, memory({ [saved]: mixed })), { git: 'C:\\Git\\git.exe' });
  });

  it('are used while their file is there, and found again when it is gone', () => {
    const files = { 'C:\\Git\\git.exe': '', 'C:\\New\\git.exe': '' };
    const { lookup } = windows('C:\\New', files);
    assert.deepEqual(cachedCommand('git', { git: 'C:\\Git\\git.exe' }, lookup), {
      command: { file: 'C:\\Git\\git.exe', prefix: [] },
      tools: { git: 'C:\\Git\\git.exe' },
      changed: false,
    });
    assert.deepEqual(cachedCommand('git', { git: 'C:\\Gone\\git.exe' }, lookup), {
      command: { file: 'C:\\New\\git.exe', prefix: [] },
      tools: { git: 'C:\\New\\git.exe' },
      changed: true,
    });
    assert.deepEqual(
      cachedCommand('pnpm', { pnpm: 'C:\\pnpm\\pnpm.cjs' }, windows('', { 'C:\\pnpm\\pnpm.cjs': '' }).lookup),
      {
        command: { file: NODE, prefix: ['C:\\pnpm\\pnpm.cjs'] },
        tools: { pnpm: 'C:\\pnpm\\pnpm.cjs' },
        changed: false,
      },
    );
    assert.deepEqual(cachedCommand('git', { git: 'C:\\Gone\\git.exe' }, windows('', {}).lookup), {
      command: 'tabrika: git is not installed (not found on PATH)',
      tools: {},
      changed: true,
    });
    assert.deepEqual(cachedCommand('git', {}, { system: 'darwin', path: '' }), {
      command: { file: 'git', prefix: [] },
      tools: {},
      changed: false,
    });
  });
});

describe('the Windows registry and PowerShell builders', () => {
  const env = {
    SystemRoot: 'C:\\Windows',
    LOCALAPPDATA: 'C:\\Users\\gabri\\AppData\\Local',
    USERPROFILE: 'C:\\Users\\gabri',
  };

  it('point each browser at the host under HKCU, as argument lists', () => {
    const manifest = 'C:\\Users\\gabri\\AppData\\Local\\Tabrika\\dev.tabrika.json';
    assert.deepEqual(
      NATIVE_HOST_BROWSERS.map((browser) => regAddHostArgs(browser, manifest)),
      ['Google\\Chrome', 'Microsoft\\Edge', 'BraveSoftware\\Brave-Browser', 'Chromium'].map((browser) => [
        'add',
        `HKCU\\Software\\${browser}\\NativeMessagingHosts\\${HOST_NAME}`,
        '/ve',
        '/t',
        'REG_SZ',
        '/d',
        manifest,
        '/f',
      ]),
    );
    assert.deepEqual(regDeleteHostArgs('Microsoft\\Edge'), ['delete', nativeHostKey('Microsoft\\Edge'), '/f']);
  });

  it('start the relay at sign-in from a Run value under 260 characters, with both paths quoted', () => {
    const starter = 'C:\\Users\\gabri\\AppData\\Local\\Tabrika\\app\\src\\relay\\start.ts';
    const run = runValue(NODE, starter, env);
    assert.deepEqual(run, { value: `"${NODE}" "%LOCALAPPDATA%\\Tabrika\\app\\src\\relay\\start.ts"` });
    assert.ok('value' in run && run.value.length < RUN_VALUE_LIMIT);
    assert.deepEqual(regAddRunArgs('value' in run ? run.value : ''), [
      'add',
      'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run',
      '/v',
      'TabrikaRelay',
      '/t',
      'REG_EXPAND_SZ',
      '/d',
      'value' in run ? run.value : '',
      '/f',
    ]);
    assert.deepEqual(regDeleteRunArgs(), [
      'delete',
      'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run',
      '/v',
      'TabrikaRelay',
      '/f',
    ]);
  });

  it('keep a % of a user folder out of the Run value, and refuse one left in it', () => {
    const percent = { LOCALAPPDATA: 'C:\\Users\\a%b\\AppData\\Local', USERPROFILE: 'C:\\Users\\a%b' };
    assert.deepEqual(
      runValue('C:\\Users\\a%b\\scoop\\node.exe', 'C:\\Users\\a%b\\AppData\\Local\\Tabrika\\app\\start.ts', percent),
      { value: '"%USERPROFILE%\\scoop\\node.exe" "%LOCALAPPDATA%\\Tabrika\\app\\start.ts"' },
    );
    assert.deepEqual(runValue('C:\\50%\\node.exe', 'C:\\Users\\a%b\\AppData\\Local\\Tabrika\\start.ts', percent), {
      problem: 'tabrika: C:\\50%\\node.exe has a % in it, which Windows would read as a variable at sign-in',
    });
    assert.deepEqual(runValue('node.exe', 'C:\\x\\start.ts', env), {
      problem: 'tabrika: node.exe is not a full path, which the sign-in start needs',
    });
    const long = `C:\\${'d'.repeat(240)}\\start.ts`;
    const refused = runValue(NODE, long, env);
    assert.ok('problem' in refused && /260 or more/.test(refused.problem), JSON.stringify(refused));
  });

  it('change the person’s PATH with values passed through the environment, never in the command', () => {
    const folder = "C:\\Users\\O'Neil $x\\AppData\\Local\\Tabrika\\bin";
    for (const make of [pathAddRun, pathRemoveRun]) {
      const run = make(folder, env);
      assert.ok(typeof run !== 'string');
      assert.equal(run.file, 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe');
      assert.equal(run.env.TABRIKA_BIN, folder);
      assert.equal(run.env.SystemRoot, 'C:\\Windows');
      assert.ok(
        run.args.every((arg) => !arg.includes("O'Neil") && !arg.includes('"')),
        run.args.join(' '),
      );
      assert.ok(run.args.at(-1)?.includes('$env:TABRIKA_BIN'));
    }
    assert.equal(pathAddRun('C:\\a;b\\bin', env), 'tabrika: C:\\a;b\\bin has a ; in it, which PATH cannot hold');
    assert.equal(pathRemoveRun('bin', env), 'tabrika: bin is not a full path');
  });

  it('put text on the clipboard and show a notification from the environment alone', () => {
    const hostile = '"; Remove-Item -Recurse C:\\ ; $(calc) `';
    const clip = clipboardRun(hostile, env);
    assert.equal(clip.env.TABRIKA_CLIP, hostile);
    const toast = toastRun(hostile, `${hostile} 2`, env);
    assert.equal(toast.env.TABRIKA_TOAST_TITLE, hostile);
    assert.equal(toast.env.TABRIKA_TOAST_TEXT, `${hostile} 2`);
    for (const run of [clip, toast]) {
      assert.equal(run.file, powershellExe(env));
      assert.ok(
        run.args.every((arg) => !arg.includes('Remove-Item') && !arg.includes('"')),
        run.args.join(' '),
      );
    }
  });
});

describe('who runs this', () => {
  const groups = (level: string) =>
    [
      '"Everyone","Well-known group","S-1-1-0","Mandatory group, Enabled by default, Enabled group"',
      '"BUILTIN\\Administrators","Alias","S-1-5-32-544","Group used for deny only"',
      `"Mandatory Label\\Some Level","Label","${level}",""`,
    ].join('\r\n');
  const reader = (outputs: Record<string, string | undefined>) => {
    const asked: string[][] = [];
    return {
      asked,
      read: (args: readonly string[]) => {
        asked.push([...args]);
        return outputs[args[0] ?? ''];
      },
    };
  };

  it('stops setup and the relay run as administrator on Windows', () => {
    const elevated = reader({ '/groups': groups('S-1-16-12288') });
    assert.equal(elevationRefusal('win32', elevated.read), ELEVATED);
    assert.equal(ELEVATED, 'tabrika: run this in a normal window, not as administrator');
    assert.deepEqual(elevated.asked, [[...WHOAMI_GROUPS]]);
    assert.equal(elevationRefusal('win32', reader({ '/groups': groups('S-1-16-16384') }).read), ELEVATED);
    assert.equal(elevationRefusal('win32', reader({ '/groups': groups('S-1-16-8192') }).read), undefined);
    assert.equal(isElevated(reader({ '/groups': groups('S-1-16-8192') }).read), false);
  });

  it('stops them too when whoami gives no level, and asks nothing on macOS', () => {
    assert.equal(elevationRefusal('win32', reader({}).read), ELEVATION_UNKNOWN);
    assert.equal(
      elevationRefusal('win32', reader({ '/groups': '"Everyone","Well-known group","S-1-1-0",""' }).read),
      ELEVATION_UNKNOWN,
    );
    const mac = reader({ '/groups': groups('S-1-16-12288') });
    assert.equal(elevationRefusal('darwin', mac.read), undefined);
    assert.deepEqual(mac.asked, []);
  });

  it('reads the person’s SID, whatever the name beside it', () => {
    const sid = 'S-1-5-21-1004336348-1177238915-682003330-1001';
    const user = reader({ '/user': `"desktop-1\\gabri","${sid}"\r\n` });
    assert.equal(currentSid(user.read), sid);
    assert.deepEqual(user.asked, [[...WHOAMI_USER]]);
    assert.equal(parseUserSid(`"DESKTOP-1\\Klein, ""G"" Zo\uFFFD","${sid}"`), sid);
    assert.equal(parseUserSid('"desktop-1\\gabri","not a sid"'), undefined);
    assert.equal(parseUserSid(`"a","${sid}"\n"b","${sid}"`), undefined);
    assert.equal(currentSid(reader({}).read), undefined);
    assert.equal(parseIntegrity(groups('S-1-16-8192')), 8192);
  });
});
