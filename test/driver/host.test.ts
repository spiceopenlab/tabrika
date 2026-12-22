// The driver's host (src/driver/host.ts): the file that says how to reach it, which only one live host holds and a
// dead one's is replaced; its calls, which take its token and come from no web page; its words for a connection that
// was not made; its ends, a host with no relay, no file or no caller left among them. Then on the rig, through
// `tabrika` as an agent runs it: `done` ends it and its file goes, and a rig that stops leaves no host behind.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, afterEach, beforeEach, describe, it } from 'node:test';
import { type WebSocket, WebSocketServer } from 'ws';
import { runResuming } from '../../src/cli/resume.ts';
import { ConnectError } from '../../src/driver/cdp.ts';
import { OwnDriver } from '../../src/driver/client.ts';
import { AnotherHost, connectFailure, type Host, type HostOptions, startHost } from '../../src/driver/host.ts';
import {
  agentsFolder,
  alive,
  connectionOf,
  type DriverInfo,
  driverProof,
  infoPath,
  proves,
  readInfo,
} from '../../src/driver/info.ts';
import type { Output } from '../../src/driver/types.ts';
import type { System } from '../../src/platform/system.ts';
import { VERSION } from '../../src/version/version.ts';
import { freePort, TOKEN, until } from '../helpers.ts';
import { Rig, withChrome } from './rig.ts';
import { webp } from './webp.ts';

const posix = { skip: process.platform === 'win32' ? 'file modes are a POSIX matter' : false };

/** How long a video says it lasts, in milliseconds: 0 while it is being written. */
function lasting(path: string): number {
  const bytes = readFileSync(path);
  return bytes.readDoubleBE(bytes.indexOf(Buffer.from('4489', 'hex')) + 10);
}

/** Why a host ended, or a failure once it has not in `ms`. */
function endedWithin(host: Host, ms = 3000): Promise<string> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`the host did not end in ${ms} ms`)), ms);
  });
  return Promise.race([host.ended, late]).finally(() => clearTimeout(timer));
}

