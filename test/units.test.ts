import assert from 'node:assert/strict';
import { type ChildProcess, type SpawnOptions, spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { agentBrowserProblem, atLeast, pathAdvice } from '../src/cli/prerequisites.ts';
import { type AclFiles, ELEVATED, type IcaclsRunner, type WhoamiReader } from '../src/platform/acl.ts';
import { CdpError, parseRequest, toCdpError } from '../src/relay/cdp.ts';
import {
  type Config,
  ConfigError,
  configIfValid,
  homeOf,
  linkOf,
  loadConfig,
  savedLinkPort,
} from '../src/relay/config.ts';
import { encodeFrame, FrameReader, MAX_TO_EXTENSION } from '../src/relay/frames.ts';
import { guardedUrl } from '../src/relay/guard.ts';
import { makeWay } from '../src/relay/main.ts';
import { eventWithoutCookies, verdict } from '../src/relay/policy.ts';
import { Relay } from '../src/relay/relay.ts';
import { SessionState } from '../src/relay/session-state.ts';
import { bindRetrying, notifier, relayAnswers, type Spawner, startProblem, stopRelay } from '../src/relay/start.ts';
import { AUTH, freePort, NO_OS_CHECK, TOKEN, startRelay as testRelay, until } from './helpers.ts';

describe('frames', () => {
  it('reads messages split anywhere and joined together', () => {
    const bytes = Buffer.concat([encodeFrame({ a: 1 }), encodeFrame({ b: 'é' })]);
    const reader = new FrameReader();
    const messages = [...bytes].flatMap((byte) => reader.push(Buffer.from([byte])));
    assert.deepEqual(messages, [{ a: 1 }, { b: 'é' }]);
  });

  it("refuses a message over Chrome's 1 MB limit", () => {
    assert.throws(() => encodeFrame('x'.repeat(MAX_TO_EXTENSION)), /1 MB/);
  });

  it('reads a large message arriving in small chunks without copying it at each chunk', () => {
    const bytes = encodeFrame('x'.repeat(MAX_TO_EXTENSION - 2));
    const big = Buffer.concat(Array.from({ length: 40 }, () => bytes));
    const reader = new FrameReader();
    const started = performance.now();
    let count = 0;
    for (let at = 0; at < big.length; at += 64 * 1024) count += reader.push(big.subarray(at, at + 64 * 1024)).length;
    assert.equal(count, 40);
    assert.ok(performance.now() - started < 1000, 'reading 40 MB took over a second');
  });

  it('refuses a frame that claims more than 64 MiB', () => {
    const header = Buffer.alloc(4);
    header.writeUInt32LE(64 * 1024 * 1024 + 1);
    assert.throws(() => new FrameReader().push(header), /64 MiB/);
  });
});

describe('policy', () => {
  it('runs the allow list, cookies and storage included, drops what would bring the browser forward, blocks the certificate checks and site permissions, refuses the rest (AT17)', () => {
    for (const method of [
      'Page.navigate',
      'Runtime.evaluate',
      'Input.dispatchMouseEvent',
      'Emulation.setDeviceMetricsOverride',
      'Network.getAllCookies',
      'Storage.clearDataForOrigin',
      'DOMStorage.setDOMStorageItem',
    ])
      assert.equal(verdict(method), 'run', method);
    assert.equal(verdict('Page.bringToFront'), 'drop');
    assert.equal(verdict('Browser.setWindowBounds'), 'drop');
    assert.equal(verdict('Browser.setDownloadBehavior'), 'drop');
    assert.equal(verdict('Page.setDownloadBehavior'), 'drop');
    for (const method of [
      'Security.setIgnoreCertificateErrors',
      'Browser.setPermission',
      'Browser.grantPermissions',
      'Browser.resetPermissions',
    ])
      assert.equal(verdict(method), 'blocked', method);
    for (const method of [
      'Target.createBrowserContext',
      'SystemInfo.getProcessInfo',
      'Page.navigat',
      'constructor',
      '',
    ])
      assert.equal(verdict(method), 'unknown', method);
  });
});

describe('guardedUrl', () => {
  it('accepts web addresses only', () => {
    assert.equal(guardedUrl('https://example.com/a'), 'https://example.com/a');
    assert.equal(guardedUrl('http://localhost:3000'), 'http://localhost:3000');
    assert.equal(guardedUrl('javascript:alert(1)'), undefined);
    assert.equal(guardedUrl('file:///etc/passwd'), undefined);
    assert.equal(guardedUrl(42), undefined);
    assert.equal(guardedUrl(`https://example.com/${'a'.repeat(8192)}`), undefined);
  });
});

describe('parseRequest', () => {
  const parse = (value: unknown) => parseRequest(Buffer.from(JSON.stringify(value)));

  it('reads a command, with its session when it has one', () => {
    assert.deepEqual(parse({ id: 1, method: 'Page.navigate', params: { url: 'x' } }), {
      id: 1,
      method: 'Page.navigate',
      params: { url: 'x' },
    });
    assert.deepEqual(parse({ id: 2, method: 'Page.enable', sessionId: 's' }), {
      id: 2,
      method: 'Page.enable',
      params: {},
      sessionId: 's',
    });
  });

  it('ignores anything else', () => {
    assert.equal(parseRequest(Buffer.from('{')), undefined);
    assert.equal(parse({ method: 'Page.enable' }), undefined);
    assert.equal(parse({ id: 1, method: 'Page.enable', params: 'x' }), undefined);
    assert.equal(parse({ id: 1, method: 'Page.enable', sessionId: 3 }), undefined);
  });
});

describe('toCdpError', () => {
  it("keeps a CdpError's code", () => {
    assert.deepEqual(toCdpError(new CdpError('gone', -32001)), { code: -32001, message: 'gone' });
  });

  it("reads chrome.debugger's JSON errors", () => {
    const error = new Error(JSON.stringify({ code: -32602, message: 'Invalid parameters' }));
    assert.deepEqual(toCdpError(error), { code: -32602, message: 'Invalid parameters' });
  });

  it('turns any other error into a server error', () => {
    assert.deepEqual(toCdpError(new Error('Detached while handling command.')), {
      code: -32000,
      message: 'Detached while handling command.',
    });
  });
});

describe('loadConfig', () => {
  it('makes a private folder and token once, then reuses the token', () => {
    const home = join(mkdtempSync(join(tmpdir(), 'tabrika-')), 'home');
    try {
      const first = loadConfig({ TABRIKA_HOME: home, TABRIKA_PORT: '9400' });
      assert.equal(first.port, 9400);
      assert.equal(first.token.length, 64);
      assert.equal(statSync(home).mode & 0o777, 0o700);
      assert.equal(statSync(join(home, 'token')).mode & 0o777, 0o600);
      assert.deepEqual(loadConfig({ TABRIKA_HOME: home }).token, first.token);
    } finally {
      rmSync(join(home, '..'), { recursive: true, force: true });
    }
  });

  it('refuses a token file that is empty or holds anything but 64 hex characters, and trims a CRLF', () => {
    const home = mkdtempSync(join(tmpdir(), 'tabrika-'));
    try {
      const token = join(home, 'token');
      for (const text of ['', '\n', 'not a token\n', `${'a'.repeat(63)}\n`, `${'A'.repeat(64)}\n`]) {
        writeFileSync(token, text);
        assert.throws(
          () => loadConfig({ TABRIKA_HOME: home }),
          /^Error: tabrika: the token in .*token is not valid: remove that file, then run `tabrika install <browser>` again/,
          JSON.stringify(text),
        );
      }
      for (const end of ['\n', '\r\n']) {
        writeFileSync(token, `${'0f'.repeat(32)}${end}`);
        assert.equal(loadConfig({ TABRIKA_HOME: home }).token.toString(), '0f'.repeat(32));
      }
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('refuses a port that is not one', () => {
    assert.throws(() => loadConfig({ TABRIKA_HOME: tmpdir(), TABRIKA_PORT: 'abc' }), /not a port/);
  });

  it('gives two first starts at once the same token, and leaves no draft beside it', async () => {
    const home = mkdtempSync(join(tmpdir(), 'tabrika-'));
    const config = new URL('../src/relay/config.ts', import.meta.url).href;
    const script = `import { loadConfig } from ${JSON.stringify(config)}; process.stdout.write(loadConfig({ TABRIKA_HOME: process.argv[1] }).token.toString());`;
    const start = () =>
      new Promise<string>((resolve, reject) => {
        const child = spawn(process.execPath, ['--input-type=module', '-e', script, home]);
        let out = '';
        child.stdout.on('data', (chunk: Buffer) => {
          out += chunk.toString();
        });
        child.once('error', reject);
        child.once('close', (code) => (code === 0 ? resolve(out) : reject(new Error(`exit ${code}`))));
      });
    try {
      const tokens = await Promise.all([start(), start(), start()]);
      assert.match(tokens[0] ?? '', /^[0-9a-f]{64}$/);
      assert.deepEqual(new Set(tokens).size, 1);
      assert.deepEqual(readdirSync(home), ['token']);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('stops the relay with the one line, no stack, and lets uninstall past a bad token', () => {
    const home = mkdtempSync(join(tmpdir(), 'tabrika-'));
    try {
      writeFileSync(join(home, 'token'), '\n');
      const relay = spawnSync(process.execPath, [new URL('../src/relay/main.ts', import.meta.url).pathname], {
        env: { ...process.env, TABRIKA_HOME: home },
        encoding: 'utf8',
        timeout: 20_000,
      });
      assert.equal(relay.status, 1);
      assert.equal(
        relay.stderr,
        `tabrika: the token in ${join(home, 'token')} is not valid: remove that file, then run \`tabrika install <browser>\` again to make a new one\n`,
      );
      assert.equal(configIfValid({ TABRIKA_HOME: home }), undefined);
      assert.equal(configIfValid({ TABRIKA_HOME: home, TABRIKA_PORT: 'abc' }), undefined);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});

describe('session state', () => {
  /** Replays the state into a list of [method, params], answering each script with the next identifier. */
  async function replayed(state: SessionState, refuse = new Set<string>()) {
    const run: [string, unknown][] = [];
    let script = 100;
    const failed = await state.replay(async (method, params) => {
      if (refuse.has(method)) throw new Error('refused');
      run.push([method, params]);
      return method === 'Page.addScriptToEvaluateOnNewDocument' ? { identifier: String(++script) } : {};
    });
    return { run, failed: failed.map(({ method }) => method) };
  }

  it('sets again, in the order first set, what the agent left set: the last of each setting, never a read', async () => {
    const state = new SessionState();
    state.record('Page.enable', {}, {});
    state.record('Emulation.setDeviceMetricsOverride', { width: 1 }, {});
    state.record('Network.enable', { maxTotalBufferSize: 1 }, {});
    state.record('Runtime.evaluate', { expression: 'x' }, {});
    state.record('Emulation.setDeviceMetricsOverride', { width: 2 }, {});
    state.record('Runtime.addBinding', { name: 'b' }, {});
    state.record('Target.setAutoAttach', { autoAttach: true, flatten: true }, {});
    state.record('DOM.setAttributeValue', { nodeId: 1, name: 'a', value: 'v' }, {});
    assert.deepEqual((await replayed(state)).run, [
      ['Page.enable', {}],
      ['Network.enable', { maxTotalBufferSize: 1 }],
      ['Emulation.setDeviceMetricsOverride', { width: 2 }],
      ['Runtime.addBinding', { name: 'b' }],
      ['Target.setAutoAttach', { autoAttach: true, flatten: true }],
    ]);
  });

  it('forgets what the agent undid: a domain disabled, an override cleared, a binding or a script removed', async () => {
    const state = new SessionState();
    state.record('Network.enable', {}, {});
    state.record('Emulation.setGeolocationOverride', { latitude: 1 }, {});
    state.record('Runtime.addBinding', { name: 'b' }, {});
    state.record('Page.addScriptToEvaluateOnNewDocument', { source: 's' }, { identifier: '1' });
    state.record('Network.disable', {}, {});
    state.record('Emulation.clearGeolocationOverride', {}, {});
    state.record('Runtime.removeBinding', { name: 'b' }, {});
    state.record('Page.removeScriptToEvaluateOnNewDocument', { identifier: '1' }, {});
    assert.deepEqual((await replayed(state)).run, []);
    assert.equal(state.enabled('Network'), false);
  });

  it("names a script by the identifier Chrome gave it last, and keeps the agent's for it", async () => {
    const state = new SessionState();
    state.record('Page.addScriptToEvaluateOnNewDocument', { source: 's' }, { identifier: '1' });
    const remove = (identifier: string) => state.translate('Page.removeScriptToEvaluateOnNewDocument', { identifier });
    assert.deepEqual(remove('1'), { identifier: '1' });
    await replayed(state);
    assert.deepEqual(remove('1'), { identifier: '101' });
    assert.deepEqual(state.translate('Runtime.evaluate', { identifier: '1' }), { identifier: '1' });
  });

  it('goes on past a setting Chrome refuses now, and names it', async () => {
    const state = new SessionState();
    state.record('Page.enable', {}, {});
    state.record('Network.setCacheDisabled', { cacheDisabled: true }, {});
    state.record('Runtime.enable', {}, {});
    const { run, failed } = await replayed(state, new Set(['Network.setCacheDisabled']));
    assert.deepEqual(run, [
      ['Page.enable', {}],
      ['Runtime.enable', {}],
    ]);
    assert.deepEqual(failed, ['Network.setCacheDisabled']);
  });
});

describe('cookies in network events', () => {
  it('leave the raw header text whole, with no blank line where a cookie was', () => {
    const text = 'HTTP/1.1 200 OK\r\nSet-Cookie: sid=secret; HttpOnly\r\nX-Next: kept\r\n\r\n';
    const cleaned = eventWithoutCookies('Network.responseReceivedExtraInfo', { headersText: text });
    assert.equal(cleaned.headersText, 'HTTP/1.1 200 OK\r\nX-Next: kept\r\n\r\n');
  });
});

describe('what a Mac needs first', () => {
  it('says how to install agent-browser when none runs, or to upgrade one older than the allow list', () => {
    assert.match(agentBrowserProblem(undefined) ?? '', /not installed: brew install agent-browser/);
    assert.match(agentBrowserProblem('agent-browser 0.44.9\n') ?? '', /0\.44\.9 is older than 0\.45\.0/);
    assert.equal(agentBrowserProblem('agent-browser 0.45.0\n'), undefined);
    assert.equal(agentBrowserProblem('agent-browser 1.2.0'), undefined);
    assert.equal(atLeast('0.45.10', '0.45.9'), true);
    assert.equal(atLeast('0.9.0', '0.45.0'), false);
  });

  it('says how to put the tabrika command on the PATH only when its folder is not there', () => {
    const advice = pathAdvice('/usr/bin:/bin:/opt/homebrew/bin', '/Users/someone') ?? '';
    assert.match(advice, /\/Users\/someone\/\.local\/bin, which is not on your PATH/);
    assert.match(advice, /export PATH="\$HOME\/\.local\/bin:\$PATH"' >> ~\/\.zprofile/);
    assert.equal(pathAdvice('/usr/bin:/Users/someone/.local/bin/:/bin', '/Users/someone'), undefined);
  });
});

describe('the extension link by system', () => {
  it("is the socket on macOS and loopback TCP on Windows, whose port the relay saves in Tabrika's folder", () => {
    const home = mkdtempSync(join(tmpdir(), 'tabrika-'));
    try {
      assert.equal(loadConfig({ TABRIKA_HOME: home }, 'darwin').link, 'socket');
      assert.equal(linkOf('darwin'), 'socket');
      assert.equal(linkOf('win32'), 'tcp');
      assert.equal(
        homeOf({ TABRIKA_HOME: 'C:\\Users\\gabri\\tb' }, 'win32'),
        'C:\\Users\\gabri\\tb',
        'TABRIKA_HOME still wins',
      );
      assert.equal(homeOf({ TABRIKA_HOME: '/x' }, 'darwin'), '/x');
      assert.equal(
        homeOf({ LOCALAPPDATA: 'C:\\Users\\gabri\\AppData\\Local' }, 'win32'),
        'C:\\Users\\gabri\\AppData\\Local\\Tabrika',
      );
      const ports: [string, number | undefined][] = [
        ['50123\n', 50123],
        ['50123\r\n', 50123],
        ['', undefined],
        ['0\n', undefined],
        ['70000\n', undefined],
        ['-1\n', undefined],
        ['12ab\n', undefined],
      ];
      for (const [text, port] of ports) {
        writeFileSync(join(home, 'link-port'), text);
        assert.equal(savedLinkPort(home), port, JSON.stringify(text));
      }
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});

describe('the folder on Windows', () => {
  it('is refused outside the profile before anything is made or read there, by a path check alone', () => {
    const profile = 'C:\\Users\\gabri';
    for (const home of ['C:\\tb', 'D:\\Users\\gabri\\Tabrika', 'C:\\Users\\gabriel', 'tb', '\\\\server\\share\\tb']) {
      const env = { TABRIKA_HOME: home };
      assert.throws(
        () => loadConfig(env, 'win32', profile),
        (error: unknown) =>
          error instanceof ConfigError &&
          error.message ===
            `tabrika: ${home} is outside your profile folder (${profile}), where another account could own it: keep Tabrika's folder in your profile (leave TABRIKA_HOME unset)`,
        home,
      );
      assert.equal(configIfValid(env, 'win32', profile), undefined, home);
      // Nothing was made: off Windows such a name would be a folder in the current one.
      assert.equal(existsSync(home), false, home);
    }
  });
});

describe('the checks at start on Windows', () => {
  const HOME = 'C:\\Users\\gabri\\AppData\\Local\\Tabrika';
  const PROFILE = 'C:\\Users\\gabri';
  const ME = 'S-1-5-21-1004336348-1177238915-682003330-1001';
  const ALONE = `D:PAI(A;OICI;FA;;;${ME})(A;OICI;FA;;;SY)`;
  /** whoami for the person, its window at this integrity level (8192 normal, 12288 as administrator). */
  const whoami =
    (level: number): WhoamiReader =>
    (args) =>
      args[0] === '/user'
        ? `"pc\\gabri","${ME}"\r\n`
        : `"Mandatory Label\\Some Mandatory Level","Label","S-1-16-${level}",""\r\n`;
  /** icacls whose `/save` writes this list. */
  const icacls =
    (sddl: string): IcaclsRunner =>
    (args) => {
      if (args[1] !== '/save' || args[2] === undefined) return false;
      saved.set(args[2], Buffer.from(`Tabrika\r\n${sddl}\r\n`));
      return true;
    };
  /** The files icacls saves a list into, kept in memory: the private folder is made in %LOCALAPPDATA%. */
  const saved = new Map<string, Buffer>();
  const files: AclFiles = {
    makeFolder: (prefix) => `${prefix}1`,
    read: (path) => {
      const text = saved.get(path);
      if (text === undefined) throw new Error(`no file ${path}`);
      return text;
    },
    remove: (folder) => {
      for (const path of saved.keys()) if (path.startsWith(folder)) saved.delete(path);
    },
  };
  const place = { profile: PROFILE, env: { LOCALAPPDATA: `${PROFILE}\\AppData\\Local` }, files };
  const windows = (elevation: boolean, level: number, sddl: string, home = HOME) =>
    startProblem({ system: 'win32', home, ...place, elevation, whoami: whoami(level), icacls: icacls(sddl) });

  it("pass for a folder that is the person's alone, and check nothing on macOS", () => {
    assert.equal(windows(true, 8192, ALONE), undefined);
    assert.equal(windows(true, 8192, `${ALONE}(A;OICI;FA;;;BA)`), undefined);
    const never = () => assert.fail('nothing runs on macOS');
    assert.equal(
      startProblem({ system: 'darwin', home: '/x', elevation: true, whoami: never, icacls: never }),
      undefined,
    );
  });

  it('stop the relay run as administrator, never the host, which the browser starts', () => {
    assert.equal(windows(true, 12288, ALONE), ELEVATED);
    assert.equal(windows(false, 12288, ALONE), undefined);
  });

  it('stop both when the folder lets another account in, cannot be read, or is outside the profile', () => {
    for (const elevation of [true, false]) {
      assert.match(
        windows(elevation, 8192, `${ALONE}(A;OICI;0x1301bf;;;AU)`) ?? '',
        /lets S-1-5-11 \(Authenticated Users\) in/,
      );
      assert.match(
        startProblem({
          system: 'win32',
          home: HOME,
          ...place,
          elevation,
          whoami: whoami(8192),
          icacls: () => false,
        }) ?? '',
        /could not read the access list/,
      );
      assert.match(windows(elevation, 8192, ALONE, 'D:\\Tabrika') ?? '', /is outside your profile folder/);
    }
    assert.match(
      startProblem({ system: 'win32', home: HOME, ...place, elevation: false, whoami: () => undefined }) ?? '',
      /^tabrika: could not tell which account runs this/,
    );
  });
});

describe('notifications', () => {
  function recorder(): { run: Spawner; calls: { file: string; args: readonly string[]; options: SpawnOptions }[] } {
    const calls: { file: string; args: readonly string[]; options: SpawnOptions }[] = [];
    return {
      calls,
      run: (file, args, options) => {
        calls.push({ file, args, options });
        return { on: () => undefined };
      },
    };
  }
  const TEXT = 'Tabrika: "x"; $(calc) & del %TEMP% can now use Google Chrome';

  it('show a toast on Windows whose text comes through the environment alone, with no window and no shell', () => {
    const { run, calls } = recorder();
    notifier('win32', { env: { SystemRoot: 'C:\\Windows' }, run })(TEXT);
    const [call] = calls;
    assert.ok(call);
    assert.equal(call.file, 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe');
    assert.ok(!call.args.some((arg) => arg.includes('calc') || arg.includes('Google Chrome')), 'never in the command');
    assert.equal(call.options.env?.TABRIKA_TOAST_TEXT, TEXT);
    assert.equal(call.options.env?.TABRIKA_TOAST_TITLE, 'Tabrika');
    assert.equal(call.options.windowsHide, true);
    assert.equal('shell' in call.options, false);
  });

  it('run osascript on a Mac, the text its argument', () => {
    const { run, calls } = recorder();
    notifier('darwin', { run })(TEXT);
    assert.equal(calls[0]?.file, 'osascript');
    assert.equal(calls[0]?.args.at(-1), TEXT);
    assert.equal('shell' in (calls[0]?.options ?? {}), false);
  });
});

describe("the relay's life", () => {
  const MAIN = new URL('../src/relay/main.ts', import.meta.url).href;
  /** Node's arguments that run the relay as on a Mac, whatever system runs the tests. */
  const relayArgs = (options = '{}') => [
    '--input-type=module',
    '-e',
    `import { runRelay } from ${JSON.stringify(MAIN)}; await runRelay({ platform: 'darwin', ...${options} });`,
  ];
  /** A temporary folder holding a token, and the config of a relay on it on a free port. */
  async function folder(): Promise<{ config: Config; env: NodeJS.ProcessEnv }> {
    const home = mkdtempSync(join(tmpdir(), 'tabrika-'));
    writeFileSync(join(home, 'token'), `${TOKEN}\n`);
    const port = await freePort();
    const config = { home, socketPath: join(home, 'relay.sock'), port, token: Buffer.from(TOKEN) };
    return { config, env: { ...process.env, TABRIKA_HOME: home, TABRIKA_PORT: String(port) } };
  }
  const exitOf = (child: ChildProcess): Promise<number | null> =>
    new Promise((done) => {
      if (child.exitCode !== null) done(child.exitCode);
      else child.once('exit', (code) => done(code));
    });

  it('POST /stop answers 401 without the relay token; with it, it answers, then the relay closes', async () => {
    const relay = await testRelay();
    const at = (path: string) => `http://127.0.0.1:${relay.config.port}${path}`;
    try {
      assert.equal((await fetch(at('/stop'), { method: 'POST' })).status, 401);
      const wrong = { authorization: `Bearer ${'b'.repeat(64)}` };
      assert.equal((await fetch(at('/stop'), { method: 'POST', headers: wrong })).status, 401);
      assert.equal((await fetch(at('/stop'), { headers: AUTH })).status, 404, 'a GET stops nothing');
      assert.equal((await fetch(at('/status'), { headers: AUTH })).status, 200, 'still up');
      const stopped = await fetch(at('/stop'), { method: 'POST', headers: AUTH });
      assert.equal(stopped.status, 200);
      assert.deepEqual(await stopped.json(), { pid: process.pid });
      await until(
        () =>
          fetch(at('/status'), { headers: AUTH }).then(
            () => undefined,
            () => true,
          ),
        'the relay closed',
        3_000,
      );
    } finally {
      await relay.stop();
    }
  });

  it('a second relay retries while the first holds the port, gives up after its time, and binds once it is free', async () => {
    const first = await testRelay();
    const second = new Relay(first.config, { quietMs: 0, osCheck: NO_OS_CHECK });
    const status = () => fetch(`http://127.0.0.1:${first.config.port}/status`, { headers: AUTH });
    try {
      const started = Date.now();
      assert.equal(await bindRetrying(() => second.listen(), { ms: 300, every: 50 }), false);
      assert.ok(Date.now() - started >= 300, 'it tried for its whole time');
      assert.equal((await status()).status, 200, 'the first still answers');
      const bound = bindRetrying(() => second.listen(), { ms: 5_000, every: 50 });
      await new Promise((done) => setTimeout(done, 100));
      await first.relay.close();
      assert.equal(await bound, true);
      assert.equal((await status()).status, 200, 'the second answers');
      const refused = Object.assign(new Error('not a busy port'), { code: 'EPERM' });
      await assert.rejects(
        bindRetrying(() => Promise.reject(refused)),
        /not a busy port/,
      );
    } finally {
      await second.close();
      await first.stop();
    }
  });

  it('a relay asked to stop with its token closes and exits 0', async () => {
    const { config, env } = await folder();
    const child = spawn(process.execPath, relayArgs(), { env, stdio: 'ignore' });
    const exited = exitOf(child);
    try {
      await until(() => relayAnswers(config), 'the relay answering', 15_000);
      assert.equal(await stopRelay(config), true);
      assert.equal(await exited, 0);
      assert.equal(await relayAnswers(config), false);
      assert.equal(await stopRelay(config), false, 'no relay: nothing to stop');
    } finally {
      child.kill();
      rmSync(config.home, { recursive: true, force: true });
    }
  });

  it('a second relay that finds the port held waits, then exits 1 with one line, leaving the first', async () => {
    const first = await testRelay();
    writeFileSync(join(first.config.home, 'token'), `${TOKEN}\n`);
    const env = { ...process.env, TABRIKA_HOME: first.config.home, TABRIKA_PORT: String(first.config.port) };
    const child = spawn(process.execPath, relayArgs('{ bindMs: 1000 }'), { env, stdio: ['ignore', 'ignore', 'pipe'] });
    let stderr = '';
    child.stderr?.on('data', (chunk: Buffer) => {
      stderr += chunk.toString();
    });
    try {
      assert.equal(await exitOf(child), 1);
      assert.equal(
        stderr,
        `tabrika: port ${first.config.port} was still taken after 1 s (another relay, or another program), so this relay does not run\n`,
      );
      assert.equal(await relayAnswers(first.config), true, 'the first still answers');
    } finally {
      child.kill();
      await first.stop();
    }
  });

  it('a relay that makes way for newer code starts its replacement, which answers once the old one is gone', async () => {
    const { config, env } = await folder();
    let replacement: ChildProcess | undefined;
    const exits: number[] = [];
    const old: Relay = new Relay(config, {
      quietMs: 0,
      osCheck: NO_OS_CHECK,
      folderVersion: () => '999.0.0',
      // The relay's own step on Windows, with the replacement run as on a Mac and the exit kept for the test.
      onStale: () => {
        replacement = makeWay(
          old,
          { env, home: config.home, args: relayArgs('{ bindMs: 10000 }') },
          { exit: (code) => exits.push(code) },
        );
      },
    });
    try {
      await old.listen();
      assert.equal(old.restartIfStale(), true);
      await until(() => relayAnswers(config), 'the replacement answering', 15_000);
      assert.ok(replacement?.pid !== undefined);
      assert.deepEqual(exits, [0], 'the old one closed and exited 0, once');
      await until(
        () => /Tabrika relay on 127\.0\.0\.1:\d+/.test(readFileSync(join(config.home, 'logs', 'relay.log'), 'utf8')),
        'its log in logs/relay.log',
        3_000,
      );
      assert.equal(await stopRelay(config), true);
    } finally {
      await old.close();
      replacement?.kill();
      rmSync(config.home, { recursive: true, force: true });
    }
  });
});
