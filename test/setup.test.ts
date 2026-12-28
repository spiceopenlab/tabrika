import assert from 'node:assert/strict';
import {
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, relative } from 'node:path';
import { describe, it } from 'node:test';
import { appPathArgs, browserCandidates, findBrowser, INSTALLABLE, regDefault } from '../installer/src/browsers.ts';
import { agentName } from '../src/cli/agent-name.ts';
import { steps } from '../src/cli/install.ts';
import { agentBrowserProblem, windowsPathAdvice } from '../src/cli/prerequisites.ts';
import {
  isWithin,
  makePrivateFolders,
  markRelayStarted,
  mayStartRelay,
  openBrowserRun,
  othersWhoCanRead,
  outsideProfile,
  RELAY_START_MS,
  type SecretFiles,
  sameDrive,
  secretPlaceProblem,
  toolCommand,
  toolPath,
  writeSecretFile,
} from '../src/cli/windows.ts';
import type { AclPlace } from '../src/platform/acl.ts';
import { type Env, windowsFolders } from '../src/platform/system.ts';
import type { Run } from '../src/platform/windows.ts';
import { extensionId, hostManifest, hostScript, launchAgent, trustedExtensions } from '../src/setup/files.ts';
import {
  codeFolders,
  installedParts,
  leftToPerson,
  leftToPersonOnWindows,
  listing,
  removeParts,
  removeWindowsParts,
  stateProblem,
  type WindowsPart,
  windowsParts,
} from '../src/setup/uninstall.ts';
import {
  batchPath,
  commandCmd,
  commandSh,
  hostBat,
  isTabrikaSkill,
  linksTo,
  onPath,
  type WindowsSetup,
  windowsSetup,
} from '../src/setup/windows.ts';