describe('a driver host', () => {
  let home: string;
  const hosts: Host[] = [];
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'tabrika-host-'));
  });
  afterEach(() => {
    for (const host of hosts.splice(0)) host.stop('the test ended');
    rmSync(home, { recursive: true, force: true });
  });

  const start = async (
    more: Partial<Pick<HostOptions, 'url' | 'idleMs' | 'recordingMs' | 'unlinkedMs' | 'checkMs'>> = {},
  ) => {
    const url = more.url ?? `ws://127.0.0.1:${await freePort()}/devtools/browser/drv-1`;
    const host = await startHost({ agent: 'drv-1', headers: { authorization: 'Bearer x' }, home, ...more, url });
    hosts.push(host);
    const info = readInfo(home, 'drv-1', process.platform === 'win32' ? 'win32' : 'darwin');
    assert.ok(info !== undefined);
    return { host, info };
  };
  const post = (info: DriverInfo, path: string, body: unknown, headers: Record<string, string> = {}) =>
    fetch(`http://127.0.0.1:${info.port}${path}`, {
      method: 'POST',
      headers: { authorization: `Bearer ${info.token}`, 'content-type': 'application/json', ...headers },
      body: JSON.stringify(body),
    });

  it('writes its file for the person alone, and proves it holds the token without sending it', posix, async () => {
    const { info } = await start();
    assert.equal(statSync(infoPath(home, 'drv-1')).mode & 0o777, 0o600);
    assert.equal(statSync(agentsFolder(home)).mode & 0o777, 0o700);
    assert.equal(info.pid, process.pid);
    const nonce = 'ab'.repeat(16);
    const answer = (await (await fetch(`http://127.0.0.1:${info.port}/proof/${nonce}`)).json()) as { proof: string };
    assert.equal(answer.proof, driverProof(info.token, nonce));
    assert.notEqual(answer.proof, info.token);
    assert.equal(await proves(info, nonce), true);
    assert.equal(await proves({ ...info, token: 'y'.repeat(43) }, nonce), false);
  });

  it('runs nothing for a call without its token, from a web page, or to another name', async () => {
    const { info } = await start();
    const run = { args: ['get', 'url'], cwd: home };
    assert.equal((await post(info, '/run', run, { authorization: '' })).status, 401);
    assert.equal((await post(info, '/run', run, { authorization: `Bearer ${'z'.repeat(43)}` })).status, 401);
    assert.equal((await post(info, '/run', run, { origin: 'https://example.com' })).status, 403);
    const named = await new Promise<number>((resolve) => {
      // a name that resolves to this computer, as a page's DNS rebinding would use
      import('node:http').then(({ request }) => {
        const req = request(
          { host: '127.0.0.1', port: info.port, path: '/run', method: 'POST', headers: { host: 'rebind.example' } },
          (res) => resolve(res.statusCode ?? 0),
        );
        req.end(JSON.stringify(run));
      });
    });
    assert.equal(named, 403);
    assert.equal((await post(info, '/stop', {}, { authorization: '' })).status, 401);
  });

  it("says a connection that was not made in agent-browser's words, and stays for the next command", async () => {
    const { host, info } = await start();
    const answer = (await (await post(info, '/run', { args: ['get', 'url'], cwd: home })).json()) as {
      status: number;
      stderr: string;
    };
    assert.equal(answer.status, 1);
    assert.match(
      answer.stderr,
      /^✗ CDP connection failed: CDP WebSocket connect failed: IO error: Connection refused \(os error \d+\)\n$/,
    );
    assert.ok(alive(info.pid));
    assert.equal((await post(info, '/stop', {})).status, 200);
    assert.equal(await host.ended, 'asked to stop');
    assert.equal(readInfo(home, 'drv-1', 'darwin'), undefined);
  });

  it('leaves a live host its file, and takes the file of one that is gone', async () => {
    const { info } = await start();
    const url = `ws://127.0.0.1:${await freePort()}/devtools/browser/drv-1`;
    await assert.rejects(startHost({ agent: 'drv-1', url, headers: {}, home }), AnotherHost);
    assert.deepEqual(readInfo(home, 'drv-1', 'darwin'), info);
    hosts.splice(0).forEach((host) => {
      host.stop('replaced');
    });
    const dead = { ...info, pid: 2 ** 22 + 17, port: await freePort() };
    writeFileSync(infoPath(home, 'drv-1'), JSON.stringify(dead), { mode: 0o600 });
    const { info: next } = await start();
    assert.notEqual(next.token, info.token);
  });

  it('ends after the time it is left idle, and removes its file', async () => {
    const { host } = await start({ idleMs: 100 });
    assert.equal(await host.ended, 'idle');
    assert.equal(readInfo(home, 'drv-1', 'darwin'), undefined);
  });

  it('ends a while after its last command while no relay connection is open: none ever came, or it was refused', async () => {
    const quiet = await start({ unlinkedMs: 200, checkMs: 20 });
    assert.equal(await endedWithin(quiet.host), 'no connection to the relay');
    assert.equal(readInfo(home, 'drv-1', 'darwin'), undefined);

    const refused = await start({ unlinkedMs: 300, checkMs: 20 });
    const asked = Date.now();
    // nothing listens at its relay's port
    const answer = (await (await post(refused.info, '/run', { args: ['get', 'url'], cwd: home })).json()) as {
      status: number;
    };
    assert.equal(answer.status, 1);
    assert.equal(await endedWithin(refused.host), 'no connection to the relay');
    assert.ok(Date.now() - asked >= 300, 'it waited for a next command first');
    assert.equal(readInfo(home, 'drv-1', 'darwin'), undefined);
  });

  it("ends once its file is gone or names another host, as when Tabrika's home is removed: no one can reach it", async () => {
    const replaced = await start({ checkMs: 20 });
    writeFileSync(infoPath(home, 'drv-1'), JSON.stringify({ ...replaced.info, token: 'y'.repeat(43) }), {
      mode: 0o600,
    });
    assert.equal(await endedWithin(replaced.host), 'its file no longer names it');
    rmSync(infoPath(home, 'drv-1'));

    const { host } = await start({ checkMs: 20 });
    rmSync(home, { recursive: true, force: true });
    assert.equal(await endedWithin(host), 'its file no longer names it');
    assert.equal(existsSync(home), false, 'it does not make the home again');
    // nor does a host started for the home once it is gone
    await assert.rejects(start(), { code: 'ENOENT' });
    assert.equal(existsSync(home), false);
  });

  it('ends when the relay closes its connection during a command whose caller went away', async () => {
    const relay = new WebSocketServer({ host: '127.0.0.1', port: 0 });
    await new Promise((listening) => relay.once('listening', listening));
    try {
      // the relay hears the command's first message, and answers nothing
      const heard = new Promise<WebSocket>((resolve) => {
        relay.on('connection', (socket) => socket.once('message', () => resolve(socket)));
      });
      const port = (relay.address() as AddressInfo).port;
      const { host, info } = await start({ url: `ws://127.0.0.1:${port}/devtools/browser/drv-1` });
      const caller = new AbortController();
      const call = fetch(`http://127.0.0.1:${info.port}/run`, {
        method: 'POST',
        headers: { authorization: `Bearer ${info.token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ args: ['get', 'url'], cwd: home }),
        signal: caller.signal,
      }).then(
        () => 'answered',
        () => 'gone',
      );
      const socket = await heard;
      caller.abort();
      assert.equal(await call, 'gone');
      await new Promise((done) => setTimeout(done, 100));
      socket.terminate();
      assert.equal(await endedWithin(host), 'the relay closed the connection');
      assert.equal(readInfo(home, 'drv-1', 'darwin'), undefined);
    } finally {
      for (const client of relay.clients) client.terminate();
      await new Promise((closed) => relay.close(closed));
    }
  });

  /** A relay whose browser has one tab, that draws the same picture each time. */
  const oneTab = async () => {
    const relay = new WebSocketServer({ host: '127.0.0.1', port: 0 });
    await new Promise((listening) => relay.once('listening', listening));
    const answers: Record<string, unknown> = {
      'Target.createTarget': { targetId: 'T1' },
      'Target.attachToTarget': { sessionId: 'S1' },
      'Target.getTargets': { targetInfos: [{ targetId: 'T1', type: 'page', url: 'about:blank', title: '' }] },
      'Page.captureScreenshot': { data: webp(64, 48, 1).toString('base64') },
    };
    relay.on('connection', (socket) =>
      socket.on('message', (data) => {
        const { id, method, sessionId } = JSON.parse(String(data)) as {
          id: number;
          method: string;
          sessionId?: string;
        };
        socket.send(JSON.stringify({ id, sessionId, result: answers[method] ?? {} }));
      }),
    );
    const { port } = relay.address() as AddressInfo;
    const leave = () => {
      for (const client of relay.clients) client.terminate();
    };
    return {
      url: `ws://127.0.0.1:${port}/devtools/browser/drv-1`,
      leave,
      closed: async () => {
        leave();
        await new Promise((closed) => relay.close(closed));
      },
    };
  };

  it('ends the video under way before it goes, whatever ends it, so that its file is whole', async () => {
    const relay = await oneTab();
    try {
      const ends: Record<string, (host: Host, info: DriverInfo) => unknown> = {
        close: async (_host, info) => {
          const said = (await (await post(info, '/run', { args: ['close'], cwd: home })).json()) as Output;
          assert.equal(said.stdout, '✓ Browser closed\n');
          assert.match(said.stderr, /^✓ Recording saved to v\.webm/);
          // the agent reads it at once
          assert.ok(lasting(join(home, 'v.webm')) > 0);
        },
        '/stop': async (_host, info) => {
          const said = (await (await post(info, '/stop', {})).json()) as Output;
          assert.match(said.stderr, /^✓ Recording saved to v\.webm/);
          assert.ok(lasting(join(home, 'v.webm')) > 0);
        },
        'a signal': (host) => host.stop('SIGTERM'),
        'the relay': () => relay.leave(),
      };
      for (const [name, end] of Object.entries(ends)) {
        rmSync(join(home, 'v.webm'), { force: true });
        const { host, info } = await start({ url: relay.url });
        const args = ['record', 'start', 'v.webm'];
        const began = (await (await post(info, '/run', { args, cwd: home })).json()) as Output;
        assert.equal(began.stdout, '✓ Recording started: v.webm (30 fps)\n', began.stderr);
        assert.equal(lasting(join(home, 'v.webm')), 0, 'it is being written');
        await new Promise((done) => setTimeout(done, 60));
        await end(host, info);
        await endedWithin(host);
        assert.ok(lasting(join(home, 'v.webm')) >= 50, name);
      }
    } finally {
      await relay.closed();
    }
  });

  it('is left idle for longer while it records, and not for good', async () => {
    const relay = await oneTab();
    try {
      const { host, info } = await start({ url: relay.url, idleMs: 100, recordingMs: 600, checkMs: 20 });
      const from = Date.now();
      await post(info, '/run', { args: ['record', 'start', 'v.webm'], cwd: home });
      assert.equal(await endedWithin(host), 'idle');
      assert.ok(Date.now() - from >= 600, `it ended after ${Date.now() - from} ms`);
      assert.ok(lasting(join(home, 'v.webm')) >= 500);
    } finally {
      await relay.closed();
    }
  });

  it('says each refusal of the handshake as agent-browser does', () => {
    const said = (error: ConnectError, system: System = 'darwin') => connectFailure(error, system).stderr;
    const prefix = '✗ CDP connection failed: CDP WebSocket connect failed:';
    assert.equal(
      said(new ConnectError(503, 'Service Unavailable', '', '')),
      `${prefix} HTTP error: 503 Service Unavailable\n`,
    );
    assert.equal(said(new ConnectError(403, 'Forbidden', '', '')), `${prefix} HTTP error: 403 Forbidden\n`);
    const refused = new ConnectError(0, '', '', 'connect ECONNREFUSED 127.0.0.1:9', 'ECONNREFUSED');
    assert.equal(said(refused, 'darwin'), `${prefix} IO error: Connection refused (os error 61)\n`);
    assert.equal(said(refused, 'win32'), `${prefix} IO error: Connection refused (os error 10061)\n`);
  });
});

describe("the CLI's call to a driver host", () => {
  const cdpUrl = 'ws://127.0.0.1:9/devtools/browser/drv-1';
  const headers = { authorization: 'Bearer x' };
  const token = 't'.repeat(43);
  let home: string;
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'tabrika-call-'));
  });
  afterEach(() => rmSync(home, { recursive: true, force: true }));

  /** A stand-in host that proves it holds `token`, and what each request was: its call, its token, its connection. It
   * answers each call with the next of `answers`, then with `ok`. */
  const standIn = async (closeAfterProof: boolean, answers: Output[] = []) => {
    const seen: { url: string; token: string | undefined; port: number; body: string }[] = [];
    const server = createServer((req: IncomingMessage, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', () => {
        seen.push({
          url: req.url ?? '',
          token: req.headers.authorization,
          port: req.socket.remotePort ?? 0,
          body: Buffer.concat(chunks).toString('utf8'),
        });
        const proof = /^\/proof\/([0-9a-f]+)$/.exec(req.url ?? '')?.[1];
        res.writeHead(200, {
          'content-type': 'application/json',
          ...(proof !== undefined && closeAfterProof ? { connection: 'close' } : {}),
        });
        res.end(
          JSON.stringify(
            proof !== undefined
              ? { proof: driverProof(token, proof) }
              : (answers.shift() ?? { status: 0, stdout: 'ok\n', stderr: '' }),
          ),
        );
      });
    });
    await new Promise<void>((listening) => server.listen(0, '127.0.0.1', listening));
    const { port } = server.address() as AddressInfo;
    const write = () => {
      mkdirSync(agentsFolder(home), { recursive: true, mode: 0o700 });
      const info = { v: 1, port, token, pid: process.pid, version: VERSION, connection: connectionOf(cdpUrl, headers) };
      writeFileSync(infoPath(home, 'drv-1'), JSON.stringify(info), { mode: 0o600 });
    };
    return { seen, write, close: () => new Promise((closed) => server.close(closed)) };
  };
  const driver = (more: { stdin?: () => Promise<string> } = {}) =>
    new OwnDriver({
      agent: 'drv-1',
      cdpUrl,
      headers,
      home,
      waitMs: 300,
      start: () => ({ exited: Promise.resolve(5) }),
      ...more,
    });

  it('sends its token only on the connection the host proved itself on', async () => {
    const host = await standIn(false);
    try {
      host.write();
      assert.deepEqual(await driver().run(['get', 'url']), { status: 0, stdout: 'ok\n', stderr: '' });
      const call = host.seen.findIndex(({ url }) => url === '/run');
      assert.ok(call > 0, JSON.stringify(host.seen));
      const before = host.seen[call - 1];
      assert.match(before?.url ?? '', /^\/proof\//);
      assert.equal(before?.token, undefined, 'the proof carries no token');
      assert.equal(host.seen[call]?.port, before?.port, 'the call goes on the proof’s connection');
      assert.equal(host.seen[call]?.token, `Bearer ${token}`);
    } finally {
      await host.close();
    }
  });

  it('sends nothing more once the host closed the connection it proved itself on', async () => {
    const host = await standIn(true);
    try {
      host.write();
      assert.deepEqual(await driver().run(['get', 'url']), {
        status: 1,
        stdout: '',
        stderr: '✗ CDP connection closed\n',
      });
      assert.ok(host.seen.length > 0);
      assert.deepEqual(
        host.seen.filter(({ token: given }) => given !== undefined),
        [],
        'no request carried the token',
      );
    } finally {
      await host.close();
    }
  });

  it('reads what the caller gives on stdin before it looks for the host', async () => {
    const host = await standIn(false);
    try {
      // the host is there only once the caller has given its stdin
      const stdin = async () => {
        host.write();
        return 'document.title';
      };
      assert.deepEqual(await driver({ stdin }).run(['eval', '--stdin']), { status: 0, stdout: 'ok\n', stderr: '' });
      const call = host.seen.find(({ url }) => url === '/run');
      assert.equal((JSON.parse(call?.body ?? '{}') as { stdin?: string }).stdin, 'document.title');
    } finally {
      await host.close();
    }
  });

  it('sends the same stdin again when the command runs again after a refused connection', async () => {
    const refused = connectFailure(new ConnectError(0, '', '', 'connect ECONNREFUSED 127.0.0.1:9', 'ECONNREFUSED'));
    const host = await standIn(false, [refused]);
    try {
      host.write();
      // a caller's stdin gives its text once: read again after it ended, it never answers
      let reads = 0;
      const stdin = () => (reads++ === 0 ? Promise.resolve('document.title') : new Promise<string>(() => {}));
      const own = driver({ stdin });
      const asked = runResuming(['eval', '--stdin'], {
        run: (args) => own.run(args),
        relayUp: async () => true,
        reconnect: () => {},
        sleep: async () => {},
      });
      const late = new Promise<'late'>((done) => setTimeout(() => done('late'), 3000).unref());
      assert.deepEqual(await Promise.race([asked, late]), { status: 0, stdout: 'ok\n', stderr: '' });
      const sent = host.seen.filter(({ url }) => url === '/run').map(({ body }) => JSON.parse(body).stdin);
      assert.deepEqual(sent, ['document.title', 'document.title']);
      assert.equal(reads, 1);
    } finally {
      await host.close();
    }
  });
});

