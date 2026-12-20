// The agent's end of a remote pairing: `tabrika pair --remote`, its token file, and the tunnel that
// serves the pairing on 127.0.0.1, all against the meeting point in memory and the relay's end (BrowserEnd) with a
// small HTTP server standing in for the relay. No secret is ever printed: asserts compare them as booleans.
import assert from 'node:assert/strict';
import {
  chmodSync,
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
import { createServer, request as httpRequest, type OutgoingHttpHeaders, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import WebSocket, { WebSocketServer } from 'ws';
import { remoteFragment } from '../extension/src/pairing.ts';
import {
  isRemote,
  LOCK_STALE_MS,
  type PairOptions,
  parsePairArgs,
  REMOTE_NEEDS_HOST,
  type RemoteTokenFile,
  readTokenFile,
  updateTokenFile,
  writeNewTokenFile,
} from '../src/cli/pair.ts';
import {
  checkFileOf,
  NOT_BOUND,
  PAIRING_ENDED,
  pairRemote,
  readTunnelInfo,
  startTunnel,
  type Tunnel,
  TunnelError,
  tunnelFor,
  tunnelInfoPath,
} from '../src/cli/tunnel.ts';
import { pairingProof } from '../src/relay/pairing.ts';
import {
  BrowserEnd,
  type BrowserEndState,
  linkBrowserSeat,
  randomId,
  randomSecret,
  seatSecret,
  UNCONFIRMED,
} from '../src/relay/remote.ts';
import { agentHome, removeAgentHomes } from './helpers.ts';
import { MemoryMeetingPoint } from './meeting-point.ts';

const HOUR = 3_600_000;
const BROWSER = 'Google Chrome (person@example.com)';

const folder = mkdtempSync(join(tmpdir(), 'tabrika-tunnel-cli-'));
after(() => {
  rmSync(folder, { recursive: true, force: true });
  removeAgentHomes();
});
let files = 0;
const newPath = () => join(folder, `token-${++files}.json`);

/** Waits until `check` gives something, or fails the test after `ms`. */
async function until<T>(check: () => T | undefined | false, what: string, ms = 5000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const value = check();
    if (value !== undefined && value !== false) return value;
    if (Date.now() > end) assert.fail(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

/** The relay's HTTP side, as the relay serves a tunnelled connection: 403 unconfirmed until the person confirmed, then
 * its status, and an echo on a WebSocket upgrade. It records the Authorization header of every request it gets. */
function fakeRelay() {
  const seen = { asks: 0, authorizations: [] as (string | undefined)[], upgrades: 0 };
  let confirmed = false;
  const server: Server = createServer((req, res) => {
    seen.asks++;
    seen.authorizations.push(req.headers.authorization);
    const send = (status: number, body: unknown) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    if (!confirmed) return send(403, { error: UNCONFIRMED, unconfirmed: true });
    const url = new URL(req.url ?? '/', 'http://relay');
    if (url.pathname === '/status') {
      return send(200, {
        relay: '0.7.0',
        browsers: [{ name: BROWSER, version: '0.7.0' }],
        agent: { browser: BROWSER },
      });
    }
    return send(404, { error: 'no such route' });
  });
  const sockets = new WebSocketServer({ noServer: true });
  server.on('upgrade', (req, socket, head) => {
    seen.authorizations.push(req.headers.authorization);
    sockets.handleUpgrade(req, socket, head, (ws) => {
      seen.upgrades++;
      ws.on('message', (data) => ws.send(`echo ${String(data)}`));
    });
  });
  return {
    server,
    seen,
    confirm: () => {
      confirmed = true;
    },
    stop: () => {
      for (const client of sockets.clients) client.terminate();
      server.closeAllConnections();
    },
  };
}

type Relay = ReturnType<typeof fakeRelay>;

/** `tabrika pair --remote` against the meeting point in memory, and the relay's end that the link the agent printed
 * starts in the person's browser once the person clicks Allow (`allow: false`: the person has not clicked yet).
 * `signal` stands for SIGTERM, SIGINT or SIGHUP sent to the command; `more`, options the agent passes besides. */
async function startPairing(
  meetingPoint: MemoryMeetingPoint,
  relay: Relay,
  tokenFile: string,
  expect?: string,
  allow = true,
  more: Partial<PairOptions> = {},
) {
  const lines: string[] = [];
  const errors: string[] = [];
  let stop: (signal: NodeJS.Signals) => void = () => assert.fail('no signal handler');
  let listening = false;
  const run = pairRemote(
    {
      agent: 'my-agent',
      tokenFile,
      forMs: HOUR,
      remote: meetingPoint.host,
      ...(expect === undefined ? {} : { expect }),
      ...more,
    },
    {
      meetingPoint,
      home: agentHome(),
      sleep: (ms) => new Promise((resolve) => setTimeout(resolve, Math.min(ms, 10))),
      now: Date.now,
      out: (line) => lines.push(line),
      err: (line) => errors.push(line),
      signals: (handler) => {
        stop = handler;
        listening = true;
        return () => {
          listening = false;
        };
      },
    },
  );
  let settled: number | undefined;
  void run.then((status) => {
    settled = status;
  });
  const link = await until(() => lines.find((line) => line.startsWith('https://')), 'the link');
  const url = new URL(link);
  const id = /^\/pair\/([A-Za-z0-9_-]{22})$/.exec(url.pathname)?.[1];
  const parts = remoteFragment(url.hash.slice(1));
  assert.ok(id !== undefined && parts !== undefined, 'the printed link is a remote link');
  assert.equal(url.host, meetingPoint.host);
  assert.equal(parts.agent, 'my-agent');
  assert.equal(parts.forMs, HOUR);
  const state: BrowserEndState = {
    id,
    agent: parts.agent,
    forMs: parts.forMs,
    seat: linkBrowserSeat(parts.code),
    code: parts.code,
  };
  const seen = { number: undefined as string | undefined, gone: '' };
  const end = new BrowserEnd(meetingPoint, state, {
    first: (number) => {
      seen.number = number;
    },
    saved: () => {},
    stream: (socket) => {
      relay.server.emit('connection', socket);
    },
    status: (status, why) => {
      if (status === 'gone') seen.gone = why;
    },
  });
  // The person clicks Allow a moment after the link went out: the agent tried in the meantime.
  await new Promise((resolve) => setTimeout(resolve, 30));
  if (allow) end.start();
  return {
    run,
    settled: () => settled,
    lines,
    errors,
    end,
    state,
    seen,
    id,
    code: parts.code,
    signal: (name: NodeJS.Signals) => stop(name),
    listening: () => listening,
  };
}

/** Whether the meeting point still holds a pairing's room: its browser seat opens a control socket. */
async function roomHeld(meetingPoint: MemoryMeetingPoint, id: string, code: string): Promise<boolean> {
  try {
    (await meetingPoint.control(id, linkBrowserSeat(code))).close();
    return true;
  } catch (error) {
    return (error as { status?: number }).status !== 404;
  }
}

/** A pairing the person confirmed: the token file holds K. */
async function pairedFile(meetingPoint: MemoryMeetingPoint, relay: Relay) {
  const tokenFile = newPath();
  const pairing = await startPairing(meetingPoint, relay, tokenFile);
  await until(() => pairing.lines.some((line) => line.startsWith('The number is')), 'the number');
  relay.confirm();
  pairing.end.confirm(Date.now() + HOUR);
  assert.equal(await pairing.run, 0);
  return { tokenFile, pairing };
}

/** One request to the tunnel with exactly these headers. */
function get(port: number, path: string, headers: OutgoingHttpHeaders): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const request = httpRequest({ host: '127.0.0.1', port, path, headers, agent: false }, (response) => {
      const chunks: Buffer[] = [];
      response.on('data', (chunk: Buffer) => chunks.push(chunk));
      response.on('end', () =>
        resolve({ status: response.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') }),
      );
    });
    request.on('error', reject);
    request.end();
  });
}

describe('tabrika pair --remote and tabrika tunnel', () => {
  it('a remote token file is replaced by rename under its lock', async () => {
    const path = newPath();
    const file: RemoteTokenFile = {
      v: 1,
      remote: 'meeting.test',
      pairing: randomId(),
      agentSeat: randomSecret(),
      agent: 'my-agent',
    };
    writeNewTokenFile(path, file);
    assert.throws(() => writeNewTokenFile(path, file), /EEXIST/, 'wx refuses a path that is there');
    assert.equal(statSync(path).mode & 0o777, 0o600);
    const read = readTokenFile(path);
    assert.ok(isRemote(read) && read.key === undefined && read.agent === 'my-agent');

    // Two at once: each runs on the other's result, one after the other.
    const key = randomSecret();
    const seat = randomSecret();
    const before = statSync(path).ino;
    await Promise.all([
      updateTokenFile(path, (current) => ({ ...current, key })),
      updateTokenFile(path, (current) => ({ ...current, agentSeat: seat })),
    ]);
    let now = readTokenFile(path);
    assert.ok(isRemote(now) && now.key === key && now.agentSeat === seat, 'both replacements landed');
    assert.notEqual(statSync(path).ino, before, 'a new file renamed over it, never written in place');
    assert.equal(statSync(path).mode & 0o777, 0o600);

    // A held lock makes a replacement wait; it lands once the lock goes.
    const lock = `${path}.lock`;
    writeFileSync(lock, '1\n', { mode: 0o600, flag: 'wx' }); // the lock as another tabrika holds it
    const other = randomSecret();
    let landed = false;
    const waiting = updateTokenFile(path, (current) => ({ ...current, agentSeat: other })).then(() => {
      landed = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(landed, false, 'it waits for the lock');
    rmSync(lock);
    await waiting;
    now = readTokenFile(path);
    assert.ok(isRemote(now) && now.agentSeat === other && now.key === key);

    // A lock left by a tabrika that stopped is taken over once it is old.
    writeFileSync(lock, '1\n', { mode: 0o600, flag: 'wx' });
    const old = (Date.now() - LOCK_STALE_MS - 5000) / 1000;
    utimesSync(lock, old, old);
    await updateTokenFile(path, (current) => ({ ...current, agentSeat: seat }));
    now = readTokenFile(path);
    assert.ok(isRemote(now) && now.agentSeat === seat);
    assert.deepEqual(
      readdirSync(folder).filter((name) => name.startsWith(path.slice(folder.length + 1))),
      [path.slice(folder.length + 1)],
      'no .tmp or .lock left beside it',
    );

    // Every field is checked, and a file others can read is refused.
    const bad = newPath();
    writeFileSync(bad, JSON.stringify({ ...file, remote: '10.0.0.1' }), { mode: 0o600 });
    assert.throws(() => readTokenFile(bad), /not a Tabrika token file/);
    const short = newPath();
    writeFileSync(short, JSON.stringify({ ...file, key: 'k'.repeat(42) }), { mode: 0o600 });
    assert.throws(() => readTokenFile(short), /not a Tabrika token file/);
    const loose = newPath();
    writeFileSync(loose, JSON.stringify(file), { mode: 0o644 });
    assert.throws(() => readTokenFile(loose), /readable by others/);
  });

  it('pairs end to end in memory with a relay older than 0.12.0: one number at both ends, no key proof, K kept, the seat re-registered, then waits for the person', async () => {
    const meetingPoint = new MemoryMeetingPoint();
    const relay = fakeRelay();
    const tokenFile = newPath();
    const pairing = await startPairing(meetingPoint, relay, tokenFile);
    const numberLine = await until(
      () => pairing.lines.find((line) => line.startsWith('The number is')),
      'the number the agent shows',
    );
    await until(() => pairing.seen.number !== undefined, 'the number the browser shows');
    assert.ok(numberLine === `The number is ${pairing.seen.number}.`, 'both ends show the same number');
    const check = checkFileOf(tokenFile);
    assert.ok(readFileSync(check, 'utf8') === `${pairing.seen.number}\n`, 'the check file holds the same number');
    assert.match(readFileSync(check, 'utf8'), /^\d{3} \d{3}\n$/);
    if (process.platform !== 'win32') assert.equal(statSync(check).mode & 0o777, 0o600);

    // It waits: the relay answers unconfirmed until the person confirms.
    await until(() => relay.seen.asks >= 2, 'the agent asking again');
    assert.equal(pairing.settled(), undefined, 'still waiting for the person');
    const file = readTokenFile(tokenFile);
    assert.ok(isRemote(file));
    const key = pairing.state.key;
    assert.ok(key !== undefined && file.key === key, 'the file keeps K');
    assert.ok(file.agentSeat === seatSecret(Buffer.from(key, 'base64url'), 'agent'), "and the agent's new seat");
    assert.equal(statSync(tokenFile).mode & 0o777, 0o600);

    relay.confirm();
    pairing.end.confirm(Date.now() + HOUR);
    assert.equal(await pairing.run, 0);
    assert.deepEqual(pairing.errors, []);
    assert.equal(existsSync(check), false, 'paired: the check file is gone');
    assert.equal(pairing.listening(), false, 'no signal handler is left');
    const said = pairing.lines.join('\n');
    assert.ok(said.includes(`my-agent is paired with ${BROWSER}`));
    // the relay picked no tabrika-keys/1: the agent sent no proof, and says its pairing is bound to no key
    assert.ok(pairing.lines.includes(NOT_BOUND), said);
    assert.equal((readTokenFile(tokenFile) as { keyRef?: unknown }).keyRef, undefined);
    assert.ok(said.includes(`TABRIKA_TOKEN_FILE='${tokenFile}'`));
    assert.ok(!said.includes(key) && !said.includes(file.agentSeat), 'neither K nor the seat is printed');
    const notLink = pairing.lines.filter((line) => !line.startsWith('https://')).join('\n');
    assert.ok(!notLink.includes(pairing.code), "the link's code is in the link alone");
    assert.deepEqual(
      relay.seen.authorizations.filter((value) => value !== undefined),
      [],
      'no Authorization goes to the relay',
    );
    pairing.end.stop();
    relay.stop();
  });

  it('with --require-keys, refuses a relay that picks no key proof: the link ends, nothing is shown, kept or paired', async () => {
    const meetingPoint = new MemoryMeetingPoint();
    const relay = fakeRelay();
    const tokenFile = newPath();
    const pairing = await startPairing(meetingPoint, relay, tokenFile, undefined, true, { requireKeys: true });
    assert.equal(await pairing.run, 3);
    assert.deepEqual(pairing.errors, [
      "tabrika: the browser's Tabrika is older than 0.12.0 and cannot prove its key; ask the person to update it, or pair without --require-keys",
    ]);
    assert.ok(!pairing.lines.some((line) => line.startsWith('The number is')), 'no number to compare');
    assert.ok(!pairing.lines.includes(NOT_BOUND));
    assert.equal(existsSync(tokenFile), false, 'the token file is removed');
    assert.equal(existsSync(checkFileOf(tokenFile)), false, 'and no check file is left');
    assert.equal(await roomHeld(meetingPoint, pairing.id, pairing.code), false, 'the link no longer works');
    assert.equal(relay.seen.asks, 0, 'nothing reached the relay');
    pairing.end.stop();
    relay.stop();
  });

  it("needs the browser owner's meeting point: Tabrika names none of its own", () => {
    const file = ['--token-file', '/tmp/never-written.json', '--read', 'example.com']; // sites: a pairing names them since 0.11.0
    const none = parsePairArgs(['my-agent', '--remote', ...file], {});
    assert.equal(none, REMOTE_NEEDS_HOST);
    assert.match(REMOTE_NEEDS_HOST, /#a-meeting-point-of-your-own$/, 'it says how to deploy one');
    const given = parsePairArgs(['my-agent', '--remote', 'Tabrika.Example.com', ...file], {});
    assert.equal(typeof given === 'string' ? given : given.remote, 'tabrika.example.com');
    const fromEnv = parsePairArgs(['my-agent', '--remote', ...file], { TABRIKA_MEETING_POINT: 'tabrika.example.com' });
    assert.equal(typeof fromEnv === 'string' ? fromEnv : fromEnv.remote, 'tabrika.example.com');
    const agentAfter = parsePairArgs(['--remote', 'my-agent', ...file], {
      TABRIKA_MEETING_POINT: 'tabrika.example.com',
    });
    assert.deepEqual(
      typeof agentAfter === 'string' ? agentAfter : [agentAfter.agent, agentAfter.remote],
      ['my-agent', 'tabrika.example.com'],
      'a name with no dot after --remote is the agent',
    );
    for (const wrong of ['https://tabrika.example.com', 'tabrika.example.com/pair', 'tabrika.example.com:443']) {
      assert.match(
        String(parsePairArgs(['my-agent', '--remote', wrong, ...file], {})),
        /is not a meeting point's address/,
      );
    }
  });

  it('refuses --expect with --remote, and gives up cleanly when the person ends the pairing before the number', async () => {
    const refused = parsePairArgs(
      [
        'my-agent',
        '--remote',
        'tabrika.example.com',
        '--expect',
        'Brave',
        '--token-file',
        '/tmp/never-written.json',
        '--read',
        'example.com',
      ],
      {},
    );
    assert.equal(typeof refused, 'string');
    assert.match(String(refused), /--expect is for a pairing on this computer/);
    assert.match(String(refused), /the person types the code this command prints/, 'what the person does now');
    assert.doesNotMatch(String(refused), /compare the number/i);
    const meetingPoint = new MemoryMeetingPoint();
    const relay = fakeRelay();
    const tokenFile = newPath();
    const pairing = await startPairing(meetingPoint, relay, tokenFile);
    await until(() => pairing.lines.some((line) => line.startsWith('The number is')), 'the number');
    await pairing.end.end();
    assert.equal(await pairing.run, 3);
    assert.equal(existsSync(tokenFile), false, 'the token file is removed');
    assert.equal(existsSync(checkFileOf(tokenFile)), false, 'and the check file');
    relay.stop();
  });

  for (const [signal, status] of [
    ['SIGTERM', 143],
    ['SIGINT', 130],
  ] as const) {
    it(`ends its room when it gets ${signal} before Allow, and exits`, async () => {
      const meetingPoint = new MemoryMeetingPoint();
      const relay = fakeRelay();
      const tokenFile = newPath();
      const pairing = await startPairing(meetingPoint, relay, tokenFile, undefined, false);
      assert.equal(await roomHeld(meetingPoint, pairing.id, pairing.code), true);
      const started = Date.now();
      pairing.signal(signal);
      assert.equal(await pairing.run, status);
      assert.equal(await roomHeld(meetingPoint, pairing.id, pairing.code), false, 'the room ended');
      assert.ok(Date.now() - started < 2000, 'within 2 s');
      assert.equal(existsSync(tokenFile), false, 'the token file is removed');
      assert.ok(pairing.errors.some((line) => line.includes(`stopped by ${signal}`)));
      assert.equal(pairing.listening(), false);
      relay.stop();
    });
  }

  it('removes the check file when it gets a signal after the number', async () => {
    const meetingPoint = new MemoryMeetingPoint();
    const relay = fakeRelay();
    const tokenFile = newPath();
    const pairing = await startPairing(meetingPoint, relay, tokenFile);
    await until(() => pairing.lines.some((line) => line.startsWith('The number is')), 'the number');
    assert.equal(existsSync(checkFileOf(tokenFile)), true);
    pairing.signal('SIGHUP');
    assert.equal(await pairing.run, 129);
    assert.equal(existsSync(checkFileOf(tokenFile)), false, 'interrupted: the check file is gone');
    assert.equal(existsSync(tokenFile), false);
    assert.equal(await roomHeld(meetingPoint, pairing.id, pairing.code), false, 'the room ended');
    pairing.end.stop();
    relay.stop();
  });

  it('removes a check file a run before left, before this run prints its link', async () => {
    const meetingPoint = new MemoryMeetingPoint();
    const relay = fakeRelay();
    const tokenFile = newPath();
    writeFileSync(checkFileOf(tokenFile), '123 456\n', { mode: 0o600 }); // a run killed outright left its number
    const pairing = await startPairing(meetingPoint, relay, tokenFile, undefined, false);
    assert.equal(existsSync(checkFileOf(tokenFile)), false, 'no number before this run knows its own');
    pairing.signal('SIGTERM');
    assert.equal(await pairing.run, 143);
    relay.stop();
  });

  it('leaves the check file beside a token file still there: a live run may hold both, and this run is refused', async () => {
    const tokenFile = newPath();
    writeFileSync(tokenFile, '{}\n', { mode: 0o600 });
    writeFileSync(checkFileOf(tokenFile), '123 456\n', { mode: 0o600 });
    const errors: string[] = [];
    const status = await pairRemote(
      { agent: 'my-agent', tokenFile, forMs: HOUR, remote: 'tabrika.example.com' },
      {
        meetingPoint: new MemoryMeetingPoint(),
        home: agentHome(),
        sleep: async () => {},
        now: Date.now,
        out: () => {},
        err: (line) => errors.push(line),
        signals: () => () => {},
      },
    );
    assert.equal(status, 2);
    assert.match(errors.join('\n'), /already exists/);
    assert.equal(readFileSync(checkFileOf(tokenFile), 'utf8'), '123 456\n');
  });

  it('removes the check file it wrote when it gets a signal, even once its token file is gone', async () => {
    const meetingPoint = new MemoryMeetingPoint();
    const relay = fakeRelay();
    const tokenFile = newPath();
    const pairing = await startPairing(meetingPoint, relay, tokenFile);
    await until(() => pairing.lines.some((line) => line.startsWith('The number is')), 'the number');
    rmSync(tokenFile); // removed by hand while the person types the code
    pairing.signal('SIGTERM');
    assert.equal(await pairing.run, 143);
    assert.equal(existsSync(checkFileOf(tokenFile)), false, 'its own check file is gone');
    pairing.end.stop();
    relay.stop();
  });

  it('says the person refused when the room ends before Allow, at once', async () => {
    const meetingPoint = new MemoryMeetingPoint();
    const relay = fakeRelay();
    const tokenFile = newPath();
    const pairing = await startPairing(meetingPoint, relay, tokenFile, undefined, false);
    // what the person's Tabrika does on Refuse: it ends the room with the link's browser seat
    await meetingPoint.end(pairing.id, linkBrowserSeat(pairing.code));
    assert.equal(await pairing.run, 3);
    assert.ok(pairing.errors.some((line) => line.startsWith('tabrika: the person refused')));
    assert.equal(existsSync(tokenFile), false);
    assert.equal(existsSync(checkFileOf(tokenFile)), false);
    relay.stop();
  });

  describe('the tunnel needs nothing from ~/.tabrika', () => {
    const home = mkdtempSync(join(tmpdir(), 'tabrika-tunnel-home-'));
    const state = join(home, '.tabrika');
    const saved = { HOME: process.env.HOME, TABRIKA_HOME: process.env.TABRIKA_HOME };
    let tunnel: Tunnel | undefined;
    after(async () => {
      await tunnel?.close();
      if (saved.HOME === undefined) delete process.env.HOME;
      else process.env.HOME = saved.HOME;
      if (saved.TABRIKA_HOME !== undefined) process.env.TABRIKA_HOME = saved.TABRIKA_HOME;
      chmodSync(state, 0o700);
      rmSync(home, { recursive: true, force: true });
    });

    it('serves the pairing with its local token, answers /proof itself, and says 410 once the pairing ended', async () => {
      mkdirSync(state, { mode: 0o000 });
      process.env.HOME = home;
      delete process.env.TABRIKA_HOME;
      const meetingPoint = new MemoryMeetingPoint();
      const relay = fakeRelay();
      const { tokenFile, pairing } = await pairedFile(meetingPoint, relay);

      const dialled: string[] = [];
      tunnel = await startTunnel(tokenFile, {
        meetingPoint: (host) => {
          dialled.push(host);
          return meetingPoint;
        },
      });
      assert.deepEqual(dialled, [meetingPoint.host], "the tunnel dials the token file's own meeting point");
      const info = readTunnelInfo(tokenFile);
      assert.ok(info !== undefined && info.port === tunnel.port && info.pid === process.pid);
      assert.equal(statSync(tunnelInfoPath(tokenFile)).mode & 0o777, 0o600);
      const auth = { authorization: `Bearer ${info.token}` };
      const host = { host: `127.0.0.1:${info.port}` };

      const asked = relay.seen.authorizations.length;
      const status = await get(info.port, '/status?agent=my-agent', { ...host, ...auth });
      assert.equal(status.status, 200);
      assert.equal((JSON.parse(status.body) as { agent: { browser: string } }).agent.browser, BROWSER);
      assert.ok(relay.seen.authorizations.length > asked, 'the request reached the relay');
      assert.ok(
        relay.seen.authorizations.every((value) => value === undefined),
        'without the local token',
      );

      assert.equal((await get(info.port, '/status?agent=my-agent', host)).status, 401, 'no token');
      assert.equal(
        (await get(info.port, '/status?agent=my-agent', { ...host, authorization: `Bearer ${randomSecret()}` })).status,
        401,
        'another token',
      );
      assert.equal(
        (await get(info.port, '/status', { ...host, ...auth, origin: 'https://example.com' })).status,
        403,
        'a web page',
      );
      assert.equal((await get(info.port, '/status', { ...auth, host: 'example.com' })).status, 403, 'another host');
      assert.equal((await get(info.port, '//', host)).status, 400, 'a path the URL parser refuses');
      assert.equal((await get(info.port, '//:', { ...host, ...auth })).status, 400);
      await assert.rejects(
        startTunnel(tokenFile, { meetingPoint }),
        (error: unknown) => error instanceof TunnelError && error.code === 0,
        'a second tunnel on the file stops at once',
      );
      assert.equal(readTunnelInfo(tokenFile)?.token, info.token, 'the first keeps the file');
      assert.equal((await get(info.port, '/status?agent=my-agent', { ...host, ...auth })).status, 200, 'and serves on');

      const nonce = 'ab'.repeat(16);
      const proof = await get(info.port, `/proof/${nonce}?pairing=${pairing.id}`, host);
      assert.equal(proof.status, 200);
      assert.ok(
        (JSON.parse(proof.body) as { proof: string }).proof === pairingProof(info.token, nonce),
        'the proof of the local token, answered here',
      );
      assert.equal(
        (await get(info.port, `/proof/${nonce}?pairing=${randomId()}`, host)).status,
        409,
        "another pairing's: never read as this one ended",
      );

      // The CDP WebSocket: an upgrade, then bytes both ways.
      const ws = new WebSocket(`ws://127.0.0.1:${info.port}/devtools/browser/my-agent`, { headers: auth });
      await new Promise((resolve, reject) => {
        ws.once('open', resolve);
        ws.once('error', reject);
      });
      const echoed = new Promise<string>((resolve) => ws.once('message', (data) => resolve(String(data))));
      ws.send('hello');
      assert.equal(await echoed, 'echo hello');
      assert.equal(relay.seen.upgrades, 1);
      assert.ok(relay.seen.authorizations.every((value) => value === undefined));
      ws.close();

      // Found by the CLI: the tunnel running is used, none started.
      let started = 0;
      const found = await tunnelFor(tokenFile, pairing.id, () => {
        started++;
        return undefined;
      });
      assert.ok(found.port === info.port && started === 0);
      assert.deepEqual(readdirSync(home), ['.tabrika'], 'nothing written in HOME');

      // The person ends the pairing: the next request hears it.
      await pairing.end.end();
      const gone = await get(info.port, '/status?agent=my-agent', { ...host, ...auth });
      assert.equal(gone.status, 410);
      assert.equal((JSON.parse(gone.body) as { error: string }).error, PAIRING_ENDED);
      assert.equal(await tunnel.closed, 'ended');
      assert.equal(existsSync(tunnelInfoPath(tokenFile)), false, '.tunnel.json is removed');
      relay.stop();
    });
  });

  it('the CLI starts a tunnel when none runs, maps its exit, and a tunnel with nothing to do stops', async () => {
    const meetingPoint = new MemoryMeetingPoint();
    const relay = fakeRelay();
    const { tokenFile, pairing } = await pairedFile(meetingPoint, relay);
    let started: Tunnel | undefined;
    const found = await tunnelFor(tokenFile, pairing.id, () => {
      void startTunnel(tokenFile, { meetingPoint, idleMs: 100 }).then((tunnel) => {
        started = tunnel;
      });
      return undefined;
    });
    assert.ok(started !== undefined && found.port === started.port);
    assert.equal(await started.closed, 'idle');
    assert.equal(existsSync(tunnelInfoPath(tokenFile)), false);

    await assert.rejects(
      tunnelFor(tokenFile, pairing.id, () => ({ exited: Promise.resolve(3) }), 2000),
      (error) => error instanceof TunnelError && error.code === 3 && error.message === PAIRING_ENDED,
    );
    pairing.end.stop();
    relay.stop();
  });
});
