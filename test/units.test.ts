import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { agentBrowserProblem, atLeast, pathAdvice } from '../src/cli/prerequisites.ts';
import { CdpError, parseRequest, toCdpError } from '../src/relay/cdp.ts';
import { configIfValid, loadConfig } from '../src/relay/config.ts';
import { encodeFrame, FrameReader, MAX_TO_EXTENSION } from '../src/relay/frames.ts';
import { guardedUrl } from '../src/relay/guard.ts';
import { eventWithoutCookies, verdict } from '../src/relay/policy.ts';
import { SessionState } from '../src/relay/session-state.ts';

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
  it('runs the allow list, drops what would bring the browser forward, blocks cookies and settings, refuses the rest', () => {
    for (const method of [
      'Page.navigate',
      'Runtime.evaluate',
      'Input.dispatchMouseEvent',
      'Emulation.setDeviceMetricsOverride',
    ])
      assert.equal(verdict(method), 'run', method);
    assert.equal(verdict('Page.bringToFront'), 'drop');
    assert.equal(verdict('Browser.setWindowBounds'), 'drop');
    assert.equal(verdict('Browser.setDownloadBehavior'), 'drop');
    assert.equal(verdict('Page.setDownloadBehavior'), 'drop');
    assert.equal(verdict('Network.getAllCookies'), 'blocked');
    assert.equal(verdict('Storage.clearDataForOrigin'), 'blocked');
    assert.equal(verdict('DOMStorage.setDOMStorageItem'), 'blocked');
    assert.equal(verdict('Security.setIgnoreCertificateErrors'), 'blocked');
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