describe('a driver host behind tabrika', withChrome, () => {
  let rig: Rig;
  after(() => rig?.stop());

  it('ends at done, with its process and its file (AT14)', async () => {
    rig = await Rig.start();
    const origin = rig.fixtures.url('');
    assert.equal((await rig.cli(['open', `${origin}/form`])).code, 0);
    const [pid] = rig.hostPids();
    assert.ok(pid !== undefined && alive(pid));
    const done = await rig.cli(['done']);
    assert.deepEqual(done, {
      code: 0,
      stdout: 'tabrika: closed your 1 tab(s) and ended your session (tabrika-drv-1)\n',
      stderr: '',
    });
    await until(() => !alive(pid) || undefined, 'the host to end', 3000);
    assert.equal(readInfo(rig.home, 'tabrika-drv-1', 'darwin'), undefined);
    assert.deepEqual(rig.hostPids(), []);
  });

  it('runs nothing for a call without its token (AT14)', async () => {
    const origin = rig.fixtures.url('');
    assert.equal((await rig.cli(['open', `${origin}/form`])).code, 0);
    const info = readInfo(rig.home, 'tabrika-drv-1', process.platform === 'win32' ? 'win32' : 'darwin');
    assert.ok(info !== undefined);
    const sent = rig.bridge.received.length;
    const response = await fetch(`http://127.0.0.1:${info.port}/run`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ args: ['open', `${origin}/next`], cwd: rig.home }),
    });
    assert.equal(response.status, 401);
    await new Promise((done) => setTimeout(done, 300));
    assert.equal(rig.bridge.received.length, sent);
    assert.deepEqual(await rig.cli(['get', 'url']), { code: 0, stdout: `${origin}/form\n`, stderr: '' });
  });
});