describe('setup files', () => {
  it('gives the extension the id its key fixes, whoever loads it', () => {
    const { key } = JSON.parse(readFileSync(new URL('../extension/manifest.json', import.meta.url), 'utf8'));
    assert.equal(extensionId(key), 'kiccmdmdcjmpgmpephebbgcpliooogcp');
  });

  it('lets only the extension start the host', () => {
    const manifest = JSON.parse(hostManifest('/h/host', ['abc']));
    assert.deepEqual(manifest.allowed_origins, ['chrome-extension://abc/']);
    assert.equal(manifest.path, '/h/host');
  });

  it('quotes paths in the host script and the LaunchAgent', () => {
    assert.match(hostScript("/a b/it's/node", '/x/main.ts'), /exec '\/a b\/it'\\''s\/node' '\/x\/main.ts'/);
    assert.match(launchAgent({ node: '/n', entry: '/a&b', folder: '/f', log: '/l' }), /<string>\/a&amp;b<\/string>/);
  });
});

describe('the extensions that may start the host', () => {
  /** The id of the copy loaded from the folder, and one a store may give. */
  const FOLDER = 'kiccmdmdcjmpgmpephebbgcpliooogcp';
  const STORE = 'abcdefghijklmnopabcdefghijklmnop';
  const REPOSITORY = join(import.meta.dirname, '..');

  /** What setup reads in a code folder whose `store/id.txt` holds this text; none for undefined. */
  function trusted(id: string | undefined): string[] | string {
    const root = mkdtempSync(join(tmpdir(), 'tabrika-ids-'));
    try {
      mkdirSync(join(root, 'extension'));
      mkdirSync(join(root, 'store'));
      writeFileSync(
        join(root, 'extension/manifest.json'),
        readFileSync(join(REPOSITORY, 'extension/manifest.json'), 'utf8'),
      );
      if (id !== undefined) writeFileSync(join(root, 'store/id.txt'), id);
      return trustedExtensions(root);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }

  it("is the folder copy alone while store/id.txt is empty, and the store's too once it names one", () => {
    for (const empty of ['', '\n', ' \r\n', undefined]) assert.deepEqual(trusted(empty), [FOLDER]);
    for (const one of [STORE, `${STORE}\n`, `${STORE}\r\n`]) assert.deepEqual(trusted(one), [FOLDER, STORE]);
    assert.deepEqual(trusted(FOLDER), [FOLDER], 'the same id twice is one');
    assert.equal(trustedExtensions(REPOSITORY)[0], FOLDER, "this folder's own files are good");
  });

  it('is nobody, and setup stops, when store/id.txt holds anything but one id: 32 letters a to p', () => {
    const wrong = [
      ...['a', STORE.slice(1), `${STORE}a`, STORE.replace('a', 'q'), STORE.toUpperCase(), '*'],
      ...[`chrome-extension://${STORE}/`, `${STORE}\n${STORE}`, `${STORE} ${FOLDER}`, '\ufeff'.concat(STORE, '!')],
    ];
    for (const text of wrong) {
      const said = trusted(text);
      assert.equal(typeof said, 'string', JSON.stringify(text));
      assert.match(String(said), /^tabrika: store\/id\.txt .*32 letters, a to p/);
      assert.ok(!String(said).includes('\n'), 'one line');
    }
  });

  it('is written for the browsers on both systems, one origin each', () => {
    const origins = [`chrome-extension://${FOLDER}/`, `chrome-extension://${STORE}/`];
    assert.deepEqual(JSON.parse(hostManifest('/h/host', [FOLDER, STORE])).allowed_origins, origins);
    const plan = setupFor('C:\\Users\\gabri', NODE, {}, [FOLDER, STORE]);
    if (typeof plan === 'string') throw new Error(plan);
    assert.deepEqual(JSON.parse(fileText(plan, 'dev.tabrika.json')).allowed_origins, origins);
    assert.deepEqual(
      JSON.parse(fileText(made('C:\\Users\\gabri'), 'dev.tabrika.json')).allowed_origins,
      origins.slice(0, 1),
    );
  });
});

describe('agentName', () => {
  it('names the agent after TABRIKA_AGENT, else the Claude Code session, else the herdr pane, else the folder', () => {
    assert.equal(agentName({ TABRIKA_AGENT: 'sub 1', CLAUDE_CODE_SESSION_ID: 'abcdef1234' }, '/x'), 'tabrika-sub-1');
    assert.equal(agentName({ CLAUDE_CODE_SESSION_ID: 'abcdef1234' }, '/x'), 'tabrika-abcdef12');
    assert.match(agentName({ HERDR_PANE_ID: 'w1:p1' }, '/x'), /^tabrika-[0-9a-f]{8}$/);
    assert.notEqual(agentName({}, '/x'), agentName({}, '/y'));
    assert.equal(agentName({ TABRIKA_AGENT: 'x'.repeat(100) }, '/x').length, 64);
  });
});

/** The hubs, the devices and an upload as the relay keeps them, and beside each a file of the person's whose name only
 * starts the same. */
function lists(state: string): void {
  writeFileSync(join(state, 'hubs.json'), '{"v":1,"hubs":[]}\n');
  writeFileSync(join(state, 'devices.json'), '{"v":1,"homes":[]}\n');
  mkdirSync(join(state, 'uploads/p1/a1'), { recursive: true });
  writeFileSync(join(state, 'uploads/p1/a1/plan.pdf'), 'sent by an agent');
  for (const own of ['hubs.json.txt', 'my-devices.json', 'uploads.txt']) writeFileSync(join(state, own), 'mine');
}

/** The three are gone, and the person's files beside them are not. */
function listsGone(state: string): void {
  for (const name of ['hubs.json', 'devices.json', 'uploads']) assert.ok(!existsSync(join(state, name)), name);
  for (const own of ['hubs.json.txt', 'my-devices.json', 'uploads.txt']) assert.ok(existsSync(join(state, own)), own);
}

describe('tabrika uninstall', () => {
  /** A home folder with Tabrika installed from `<home>/.tabrika/app`, and things of other programs' and the person's. */
  function mac(): { user: string; state: string; root: string; library: string } {
    const user = realpathSync(mkdtempSync(join(tmpdir(), 'tabrika-uninstall-')));
    const state = join(user, '.tabrika');
    const root = join(state, 'app');
    const library = join(user, 'Library');
    mkdirSync(join(root, 'src/cli'), { recursive: true });
    mkdirSync(join(root, 'src/mcp'), { recursive: true });
    mkdirSync(join(root, 'skills/tabrika'), { recursive: true });
    writeFileSync(join(root, 'src/cli/main.ts'), '');
    writeFileSync(join(state, 'token'), 'secret');
    writeFileSync(join(state, 'memory.json'), '{}');
    mkdirSync(join(state, 'agents'));
    // Tabrika's own driver: the file that picks it, and an agent's host file and its tabs
    writeFileSync(join(state, 'driver'), 'own\n');
    writeFileSync(join(state, 'agents/tabrika-a.driver.json'), '{}');
    writeFileSync(join(state, 'agents/tabrika-a.driver-tabs.json'), '{}');
    lists(state);
    mkdirSync(join(state, 'update-pnpm-a1B2c3/bin'), { recursive: true }); // an update did not finish: its pnpm
    writeFileSync(join(state, 'update-unfinished'), '{}'); // and its mark
    writeFileSync(join(state, 'update.lock.taking'), ''); // an update died as it took a lock over
    writeFileSync(join(state, 'update.lock.4321'), ''); // and one of 0.22.0, as it did
    writeFileSync(join(state, 'update.lock.notes'), "the person's own file");
    writeFileSync(join(state, 'update-pnpm-notes.txt'), "the person's own file");
    writeFileSync(join(state, 'notes.txt'), "the person's own file");
    mkdirSync(join(library, 'LaunchAgents'), { recursive: true });
    writeFileSync(join(library, 'LaunchAgents/dev.tabrika.relay.plist'), '<plist/>');
    const chrome = join(library, 'Application Support/Google/Chrome/NativeMessagingHosts');
    const brave = join(library, 'Application Support/BraveSoftware/Brave-Browser/NativeMessagingHosts');
    mkdirSync(chrome, { recursive: true });
    mkdirSync(brave, { recursive: true });
    writeFileSync(join(chrome, 'dev.tabrika.json'), JSON.stringify({ name: 'dev.tabrika' }));
    writeFileSync(join(brave, 'dev.tabrika.json'), JSON.stringify({ name: 'someone.else' }));
    mkdirSync(join(user, '.local/bin'), { recursive: true });
    symlinkSync(join(root, 'src/cli/main.ts'), join(user, '.local/bin/tabrika'));
    mkdirSync(join(user, '.claude/skills'), { recursive: true });
    symlinkSync(join(root, 'skills/tabrika'), join(user, '.claude/skills/tabrika'));
    mkdirSync(join(user, '.codex/skills/tabrika'), { recursive: true }); // a folder of the person's own
    mkdirSync(join(user, 'other/skills/tabrika'), { recursive: true });
    mkdirSync(join(user, '.agents/skills'), { recursive: true });
    symlinkSync(join(user, 'other/skills/tabrika'), join(user, '.agents/skills/tabrika')); // another project's
    mkdirSync(join(library, 'Logs'), { recursive: true });
    writeFileSync(join(library, 'Logs/tabrika-relay.log'), '');
    return { user, state, root, library };
  }

  it("finds only Tabrika's own files and links, and keeps the code folder and everything else", () => {
    const { user, state, root, library } = mac();
    try {
      const parts = installedParts({ user, state, root });
      assert.deepEqual(parts.map(({ path }) => relative(user, path)).sort(), [
        '.claude/skills/tabrika',
        '.local/bin/tabrika',
        '.tabrika/agents',
        '.tabrika/devices.json',
        '.tabrika/driver',
        '.tabrika/hubs.json',
        '.tabrika/memory.json',
        '.tabrika/token',
        '.tabrika/update-pnpm-a1B2c3',
        '.tabrika/update-unfinished',
        '.tabrika/update.lock.4321',
        '.tabrika/update.lock.taking',
        '.tabrika/uploads',
        'Library/Application Support/Google/Chrome/NativeMessagingHosts/dev.tabrika.json',
        'Library/LaunchAgents/dev.tabrika.relay.plist',
        'Library/Logs/tabrika-relay.log',
      ]);
      const ran: string[] = [];
      const { done, failed } = removeParts(parts, { uid: 501, state, root }, (command, args) => {
        ran.push([command, ...args].join(' '));
        if (command === 'claude' && args[1] === 'get')
          return { ok: true, out: `tabrika: node ${root}/src/mcp/main.ts` };
        if (command === 'codex' && args[1] === 'get') return { ok: true, out: 'tabrika: npx some-other-server' };
        return { ok: true, out: '' };
      });
      assert.equal(ran[0], 'launchctl bootout gui/501/dev.tabrika.relay');
      assert.ok(ran.includes('claude mcp remove --scope user tabrika'));
      assert.ok(!ran.includes('codex mcp remove tabrika'), "another program's server named tabrika stays");
      assert.ok(done.includes('removed the tabrika MCP server from Claude Code'));
      assert.deepEqual(failed, []);
      assert.deepEqual(installedParts({ user, state, root }), []);
      for (const name of ['driver', 'agents/tabrika-a.driver.json', 'agents/tabrika-a.driver-tabs.json']) {
        assert.ok(!existsSync(join(state, name)), `${name} is removed`);
      }
      assert.ok(existsSync(join(root, 'src/cli/main.ts')), 'the code folder stays');
      assert.ok(existsSync(join(state, 'notes.txt')), "the person's file in the state folder stays");
      listsGone(state);
      assert.ok(existsSync(join(library, 'Application Support/BraveSoftware/Brave-Browser/NativeMessagingHosts')));
      assert.ok(existsSync(join(user, '.codex/skills/tabrika')), "the person's own folder stays");
      assert.ok(lstatSync(join(user, '.agents/skills/tabrika')).isSymbolicLink(), "another project's link stays");
      // what stays is said whole: the extension, the code with an older copy set aside beside it, and npm's packages
      mkdirSync(`${root}.old-0.23.0`);
      mkdirSync(`${root}.old-notes`); // the person's own
      const left = leftToPerson(root).join('\n');
      assert.match(left, /click Remove on Tabrika's card/);
      assert.ok(left.includes(`rm -rf "${root}" "${root}.old-0.23.0"`), left);
      assert.doesNotMatch(left, /old-notes/);
      assert.match(left, /npm uninstall --global tabrika\b/);
      assert.match(left, /npm uninstall --global agent-browser/);
    } finally {
      rmSync(user, { recursive: true, force: true });
    }
  });

  it('names the hubs, the devices and the files agents sent before it removes them, with what to do first', () => {
    const { user, state, root } = mac();
    try {
      const lines = listing(installedParts({ user, state, root }));
      const after = (name: string) => lines[lines.findIndex((line) => line.endsWith(`: ${join(state, name)}`)) + 1];
      const line = (name: string) => lines.find((each) => each.endsWith(`: ${join(state, name)}`)) ?? '';
      assert.match(line('hubs.json'), /^ {2}your list of hubs: /);
      assert.match(after('hubs.json') ?? '', /^ {4}Note their addresses first \(`tabrika meeting-point` shows them\)/);
      assert.match(line('devices.json'), /^ {2}the phones and other browsers you added: /);
      assert.match(after('devices.json') ?? '', /^ {4}Remove each on Tabrika's page first/);
      assert.match(line('uploads'), /^ {2}copies of the files paired agents sent to upload: /);
      assert.equal(line('token'), `  Tabrika's state (token, memory, settings): ${join(state, 'token')}`, 'as before');
      assert.doesNotMatch(after('token') ?? '', /^ {4}/, 'nothing to say of the rest');
    } finally {
      rmSync(user, { recursive: true, force: true });
    }
  });

  it('leaves what a link named uploads points at, and a code folder kept inside it', () => {
    const { user, state, root } = mac();
    try {
      const theirs = join(user, 'photos');
      mkdirSync(theirs);
      writeFileSync(join(theirs, 'one.jpg'), 'x');
      rmSync(join(state, 'uploads'), { recursive: true, force: true });
      symlinkSync(theirs, join(state, 'uploads'));
      removeParts(installedParts({ user, state, root }), { uid: 501, state, root }, () => ({ ok: true, out: '' }));
      assert.equal(lstatSync(join(state, 'uploads'), { throwIfNoEntry: false }), undefined, 'the link goes');
      assert.ok(existsSync(join(theirs, 'one.jpg')), 'never what it points at');
      const odd = join(state, 'uploads/app');
      mkdirSync(odd, { recursive: true });
      const paths = installedParts({ user, state, root: odd }).map(({ path }) => path);
      assert.ok(!paths.includes(join(state, 'uploads')), 'the code folder stays, wherever it is');
    } finally {
      rmSync(user, { recursive: true, force: true });
    }
  });

  it('keeps the relay job when the relay cannot be stopped, and says so', () => {
    const { user, state, root, library } = mac();
    try {
      const { failed } = removeParts(
        installedParts({ user, state, root }),
        { uid: 501, state, root },
        (_command, args) => ({
          ok: args[0] === 'print', // loaded, and bootout fails
          out: '',
        }),
      );
      assert.match(failed.join('\n'), /could not stop the relay/);
      assert.ok(existsSync(join(library, 'LaunchAgents/dev.tabrika.relay.plist')));
    } finally {
      rmSync(user, { recursive: true, force: true });
    }
  });

  it('leaves a state folder that is the home folder, holds it, is the code folder, or reaches it by a link', () => {
    const { user, state, root } = mac();
    try {
      writeFileSync(join(user, 'token'), "the person's own file named token");
      for (const odd of [user, dirname(user), root]) {
        assert.ok(stateProblem({ user, state: odd, root }) !== undefined, odd);
        assert.ok(!installedParts({ user, state: odd, root }).some(({ path }) => dirname(path) === odd), odd);
      }
      // a state folder reached through a link keeps the code folder inside it
      const linked = join(user, 'linked-state');
      symlinkSync(state, linked);
      const parts = installedParts({ user, state: linked, root }).map(({ path }) => relative(linked, path));
      assert.ok(parts.includes('token') && !parts.some((path) => path.startsWith('app')));
    } finally {
      rmSync(user, { recursive: true, force: true });
    }
  });
});

describe("setup's files on macOS, byte for byte", () => {
  it('writes the same host script, manifest and LaunchAgent as before', () => {
    assert.equal(
      hostScript('/usr/local/bin/node', "/Users/some one/it's/src/host/main.ts"),
      "#!/bin/sh\n# The Tabrika native messaging host, written by Tabrika's setup.\nexec '/usr/local/bin/node' '/Users/some one/it'\\''s/src/host/main.ts'\n",
    );
    assert.equal(
      hostManifest('/Users/someone/.tabrika/host', ['kiccmdmdcjmpgmpephebbgcpliooogcp']),
      `{
  "name": "dev.tabrika",
  "description": "Links the Tabrika extension to the Tabrika relay on this computer.",
  "path": "/Users/someone/.tabrika/host",
  "type": "stdio",
  "allowed_origins": [
    "chrome-extension://kiccmdmdcjmpgmpephebbgcpliooogcp/"
  ]
}
`,
    );
    assert.equal(
      launchAgent({ node: '/opt/node', entry: '/a/src/relay/main.ts', folder: '/a', log: '/L/tabrika-relay.log' }),
      `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<!-- The Tabrika relay, written by Tabrika's setup. -->
<plist version="1.0">
<dict>
  <key>Label</key><string>dev.tabrika.relay</string>
  <key>ProgramArguments</key>
  <array>
    <string>/opt/node</string>
    <string>/a/src/relay/main.ts</string>
  </array>
  <key>WorkingDirectory</key><string>/a</string>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>10</integer>
  <key>StandardOutPath</key><string>/L/tabrika-relay.log</string>
  <key>StandardErrorPath</key><string>/L/tabrika-relay.log</string>
</dict>
</plist>
`,
    );
  });
});

const NODE = 'C:\\Program Files\\nodejs\\node.exe';

/** A Windows environment for a profile folder. */
function windowsEnv(profile: string): Env {
  return {
    SystemRoot: 'C:\\Windows',
    USERPROFILE: profile,
    LOCALAPPDATA: `${profile}\\AppData\\Local`,
    Path: 'C:\\Windows\\System32;C:\\Program Files\\nodejs',
  };
}

/** What setup makes on Windows for a person with this profile folder, Tabrika installed where the installer puts it. */
function setupFor(
  profile: string,
  node = NODE,
  extra: Partial<Env> = {},
  extensions: readonly string[] = ['kiccmdmdcjmpgmpephebbgcpliooogcp'],
): WindowsSetup | string {
  const env = { ...windowsEnv(profile), ...extra };
  const folders = windowsFolders(env, profile);
  return windowsSetup({
    root: `${folders.root}\\app`,
    node,
    env,
    profile,
    folders,
    home: folders.home,
    extensions,
  });
}

function made(profile: string, node = NODE): WindowsSetup {
  const plan = setupFor(profile, node);
  if (typeof plan === 'string') throw new Error(plan);
  return plan;
}

const fileText = (plan: WindowsSetup, name: string): string => {
  const file = plan.files.find(({ path }) => path.endsWith(`\\${name}`));
  if (file === undefined) throw new Error(`no ${name}`);
  return file.text;
};

/** What a batch file must be for cmd.exe: ASCII, no byte order mark, CRLF after every line, `@echo off` first. */
function assertBatch(text: string): void {
  assert.match(text, /^@echo off\r\n/);
  assert.ok(/^[\x20-\x7e\r\n]*$/.test(text), 'ASCII only');
  assert.ok(!text.startsWith('\ufeff'));
  assert.equal(text.replaceAll('\r\n', '').includes('\n'), false, 'CRLF line ends');
  assert.ok(text.endsWith('\r\n'));
}

describe('setup on Windows', () => {
  it('writes host.bat as cmd.exe reads it: ASCII, CRLF, @echo off first, both paths quoted', () => {
    for (const profile of ['C:\\Users\\gabri', 'C:\\Users\\Gabriel Klein']) {
      const host = fileText(made(profile), 'host.bat');
      assertBatch(host);
      assert.equal(
        host,
        '@echo off\r\n' +
          "rem The Tabrika native messaging host, written by Tabrika's setup.\r\n" +
          'setlocal DisableDelayedExpansion\r\n' +
          `"${NODE}" "${profile}\\AppData\\Local\\Tabrika\\app\\src\\host\\main.ts" & exit /b\r\n`,
      );
    }
  });

  it('doubles each % of a path, and writes a path that is not ASCII from %LOCALAPPDATA%', () => {
    const percent = fileText(made('C:\\Users\\a%b'), 'host.bat');
    assertBatch(percent);
    assert.ok(percent.includes('"C:\\Users\\a%%b\\AppData\\Local\\Tabrika\\app\\src\\host\\main.ts"'));
    const accent = fileText(made('C:\\Users\\Zoë'), 'host.bat');
    assertBatch(accent);
    assert.ok(accent.includes(`"${NODE}" "%LOCALAPPDATA%\\Tabrika\\app\\src\\host\\main.ts"`));
    // Node of a person's own install under %LOCALAPPDATA% is written from it too
    const local = made('C:\\Users\\Zoë', 'C:\\Users\\Zoë\\AppData\\Local\\fnm\\node.exe');
    assert.ok(fileText(local, 'host.bat').includes('"%LOCALAPPDATA%\\fnm\\node.exe"'));
  });

  it('stops, naming it, on a path that is not ASCII outside %LOCALAPPDATA%', () => {
    const plan = setupFor('C:\\Users\\gabri', 'D:\\Programmes\\nœud\\node.exe');
    assert.equal(typeof plan, 'string');
    assert.match(String(plan), /D:\\Programmes\\nœud\\node\.exe has letters a batch file cannot hold/);
    assert.deepEqual(batchPath('C:\\Zoë\\x', { LOCALAPPDATA: 'C:\\Users\\a\\AppData\\Local' }), {
      problem:
        'tabrika: C:\\Zoë\\x has letters a batch file cannot hold and is not in %LOCALAPPDATA%: move it to a folder whose name has only A to Z, digits and punctuation',
    });
    assert.ok('problem' in batchPath('relative\\node.exe', {}));
    assert.ok('problem' in hostBat(NODE, '\\\\server\\share\\main.ts', {}));
  });

  it('writes the manifest as on macOS, naming host.bat', () => {
    const plan = made('C:\\Users\\gabri');
    const manifest = JSON.parse(fileText(plan, 'dev.tabrika.json'));
    assert.equal(manifest.path, 'C:\\Users\\gabri\\AppData\\Local\\Tabrika\\host.bat');
    assert.equal(manifest.path, plan.host);
    assert.deepEqual(manifest.allowed_origins, ['chrome-extension://kiccmdmdcjmpgmpephebbgcpliooogcp/']);
    assert.equal(fileText(plan, 'dev.tabrika.json'), hostManifest(plan.host, ['kiccmdmdcjmpgmpephebbgcpliooogcp']));
  });

  it("registers the host under HKCU for Chrome, Edge, Brave and Chromium, as reg's argument lists", () => {
    const plan = made('C:\\Users\\gabri');
    const manifest = 'C:\\Users\\gabri\\AppData\\Local\\Tabrika\\dev.tabrika.json';
    const hosts = plan.runs.filter(({ run }) => run.args.includes('/ve')).map(({ run }) => run);
    assert.deepEqual(
      hosts.map(({ args }) => args),
      ['Google\\Chrome', 'Microsoft\\Edge', 'BraveSoftware\\Brave-Browser', 'Chromium'].map((browser) => [
        'add',
        `HKCU\\Software\\${browser}\\NativeMessagingHosts\\dev.tabrika`,
        '/ve',
        '/t',
        'REG_SZ',
        '/d',
        manifest,
        '/f',
      ]),
    );
    for (const { file } of hosts) assert.equal(file, 'C:\\Windows\\System32\\reg.exe');
  });

  it('starts the relay at sign-in from a REG_EXPAND_SZ Run value that quotes node.exe and the starter', () => {
    const plan = made('C:\\Users\\Gabriel Klein');
    const run = plan.runs.find(({ run }) => run.args.includes('TabrikaRelay'))?.run;
    assert.ok(run !== undefined);
    const value = run.args[run.args.indexOf('/d') + 1] ?? '';
    assert.deepEqual(run.args.slice(0, 6), [
      'add',
      'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run',
      '/v',
      'TabrikaRelay',
      '/t',
      'REG_EXPAND_SZ',
    ]);
    assert.equal(value, `"${NODE}" "%LOCALAPPDATA%\\Tabrika\\app\\src\\relay\\start.ts"`);
    assert.ok(value.length < 260);
    const long = setupFor('C:\\Users\\gabri', `C:\\${'n'.repeat(250)}\\node.exe`);
    assert.match(String(long), /Windows skips one of 260 or more/);
  });

  it("puts the command's folder on the person's PATH through PowerShell's environment, never its script", () => {
    const plan = made('C:\\Users\\gabri');
    const bin = 'C:\\Users\\gabri\\AppData\\Local\\Tabrika\\bin';
    const path = plan.runs.at(-1)?.run;
    assert.ok(path !== undefined);
    assert.equal(path.file, 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe');
    assert.equal(path.env.TABRIKA_BIN, bin);
    assert.ok(!path.args.join(' ').includes(bin));
    assert.equal(plan.bin, bin);
    assert.equal(plan.command, `${bin}\\tabrika.cmd`);
  });

  it('writes tabrika.cmd for PowerShell and cmd and a tabrika sh script for Git Bash, both running Node on the CLI', () => {
    const plan = made('C:\\Users\\a%b');
    const cmd = fileText(plan, 'tabrika.cmd');
    assertBatch(cmd);
    assert.equal(
      cmd,
      '@echo off\r\n' +
        "rem The tabrika command, written by Tabrika's setup.\r\n" +
        `goto #_undefined_# 2>nul || title %COMSPEC% & "${NODE}" "C:\\Users\\a%%b\\AppData\\Local\\Tabrika\\app\\src\\cli\\main.ts" %*\r\n`,
    );
    // PowerShell gets 0 from a batch that ends with `exit /b` and no number, whatever Node ended with
    assert.doesNotMatch(cmd, /exit \/b\r/);
    // and nothing follows that line, which cmd.exe would read from a file rewritten meanwhile
    assert.match(cmd, /%\*\r\n$/);
    assert.equal(
      fileText(plan, 'tabrika'),
      "#!/bin/sh\n# The tabrika command for Git Bash, written by Tabrika's setup.\n" +
        "exec 'C:/Program Files/nodejs/node.exe' 'C:/Users/a%b/AppData/Local/Tabrika/app/src/cli/main.ts' \"$@\"\n",
    );
    assert.match(commandSh("C:\\it's\\node.exe", 'C:\\x\\main.ts'), /exec 'C:\/it'\\''s\/node\.exe'/);
    assert.ok('problem' in commandCmd(NODE, 'D:\\Zoë\\main.ts', {}));
  });

  it("refuses Tabrika's folder, its state folder or the code folder outside the person's profile", () => {
    const redirected = setupFor('C:\\Users\\gabri', NODE, { LOCALAPPDATA: 'D:\\Local' });
    assert.match(String(redirected), /D:\\Local\\Tabrika is outside your profile folder \(C:\\Users\\gabri\)/);
    const elsewhere = setupFor('C:\\Users\\gabri', NODE, { TABRIKA_HOME: 'C:\\Tabrika' });
    assert.match(String(elsewhere), /C:\\Tabrika is outside your profile folder/);
    const env = windowsEnv('C:\\Users\\gabri');
    const folders = windowsFolders(env, 'C:\\Users\\gabri');
    const clone = windowsSetup({
      root: 'C:\\src\\tabrika',
      node: NODE,
      env,
      profile: 'C:\\Users\\gabri',
      folders,
      home: folders.home,
      extensions: ['x'],
    });
    assert.match(String(clone), /the code folder C:\\src\\tabrika is outside your profile folder/);
    // the install gives the folder its list before the token: never one outside the profile, nothing made there
    const seen: string[][] = [];
    const refused = makePrivateFolders(['D:\\Tabrika'], 'C:\\Users\\gabri', 'S-1-5-21-1-2-3-1001', (args) => {
      seen.push([...args]);
      return true;
    });
    assert.match(String(refused), /D:\\Tabrika is outside your profile folder/);
    assert.deepEqual(seen, []);
  });

  it("gives a folder its list when it is new or lets others in, and leaves one already the person's alone", () => {
    const ME = 'S-1-5-21-1-2-3-1001';
    const mine = `D:PAI(A;OICI;FA;;;${ME})(A;OICI;FA;;;SY)`;
    const profile = realpathSync(mkdtempSync(join(tmpdir(), 'tabrika-profile-')));
    try {
      const folder = join(profile, 'AppData', 'Local', 'Tabrika');
      let list = mine;
      const seen: string[][] = [];
      const icacls = fakeIcacls(() => list, true, seen);
      // setting the list makes it the person's
      const run = (args: readonly string[]): boolean => {
        if (args.includes('/inheritance:r')) list = mine;
        return icacls.run(args);
      };
      const sets = () => seen.filter((args) => args.includes('/inheritance:r')).map(([path]) => path);
      assert.equal(makePrivateFolders([folder], profile, ME, run, icacls.acl), undefined);
      assert.ok(existsSync(folder));
      assert.deepEqual(sets(), [folder], 'a new folder is given its list');
      seen.length = 0;
      assert.equal(makePrivateFolders([folder], profile, ME, run, icacls.acl), undefined);
      assert.deepEqual(sets(), [], 'an update reads the list and rewrites nothing the folder holds');
      assert.ok(seen.some((args) => args[1] === '/save'));
      list = `D:AI(A;OICI;FA;;;${ME})(A;ID;FR;;;BU)`;
      seen.length = 0;
      assert.equal(makePrivateFolders([folder], profile, ME, run, icacls.acl), undefined);
      assert.deepEqual(sets(), [folder], 'a folder that lets the Users group in is given its list again');
      list = `D:AI(A;ID;FR;;;BU)`;
      seen.length = 0;
      const stuck = (args: readonly string[]): boolean => (args.includes('/inheritance:r') ? false : icacls.run(args));
      assert.match(String(makePrivateFolders([folder], profile, ME, stuck, icacls.acl)), /icacls failed/);
    } finally {
      rmSync(profile, { recursive: true, force: true });
    }
  });

  it("gives Tabrika's folder its list once, links the skill from each coding agent's folder, and says what is ours", () => {
    const plan = made('C:\\Users\\gabri');
    assert.deepEqual(plan.folders, ['C:\\Users\\gabri\\AppData\\Local\\Tabrika']);
    assert.equal(plan.skill, 'C:\\Users\\gabri\\AppData\\Local\\Tabrika\\app\\skills\\tabrika');
    assert.deepEqual(plan.skillLinks, [
      'C:\\Users\\gabri\\.claude\\skills\\tabrika',
      'C:\\Users\\gabri\\.codex\\skills\\tabrika',
      'C:\\Users\\gabri\\.agents\\skills\\tabrika',
    ]);
    assert.ok(linksTo(`\\\\?\\${plan.skill.toUpperCase()}\\`, plan.skill));
    assert.ok(!linksTo('C:\\Users\\gabri\\other\\skills\\tabrika', plan.skill));
    assert.ok(isTabrikaSkill('D:\\old\\tabrika\\skills\\tabrika\\'));
    assert.ok(!isTabrikaSkill('C:\\Users\\gabri\\skills\\mine'));
  });

  it("says to open a new terminal while this one's PATH lacks the command's folder", () => {
    const bin = 'C:\\Users\\gabri\\AppData\\Local\\Tabrika\\bin';
    assert.match(windowsPathAdvice('C:\\Windows', bin) ?? '', /open a new terminal/);
    // a user's name may hold a space, and PowerShell runs a path in quotes only after an &
    const spaced = windowsPathAdvice('C:\\Windows', 'C:\\Users\\Ann Lee\\bin') ?? '';
    assert.ok(spaced.endsWith("\n  & 'C:\\Users\\Ann Lee\\bin\\tabrika.cmd'"), spaced);
    // nothing in the path is expanded, and no quote of its own ends it
    const odd = windowsPathAdvice('C:\\Windows', "C:\\Users\\O'Neil $5\\bin") ?? '';
    assert.ok(odd.endsWith("\n  & 'C:\\Users\\O''Neil $5\\bin\\tabrika.cmd'"), odd);
    assert.equal(windowsPathAdvice(`C:\\Windows;"${bin.toUpperCase()}\\"`, bin), undefined);
    assert.ok(onPath(`C:\\x;${bin}`, bin) && !onPath('C:\\x;;', bin));
    assert.match(
      agentBrowserProblem(undefined, 'win32') ?? '',
      /not installed: npm\.cmd install --global agent-browser$/,
    );
    assert.match(agentBrowserProblem('0.1.0', 'win32') ?? '', /npm\.cmd install --global agent-browser@latest$/);
  });
});

describe('the CLI on Windows', () => {
  it("looks for tools in PATH's full-path folders only, never a project's node_modules\\.bin", () => {
    assert.equal(
      toolPath({ Path: 'C:\\repo\\node_modules\\.bin;.;bin;;C:/x/node_modules/.bin/;C:\\npm;D:\\Git\\cmd' }),
      'C:\\npm;D:\\Git\\cmd',
    );
    assert.deepEqual(toolCommand('agent-browser', { system: 'darwin', env: {} }), {
      file: 'agent-browser',
      prefix: [],
    });
  });

  it("runs a tool by the full path its .cmd names, and never one in a project's node_modules\\.bin", () => {
    const exe = 'C:\\npm\\node_modules\\agent-browser\\bin\\agent-browser.exe';
    const files = new Set(['C:\\repo\\node_modules\\.bin\\agent-browser.exe', 'C:\\npm\\agent-browser.cmd', exe]);
    const options = {
      system: 'win32' as const,
      env: { Path: 'C:\\repo\\node_modules\\.bin;C:\\npm' },
      isFile: (path: string) => files.has(path),
      read: () => '@ECHO off\r\n"%~dp0\\node_modules\\agent-browser\\bin\\agent-browser.exe" %*\r\n',
    };
    assert.deepEqual(toolCommand('agent-browser', options), { file: exe, prefix: [] });
    files.clear();
    assert.match(String(toolCommand('agent-browser', options)), /agent-browser is not installed/);
  });

  it('finds a browser by App Paths in HKCU, then HKLM, then its usual folders', () => {
    const env = {
      ProgramFiles: 'C:\\Program Files',
      'ProgramFiles(x86)': 'C:\\Program Files (x86)',
      LOCALAPPDATA: 'C:\\Users\\gabri\\AppData\\Local',
    };
    const asked: string[] = [];
    const readAppPath = (hive: string, exe: string): string | undefined => {
      asked.push(`${hive} ${exe}`);
      return hive === 'HKLM' ? 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe' : undefined;
    };
    assert.deepEqual(browserCandidates('chrome', env, readAppPath), [
      'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
      'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
      'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
      'C:\\Users\\gabri\\AppData\\Local\\Google\\Chrome\\Application\\chrome.exe',
    ]);
    assert.deepEqual(asked, ['HKCU chrome.exe', 'HKLM chrome.exe']);
    const edge = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
    assert.equal(findBrowser('edge', env, { readAppPath: () => undefined, isFile: (path) => path === edge }), edge);
    // an App Paths value that is not the browser's program, or not a full path, is passed over
    const odd = (_hive: string, _exe: string) => 'C:\\Users\\gabri\\evil.bat';
    assert.equal(findBrowser('brave', env, { readAppPath: odd, isFile: () => false }), undefined);
    assert.equal(findBrowser('firefox', env, { readAppPath: odd, isFile: () => true }), undefined);
    assert.deepEqual(appPathArgs('HKCU', 'chrome.exe'), [
      'query',
      'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\App Paths\\chrome.exe',
      '/ve',
    ]);
  });

  it("reads the default value reg prints, whatever the system's language calls it", () => {
    const printed =
      '\r\nHKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\App Paths\\chrome.exe\r\n' +
      '    (Standard)    REG_EXPAND_SZ    "%ProgramFiles%\\Google\\Chrome\\Application\\chrome.exe"\r\n\r\n';
    assert.equal(
      regDefault(printed, { ProgramFiles: 'C:\\Program Files' }),
      'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    );
    assert.equal(
      regDefault('ERROR: The system was unable to find the specified registry key or value.', {}),
      undefined,
    );
  });

  it('opens the browser on the profile with no address, its path and arguments through the environment', () => {
    const exe = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
    const run = openBrowserRun(exe, 'Profile 1', { SystemRoot: 'C:\\Windows' }) as Run;
    assert.equal(run.file, 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe');
    assert.equal(run.env.TABRIKA_BROWSER_EXE, exe);
    assert.equal(run.env.TABRIKA_BROWSER_ARGS, '--profile-directory="Profile 1"');
    assert.ok(!run.args.join(' ').includes('Profile 1') && !run.args.join(' ').includes('chrome'));
    assert.equal((openBrowserRun(exe, undefined, {}) as Run).env.TABRIKA_BROWSER_ARGS, undefined);
    assert.match(String(openBrowserRun(exe, 'x" --load-extension=C:\\evil "', {})), /is not a profile's folder name/);
    const { chrome } = INSTALLABLE;
    assert.ok(chrome !== undefined);
    const said = steps(chrome, true, 'C:\\T\\app\\extension');
    assert.match(said, /^1\. In Google Chrome, .*type chrome:\/\/extensions and press Enter/);
    assert.match(said, /^2\. .*"Developer mode".*leave it on/m);
    assert.match(said, /^3\. Click "Load unpacked".*address bar.*Ctrl\+V/m);
    assert.ok(said.includes('C:\\T\\app\\extension'));
    assert.match(said, /^4\. .*Allow access to file URLs/m);
    assert.ok(!said.includes('Cmd+'));
    const mac = steps(chrome, false, '/T/app/extension');
    assert.match(mac, /^1\. .*"Developer mode".*leave it on/m);
    assert.match(mac, /Cmd\+Shift\+G/);
    assert.ok(!mac.includes('Ctrl+'));
  });
});

describe('the relay started from the CLI on Windows', () => {
  it('is started once while one started in the last 30 seconds may still be starting', () => {
    const home = mkdtempSync(join(tmpdir(), 'tabrika-relay-start-'));
    try {
      const now = 1_000_000;
      assert.equal(mayStartRelay(home, now), true, 'none started: this command starts it');
      assert.equal(mayStartRelay(home, now + 1000), false, 'the next command waits for it');
      assert.equal(mayStartRelay(home, now + RELAY_START_MS - 1), false);
      assert.equal(mayStartRelay(home, now + RELAY_START_MS), true, 'one silent for 30 seconds is started again');
      assert.equal(mayStartRelay(home, now + RELAY_START_MS + 1), false);
      markRelayStarted(home, now + 100_000);
      assert.equal(mayStartRelay(home, now + 100_500), false, 'setup started one');
      assert.equal(mayStartRelay(home, now), true, 'a start time still to come is a clock set back');
      writeFileSync(join(home, 'relay-starting'), 'not a time');
      assert.equal(mayStartRelay(home, now), true);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});

/** icacls as the tests have it, with the stand-in folder of %LOCALAPPDATA% its saved lists go through: `/save` keeps
 * the list `sddl` gives at that moment, every other call answers `ok`. */
function fakeIcacls(sddl: string | (() => string), ok = true, seen: string[][] = []) {
  let saved = '';
  const run = (args: readonly string[]): boolean => {
    seen.push([...args]);
    if (args[1] === '/save') {
      saved = `${basename(args[0] ?? '')}\r\n${typeof sddl === 'string' ? sddl : sddl()}\r\n`;
      return true;
    }
    return ok;
  };
  const acl: AclPlace = {
    env: { LOCALAPPDATA: 'C:\\Users\\gabri\\AppData\\Local' },
    profile: 'C:\\Users\\gabri',
    files: { makeFolder: (prefix) => `${prefix}1`, read: () => Buffer.from(saved), remove: () => undefined },
  };
  return { run, acl };
}

describe('files that hold a secret, on Windows', () => {
  const ME = 'S-1-5-21-1-2-3-1001';

  /** Tabrika's folder and another folder for the token file, and Node's file calls, each said in `seen` as it runs; a
   * call named in `exdev` fails as a move to another drive does. */
  function drafting(exdev: 'link' | 'rename' | undefined = undefined) {
    const tabrika = realpathSync(mkdtempSync(join(tmpdir(), 'tabrika-folder-')));
    const elsewhere = realpathSync(mkdtempSync(join(tmpdir(), 'tabrika-token-')));
    const seen: string[] = [];
    const toDrive = (): never => {
      throw Object.assign(new Error('EXDEV: cross-device link not permitted'), { code: 'EXDEV' });
    };
    const files: SecretFiles = {
      write: (path, text) => {
        seen.push(`write ${path}`);
        writeFileSync(path, text, { flag: 'wx' });
      },
      link: (from, to) => {
        seen.push(`link ${from} ${to}`);
        if (exdev === 'link') toDrive();
        linkSync(from, to);
      },
      rename: (from, to) => {
        seen.push(`rename ${from} ${to}`);
        if (exdev === 'rename') toDrive();
        renameSync(from, to);
      },
      remove: (path) => {
        seen.push(`remove ${path}`);
        rmSync(path, { force: true });
      },
    };
    const lists: { draft: string; text: string; placed: boolean }[] = [];
    const setList = (draft: string, sid: string): string | undefined => {
      seen.push(`list ${draft} ${sid}`);
      lists.push({ draft, text: readFileSync(draft, 'utf8'), placed: existsSync(join(elsewhere, 'token.json')) });
      return undefined;
    };
    // both folders are in the temp folder, the profile here
    const profile = realpathSync(tmpdir());
    const options = { system: 'win32' as const, sid: () => ME, folder: tabrika, files, setList, profile };
    const cleanup = () => {
      rmSync(tabrika, { recursive: true, force: true });
      rmSync(elsewhere, { recursive: true, force: true });
    };
    return { tabrika, elsewhere, seen, lists, options, cleanup, path: join(elsewhere, 'token.json') };
  }

  it("are written whole into a draft in Tabrika's folder, given their own list, and only then linked into place", () => {
    const { tabrika, seen, lists, options, cleanup, path } = drafting();
    try {
      writeSecretFile(path, 'secret\n', options);
      assert.equal(lists.length, 1);
      const draft = lists[0]?.draft ?? '';
      assert.equal(dirname(draft), tabrika, "the draft is in Tabrika's folder");
      assert.equal(lists[0]?.text, 'secret\n', 'the draft is whole when its list is set');
      assert.equal(lists[0]?.placed, false, 'the token file is not there before its list is set');
      assert.deepEqual(seen, [`write ${draft}`, `list ${draft} ${ME}`, `link ${draft} ${path}`, `remove ${draft}`]);
      assert.equal(readFileSync(path, 'utf8'), 'secret\n');
      assert.deepEqual(readdirSync(tabrika), [], 'no draft stays');
      // a file already there is never written over: the link fails, and its draft goes
      assert.throws(() => writeSecretFile(path, 'again', options), /EEXIST/);
      assert.equal(readFileSync(path, 'utf8'), 'secret\n');
      assert.deepEqual(readdirSync(tabrika), []);
    } finally {
      cleanup();
    }
  });

  it("replace a remote token file by a rename from Tabrika's folder, after its list is set", () => {
    const { tabrika, seen, lists, options, cleanup, path } = drafting();
    try {
      writeFileSync(path, 'old\n');
      writeSecretFile(path, 'new\n', { ...options, replace: true });
      const draft = lists[0]?.draft ?? '';
      assert.equal(dirname(draft), tabrika);
      assert.deepEqual(seen, [`write ${draft}`, `list ${draft} ${ME}`, `rename ${draft} ${path}`, `remove ${draft}`]);
      assert.equal(readFileSync(path, 'utf8'), 'new\n');
      assert.deepEqual(readdirSync(tabrika), []);
    } finally {
      cleanup();
    }
  });

  it('stop with one line, leaving no draft and no file, when the token file is on another drive', () => {
    for (const [exdev, replace] of [
      ['link', false],
      ['rename', true],
    ] as const) {
      const { tabrika, options, cleanup, path } = drafting(exdev);
      try {
        assert.throws(
          () => writeSecretFile(path, 'secret', { ...options, replace }),
          (error: Error) =>
            error.message === sameDrive(path, tabrika) &&
            /^tabrika: .* put the token file on the same drive as %LOCALAPPDATA%$/.test(error.message),
        );
        assert.deepEqual(readdirSync(tabrika), [], 'no draft stays');
        assert.equal(existsSync(path), false);
      } finally {
        cleanup();
      }
    }
  });

  it("give the draft the person and SYSTEM alone with icacls, and keep nothing when the list or the account can't be had", () => {
    const { tabrika, options, cleanup, path } = drafting();
    try {
      const seen: string[][] = [];
      const { setList: _injected, ...withIcacls } = options;
      writeSecretFile(path, 'secret', { ...withIcacls, ...fakeIcacls(`D:PAI(A;;FA;;;${ME})(A;;FA;;;SY)`, true, seen) });
      const draft = seen[0]?.[0] ?? '';
      assert.equal(dirname(draft), tabrika);
      assert.deepEqual(seen[0]?.slice(1), ['/inheritance:r', '/grant:r', `*${ME}:F`, '*S-1-5-18:F']);
      rmSync(path);
      const failing = fakeIcacls(`D:PAI(A;;FA;;;${ME})`, false);
      assert.throws(() => writeSecretFile(path, 'secret', { ...withIcacls, ...failing }), /icacls failed/);
      assert.throws(() => writeSecretFile(path, 'secret', { ...options, sid: () => undefined }), /whoami/);
      assert.equal(existsSync(path), false);
      assert.deepEqual(readdirSync(tabrika), []);
    } finally {
      cleanup();
    }
  });

  it('are read only while their list lets no one else in, the list read once per change of the file', () => {
    const folder = mkdtempSync(join(tmpdir(), 'tabrika-secret-'));
    try {
      const mine = join(folder, 'mine.json');
      const loose = join(folder, 'loose.json');
      writeFileSync(mine, '{}');
      writeFileSync(loose, '{}');
      const seen: string[][] = [];
      const profile = realpathSync(tmpdir());
      const clean = fakeIcacls(`D:PAI(A;;FA;;;${ME})(A;;FA;;;SY)(A;;FA;;;BA)`, true, seen);
      const as = { sid: () => ME, profile, ...clean };
      assert.equal(othersWhoCanRead(mine, as), undefined);
      assert.equal(othersWhoCanRead(mine, as), undefined);
      assert.equal(seen.length, 1, 'read once while the file is unchanged');
      const users = fakeIcacls(`D:AI(A;;FA;;;${ME})(A;ID;FR;;;BU)`);
      assert.equal(othersWhoCanRead(loose, { ...as, ...users }), 'S-1-5-32-545');
      assert.match(String(othersWhoCanRead(join(folder, 'none'), { ...as, run: () => false })), /icacls/);
      const other = join(folder, 'other.json');
      writeFileSync(other, '{}');
      assert.match(String(othersWhoCanRead(other, { ...as, sid: () => undefined })), /whoami/);
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  });

  it("must be in the person's profile, links followed, or are neither written nor read", () => {
    const { seen, options, cleanup, elsewhere } = drafting();
    const profile = realpathSync(mkdtempSync(join(tmpdir(), 'tabrika-profile-')));
    try {
      const away = join(elsewhere, 'token.json');
      const refusal = outsideProfile(away, profile);
      assert.match(
        refusal,
        /^tabrika: \S+ is outside your profile folder \(\S+\), where another account could make or change it: keep the token file in your profile folder$/,
      );
      for (const replace of [false, true]) {
        assert.throws(() => writeSecretFile(away, 'secret', { ...options, profile, replace }), { message: refusal });
      }
      assert.deepEqual(seen, [], 'nothing drafted, listed or placed');
      assert.equal(existsSync(away), false);
      writeFileSync(away, '{}');
      const icacls = fakeIcacls(`D:PAI(A;;FA;;;${ME})`);
      assert.throws(() => othersWhoCanRead(away, { sid: () => ME, profile, ...icacls }), { message: refusal });
      // a link in the profile to a folder outside it leads outside
      symlinkSync(elsewhere, join(profile, 'link'));
      assert.match(String(secretPlaceProblem(join(profile, 'link', 'token.json'), profile)), /is outside your profile/);
      assert.equal(secretPlaceProblem(join(profile, 'token.json'), profile), undefined);
      assert.equal(secretPlaceProblem(join(profile, 'not', 'made', 'token.json'), profile), undefined);
      assert.equal(isWithin(`${profile}x${join('/', 'token.json')}`, profile), false, 'a name that only starts alike');
      assert.equal(isWithin(join(profile, '..', 'token.json'), profile), false);
    } finally {
      cleanup();
      rmSync(profile, { recursive: true, force: true });
    }
  });

  it('keep the mode on macOS', () => {
    const folder = mkdtempSync(join(tmpdir(), 'tabrika-secret-'));
    try {
      const path = join(folder, 'token.json');
      writeSecretFile(path, 'secret', { system: 'darwin' });
      assert.equal(lstatSync(path).mode & 0o777, 0o600);
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  });
});

describe('tabrika uninstall on Windows', () => {
  /** A profile with Tabrika installed by the installer, and things of other programs' and the person's. Paths are this
   * system's, as uninstall's own are on Windows; the registry is the runner's. */
  function pc() {
    const user = realpathSync(mkdtempSync(join(tmpdir(), 'tabrika-uninstall-win-')));
    const state = join(user, 'Tabrika');
    const root = join(state, 'app');
    const folders = { root: state, home: state, app: root, bin: join(state, 'bin'), logs: join(state, 'logs') };
    mkdirSync(join(root, 'skills/tabrika'), { recursive: true });
    mkdirSync(folders.bin, { recursive: true });
    mkdirSync(folders.logs, { recursive: true });
    mkdirSync(join(state, 'update-pnpm-a1B2c3'));
    for (const name of [
      'update-unfinished',
      'update.lock.taking',
      'update.lock.4321',
      'token',
      'host.bat',
      'dev.tabrika.json',
      'tools.json',
      'link-port',
      'port',
      'relay-starting',
      'driver',
    ]) {
      writeFileSync(join(state, name), 'x');
    }
    mkdirSync(join(state, 'agents'));
    writeFileSync(join(state, 'agents/tabrika-a.driver.json'), '{}');
    writeFileSync(join(state, 'agents/tabrika-a.driver-tabs.json'), '{}');
    lists(state);
    writeFileSync(join(folders.bin, 'tabrika.cmd'), '@echo off\r\n');
    writeFileSync(join(folders.bin, 'tabrika'), '#!/bin/sh\n');
    writeFileSync(join(folders.logs, 'relay.log'), '');
    writeFileSync(join(state, 'notes.txt'), "the person's own file");
    mkdirSync(join(user, '.claude/skills'), { recursive: true });
    symlinkSync(join(root, 'skills/tabrika'), join(user, '.claude/skills/tabrika'));
    mkdirSync(join(user, '.codex/skills/tabrika'), { recursive: true }); // a folder of the person's own
    const env = { SystemRoot: 'C:\\Windows' };
    return { user, state, root, folders, env };
  }

  /** reg finds Chrome's and Edge's values and the Run value; every other run works. */
  function registry(ran: Run[]) {
    return (run: Run) => {
      ran.push(run);
      const [verb, key] = run.args;
      if (verb !== 'query') return { ok: true, out: '' };
      return { ok: /Google\\Chrome|Microsoft\\Edge|CurrentVersion\\Run/.test(key ?? ''), out: '' };
    };
  }

  it('finds the registry values, the command, its PATH entry, the junction and the state, and takes them away', () => {
    const { user, state, root, folders, env } = pc();
    try {
      const ran: Run[] = [];
      const found = windowsParts({ user, state, root, folders, env }, registry(ran));
      const kinds = (kind: WindowsPart['kind']) => found.filter((part) => part.kind === kind).map(({ path }) => path);
      assert.deepEqual(kinds('host'), [
        'HKCU\\Software\\Google\\Chrome\\NativeMessagingHosts\\dev.tabrika',
        'HKCU\\Software\\Microsoft\\Edge\\NativeMessagingHosts\\dev.tabrika',
      ]);
      assert.deepEqual(kinds('run'), ['HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run\\TabrikaRelay']);
      assert.deepEqual(kinds('path'), [folders.bin]);
      assert.deepEqual(kinds('link'), [join(user, '.claude/skills/tabrika')]);
      assert.deepEqual(
        kinds('file')
          .map((path) => relative(user, path))
          .sort(),
        [
          'Tabrika/agents',
          'Tabrika/bin/tabrika',
          'Tabrika/bin/tabrika.cmd',
          'Tabrika/dev.tabrika.json',
          'Tabrika/devices.json',
          'Tabrika/driver',
          'Tabrika/host.bat',
          'Tabrika/hubs.json',
          'Tabrika/link-port',
          'Tabrika/logs',
          'Tabrika/port',
          'Tabrika/relay-starting',
          'Tabrika/token',
          'Tabrika/tools.json',
          'Tabrika/update-pnpm-a1B2c3',
          'Tabrika/update-unfinished',
          'Tabrika/update.lock.4321',
          'Tabrika/update.lock.taking',
          'Tabrika/uploads',
        ],
      );
      assert.match(listing(found).join('\n'), /your list of hubs: .*hubs\.json\n {4}Note their addresses first/);
      // the PATH entry as a PC names it, while the files stay this system's
      const bin = 'C:\\Users\\gabri\\AppData\\Local\\Tabrika\\bin';
      const parts = found.map((part) => (part.kind === 'path' ? { ...part, path: bin } : part));
      ran.length = 0;
      const server = join(root, 'src/mcp/main.ts');
      const runner = (run: Run) => {
        ran.push(run);
        if (run.file.endsWith('claude.exe') && run.args[1] === 'get') return { ok: true, out: `tabrika: ${server}` };
        return { ok: true, out: '' };
      };
      const tool = (name: string) => ({ file: `C:\\tools\\${name}.exe`, prefix: [] });
      const { done, failed } = removeWindowsParts(
        parts,
        { state, root, folders, env, relayStopped: true },
        runner,
        tool,
      );
      assert.deepEqual(failed, []);
      const args = ran.map(({ args }) => args.join(' '));
      assert.ok(args.includes('delete HKCU\\Software\\Google\\Chrome\\NativeMessagingHosts\\dev.tabrika /f'));
      assert.ok(args.includes('delete HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run /v TabrikaRelay /f'));
      const path = ran.find(({ env: given }) => given.TABRIKA_BIN !== undefined);
      assert.equal(path?.env.TABRIKA_BIN, bin);
      assert.ok(args.includes('mcp remove --scope user tabrika'));
      assert.ok(!args.includes('mcp remove tabrika'), "Codex's server named tabrika is another's");
      assert.ok(done.includes(`removed the empty folder ${folders.bin}`));
      assert.equal(lstatSync(join(user, '.claude/skills/tabrika'), { throwIfNoEntry: false }), undefined);
      assert.ok(existsSync(join(root, 'skills/tabrika')), "the junction's target stays");
      assert.ok(existsSync(join(state, 'notes.txt')), "the person's file stays");
      listsGone(state);
      assert.ok(existsSync(join(user, '.codex/skills/tabrika')), "the person's own folder stays");
      assert.ok(existsSync(root), 'the code folder stays');
    } finally {
      rmSync(user, { recursive: true, force: true });
    }
  });

  it('keeps the start at sign-in when the relay could not be stopped, and says so', () => {
    const { user, state, root, folders, env } = pc();
    try {
      const ran: Run[] = [];
      const parts = windowsParts({ user, state, root, folders, env }, registry(ran));
      ran.length = 0;
      const { failed } = removeWindowsParts(parts, { state, root, folders, env, relayStopped: false }, registry(ran));
      assert.match(failed.join('\n'), /could not stop the relay, so its start at sign-in stays/);
      assert.ok(!ran.some(({ args }) => args.includes('TabrikaRelay')));
    } finally {
      rmSync(user, { recursive: true, force: true });
    }
  });

  it('says how to delete the code folder in PowerShell, where nothing in single quotes is expanded', () => {
    const lines = leftToPersonOnWindows("C:\\Users\\o'neil\\Tabrika\\app", "C:\\Users\\o'neil\\Tabrika");
    assert.match(lines[0] ?? '', /click Remove on Tabrika's card/);
    assert.match(lines.join('\n'), /Remove-Item -Recurse -Force -LiteralPath 'C:\\Users\\o''neil\\Tabrika\\app'/);
    // npm's own script would not run in PowerShell: its .cmd does
    assert.match(lines.join('\n'), /npm\.cmd uninstall --global tabrika\b/);
    assert.match(lines.join('\n'), /npm\.cmd uninstall --global agent-browser/);
  });

  it('names each older copy the installer set aside beside the code, and nothing else of that folder', () => {
    const beside = ['app', 'app.old-0.24.0-1766400000000', 'app.old-0.23.0', 'app.old-mine', 'application', 'token'];
    assert.deepEqual(
      codeFolders(join('/h', 'app'), () => beside),
      ['app', 'app.old-0.23.0', 'app.old-0.24.0-1766400000000'].map((name) => join('/h', name)),
    );
    const none = (): never => assert.fail('no such folder');
    assert.deepEqual(codeFolders(join('/h', 'app'), none), [join('/h', 'app')]);
  });
});
