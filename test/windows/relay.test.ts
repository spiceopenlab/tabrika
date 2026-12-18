// The relay's life on a Windows runner: started detached, with no window and no shell, the way the starter starts it;
// its folder checked with the real whoami and icacls; found through its proof before the token is sent; a host linked
// over loopback TCP once both sides have proved they hold the token; a second relay refused the port; then stopped
// through `POST /stop`, gone with its port free. Its folder is a new one in the runner's profile (TABRIKA_HOME), never
// the runner's real Tabrika folder, and the token is never printed. Skipped on any other system.
//
// The runner's account is an administrator with UAC off, and the relay refuses to run elevated: so the relay runs from
// a line of Node that replaces its elevation reader with a normal window's and leaves the SID to the real whoami. The
// rest is the relay's own entry, runRelay. The starter, run as the sign-in runs it, starts the relay as a program of
// its own, where no reader can be passed in: there a module Node loads first (NODE_OPTIONS) answers whoami's groups as
// a normal window's in both programs, and passes every other spawn on unchanged.
import assert from 'node:assert/strict';
import { type ChildProcess, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { currentSid, setAcl } from '../../src/platform/acl.ts';
import { type Config, loadConfig, savedLinkPort } from '../../src/relay/config.ts';
import { hostLink } from '../../src/relay/extension-link.ts';
import { encodeFrame, FrameReader } from '../../src/relay/frames.ts';
import { relayAnswers, startRelay, stopRelay } from '../../src/relay/start.ts';
import { VERSION } from '../../src/version/version.ts';
import { freePort } from '../helpers.ts';

const onWindows = { skip: process.platform !== 'win32' };

const source = (path: string): string =>
  JSON.stringify(pathToFileURL(join(import.meta.dirname, '..', '..', path)).href);

/** Node's arguments for a relay as its entry runs it, with whoami's groups answered as a normal window's (Medium,
 * `S-1-16-8192`) and everything else asked of the real whoami. `bindMs` is how long it waits for a taken port. */
function relayArgs(bindMs: number): string[] {
  const script = [
    `const { runRelay } = await import(${source('src/relay/main.ts')});`,
    `const { whoamiReader } = await import(${source('src/platform/acl.ts')});`,
    'const real = whoamiReader();',
    `await runRelay({ bindMs: ${bindMs}, whoami: (args) => (args[0] === '/groups' ? 'Medium,Label,S-1-16-8192,' : real(args)) });`,
  ].join('\n');
  return ['--input-type=module', '--eval', script];
}

/** A module Node loads before a program (`--import`), in that program and in every Node it starts: whoami's groups are
 * a normal window's (Medium, `S-1-16-8192`), and every other program runs as it is. */
const NORMAL_WINDOW = [
  "import cp from 'node:child_process';",
  "import { syncBuiltinESMExports } from 'node:module';",
  'const real = cp.spawnSync;',
  "cp.spawnSync = (file, args, options) => /whoami\\.exe$/i.test(String(file)) && Array.isArray(args) && args[0] === '/groups' ? { pid: 0, output: [], stdout: 'Medium,Label,S-1-16-8192,', stderr: '', status: 0, signal: null } : real(file, args, options);",
  'syncBuiltinESMExports();',
].join('\n');

/** When the child ends: its exit code (null when a signal ended it). */
const exited = (child: ChildProcess): Promise<number | null> =>
  child.exitCode !== null || child.signalCode !== null
    ? Promise.resolve(child.exitCode)
    : new Promise((done) => child.once('exit', done));

/** What `promise` gives, or `'timed out'` after `ms`; the timer never outlives it. */
async function within<T>(promise: Promise<T>, ms: number): Promise<T | 'timed out'> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<'timed out'>((done) => {
        timer = setTimeout(() => done('timed out'), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/** Waits until `check` gives true, or fails saying `what` after `ms`. */
async function waitFor(check: () => boolean | Promise<boolean>, what: string, ms: number): Promise<void> {
  const deadline = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() >= deadline) throw new Error(`timed out waiting for ${what}`);
    await sleep(100);
  }
}

/** What `/status` answers, asked with the token only once the relay has proved it holds it (relayAnswers). */
async function status(config: Config): Promise<{ browsers: { name: string }[] }> {
  const response = await fetch(`http://127.0.0.1:${config.port}/status`, {
    headers: { authorization: `Bearer ${config.token}` },
    signal: AbortSignal.timeout(2_000),
  });
  assert.equal(response.status, 200);
  return (await response.json()) as { browsers: { name: string }[] };
}

/** Whether 127.0.0.1:`port` can be taken again. */
function portFree(port: number): Promise<boolean> {
  return new Promise((done) => {
    const server = createServer();
    server.once('error', () => done(false));
    server.listen(port, '127.0.0.1', () => server.close(() => done(true)));
  });
}

describe('the relay on Windows, started, linked and stopped', onWindows, () => {
  let home = '';
  let env: NodeJS.ProcessEnv = {};
  let config: Config;
  const children: ChildProcess[] = [];

  before(async () => {
    const temp = join(homedir(), 'AppData', 'Local', 'Temp');
    mkdirSync(temp, { recursive: true });
    home = mkdtempSync(join(temp, 'tabrika-relay-'));
    env = { ...process.env, TABRIKA_HOME: home, TABRIKA_PORT: String(await freePort()) };
    // The relay is a program of its own, not one of this run's test files.
    delete env.NODE_TEST_CONTEXT;
    // As setup does: the folder's list first, then the token, which inherits it.
    const sid = currentSid();
    assert.ok(sid !== undefined, 'whoami gives the SID');
    assert.equal(setAcl(home, sid), undefined);
    config = loadConfig(env, 'win32');
    assert.equal(config.link, 'tcp');
  });

  after(async () => {
    // A relay a failed step left running is ended outright, so the folder can go.
    for (const child of children) if (child.exitCode === null && child.signalCode === null) child.kill();
    await within(Promise.all(children.map(exited)), 10_000);
    rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  });

  it('starts detached, answers /status, links a host over loopback with frames both ways, refuses a second relay the port, and stops on POST /stop', {
    timeout: 120_000,
  }, async (t) => {
    const relay = startRelay({ env, system: 'win32', home, args: relayArgs(2_000) });
    children.push(relay);
    const log = (): string => {
      try {
        return readFileSync(join(home, 'logs', 'relay.log'), 'utf8');
      } catch {
        return '';
      }
    };
    try {
      await waitFor(async () => relay.exitCode !== null || (await relayAnswers(config)), 'the relay to answer', 30_000);
    } finally {
      // The relay's own lines (never the token): why it stopped, when it did.
      t.diagnostic(`relay.log: ${log().trim().split(/\r?\n/).join(' | ')}`);
    }
    assert.equal(relay.exitCode, null, 'the relay runs');
    assert.ok(await relayAnswers(config));

    // The host's side, as src/host/main.ts links: the port the relay saved, then both proofs.
    const linkPort = savedLinkPort(home);
    assert.ok(linkPort !== undefined && linkPort !== config.port, 'a link port of its own, saved');
    const host = await hostLink(config, { retryMs: 100, signal: AbortSignal.timeout(10_000) });
    assert.ok(host !== undefined, 'the host is linked');
    const frames: unknown[] = [];
    const reader = new FrameReader();
    host.on('data', (chunk: Buffer) => frames.push(...reader.push(chunk)));
    host.resume();
    const hostClosed = new Promise((done) => host.once('close', done));
    host.write(
      encodeFrame({
        event: 'hello',
        browser: 'Google Chrome',
        userAgent: 'Mozilla/5.0 Chrome/150.0.7000.1',
        version: VERSION,
        install: 'A'.repeat(22),
      }),
    );
    await waitFor(
      async () => (await status(config)).browsers.some(({ name }) => name === 'Google Chrome'),
      'the browser on /status',
      10_000,
    );
    // The relay answers a hello with a request of its own: a frame the other way.
    await waitFor(() => frames.length > 0, 'a frame from the relay', 10_000);
    assert.equal(typeof (frames[0] as { op?: unknown }).op, 'string');

    // A second relay while the first holds the port: it tries for its bindMs, then exits saying so.
    const second = startRelay({ env, system: 'win32', home, args: relayArgs(2_000) });
    children.push(second);
    assert.equal(await within(exited(second), 30_000), 1, `the second relay exits: ${log()}`);
    assert.match(log(), new RegExp(`port ${config.port} was still taken after 2 s`));
    assert.ok(await relayAnswers(config), 'the first still answers');
    assert.equal(savedLinkPort(home), linkPort, "the first's link port stays");

    // Stopped as setup and uninstall stop it: not without the token, then with it, cleanly.
    const refused = await fetch(`http://127.0.0.1:${config.port}/stop`, { method: 'POST' });
    assert.equal(refused.status, 401);
    assert.equal(await stopRelay(config, { waitMs: 15_000 }), true);
    assert.equal(await within(exited(relay), 10_000), 0);
    await within(hostClosed, 5_000);
    assert.ok(host.destroyed || host.readableEnded, "the host's link ended with the relay");
    host.destroy();
    assert.equal(await portFree(config.port), true, "the agents' port is free");
    assert.equal(await relayAnswers(config), false);
  });

  it('starts the relay from the starter, as the sign-in runs it, and a second run starts no other', {
    timeout: 120_000,
  }, async (t) => {
    const log = (): string => {
      try {
        return readFileSync(join(home, 'logs', 'relay.log'), 'utf8');
      } catch {
        return '';
      }
    };
    const preload = `--import=data:text/javascript,${encodeURIComponent(NORMAL_WINDOW)}`;
    const starterEnv = { ...env, NODE_OPTIONS: [env.NODE_OPTIONS, preload].filter(Boolean).join(' ') };
    const starter = join(import.meta.dirname, '..', '..', 'src', 'relay', 'start.ts');
    const start = () =>
      spawnSync(process.execPath, [starter], { env: starterEnv, encoding: 'utf8', timeout: 30_000, windowsHide: true });
    const before = log().length;
    assert.equal(await relayAnswers(config), false, 'no relay before');
    const first = start();
    assert.equal(first.status, 0, `the starter exits at once: ${first.stderr}`);
    try {
      await waitFor(() => relayAnswers(config), 'the relay the starter started', 30_000);
      const second = start();
      assert.equal(second.status, 0, `the second run exits too: ${second.stderr}`);
      // A relay the second run started would say, once its 10 s had passed, that the port was taken.
      await sleep(12_000);
      const since = log().slice(before);
      assert.equal(since.match(/Tabrika relay on /g)?.length, 1, `one relay started: ${since}`);
      assert.doesNotMatch(since, /was still taken/);
      assert.ok(await relayAnswers(config), 'the first still answers');
    } finally {
      t.diagnostic(`relay.log: ${log().slice(before).trim().split(/\r?\n/).join(' | ')}`);
      assert.equal(await stopRelay(config, { waitMs: 15_000 }), true);
    }
  });
});