describe('a driver host whose rig stops between two commands', withChrome, () => {
  it('ends with the relay even with its file taken away, and a next command leaves no host and no home', async () => {
    const rig = await Rig.start();
    let stopped = false;
    try {
      const origin = rig.fixtures.url('');
      assert.equal((await rig.cli(['open', `${origin}/form`])).code, 0);
      const [pid] = rig.hostPids();
      assert.ok(pid !== undefined && alive(pid));
      // as a CLI does when the host's proof comes late: the file goes, and the rig no longer finds the host by it
      rmSync(infoPath(rig.home, 'tabrika-drv-1'));
      assert.deepEqual(rig.hostPids(), []);
      await rig.stop();
      stopped = true;
      await until(() => !alive(pid) || undefined, 'the host to end', 10_000);

      // the next command of a run that goes on after its rig stopped: no host stays, and the rig's home stays gone
      const agent = 'tabrika-drv-1';
      const driver = new OwnDriver({
        agent,
        cdpUrl: `ws://127.0.0.1:${rig.config.port}/devtools/browser/${agent}`,
        headers: { authorization: `Bearer ${TOKEN}` },
        home: rig.home,
        waitMs: 5000,
      });
      const next = await driver.run(['get', 'url']);
      assert.equal(next.status, 5);
      assert.match(next.stderr, /^tabrika: Tabrika's own driver did not start: it stopped \(exit 1\)\n$/);
      assert.equal(existsSync(rig.home), false);
    } finally {
      if (!stopped) await rig.stop();
    }
  });
});

describe('a driver host behind tabrika on the loopback link, as on Windows', withChrome, () => {
  it('connects at the first command: the extension reads its link once the proofs are done (AT18)', async () => {
    const rig = await Rig.start({ loopback: true });
    try {
      assert.equal(rig.config.link, 'tcp');
      const origin = rig.fixtures.url('');
      assert.deepEqual(await rig.cli(['open', `${origin}/form`]), {
        code: 0,
        stdout: `✓ Sign up\n  ${origin}/form\n`,
        stderr: '',
      });
    } finally {
      await rig.stop();
    }
  });
});
