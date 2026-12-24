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
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  truncateSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { createServer, request as httpRequest, type OutgoingHttpHeaders, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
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
  runWith,
  updateTokenFile,
  writeNewTokenFile,
} from '../src/cli/pair.ts';
import {
  checkFileOf,
  pairStepCommand,
  readSteps,
  STEPS_BEAT_MS,
  stepsFileOf,
  typedLine,
} from '../src/cli/pair-steps.ts';
import { download, OLD_RELAY, savedName, type TransferIo, upload } from '../src/cli/transfer.ts';
import {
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
import type { Download } from '../src/relay/browser.ts';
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
  every?: (ms: number, work: () => void) => () => void,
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
      ...(every === undefined ? {} : { every }),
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

/** `tabrika pair next` or `tabrika pair typed` on a token file, `now` by its clock, which its waits move on. */
async function stepOf(tokenFile: string, command: 'next' | 'typed', more: string[] = [], now = Date.now()) {
  const out: string[] = [];
  const err: string[] = [];
  let clock = now;
  const status = await pairStepCommand([command, '--token-file', tokenFile, ...more], {
    home: agentHome(),
    now: () => clock,
    sleep: async (ms) => {
      clock += ms;
    },
    out: (line) => out.push(line),
    err: (line) => err.push(line),
  });
  return { status, out: out.join('\n'), err: err.join('\n') };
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
    const told = await stepOf(tokenFile, 'next');
    assert.match(told.out, /^End your turn with this number in your message/);
    assert.ok(told.out.split('\n').includes(pairing.seen.number ?? ''), 'and `pair next` says it');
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
    // a number was shown: how to run commands comes with the person's word, which trusts no browser here
    assert.ok(pairing.lines.at(-1)?.includes(`same number, then run ${typedLine(tokenFile)}: `), said);
    assert.ok(!said.includes(runWith(tokenFile)));
    const word = await stepOf(tokenFile, 'typed');
    assert.equal(word.status, 0, word.err);
    assert.match(word.out, /no browser is trusted/);
    assert.ok(
      word.out.endsWith(
        `tabrika --token-file '${tokenFile}' <command>\`, or with the variable TABRIKA_TOKEN_FILE set to that path.`,
      ),
      word.out,
    );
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
      const stopped = await stepOf(tokenFile, 'next', ['--after', 'link']);
      assert.equal(stopped.status, 3);
      assert.ok(stopped.out.includes(`it was stopped by ${signal}; the link no longer works`), stopped.out);
      assert.ok(!readFileSync(stepsFileOf(tokenFile), 'utf8').includes(pairing.code), 'nor is the link kept');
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

  it('counts as stopped 30 seconds after its process was killed, and not while it runs (AT9)', async () => {
    const meetingPoint = new MemoryMeetingPoint();
    const relay = fakeRelay();
    const tokenFile = newPath();
    // the timer in the test's hand: a killed process writes nothing more, and its files stay
    const beats: { ms: number; work: () => void; on: boolean }[] = [];
    const pairing = await startPairing(meetingPoint, relay, tokenFile, undefined, false, {}, (ms, work) => {
      const beat = { ms, work, on: true };
      beats.push(beat);
      return () => {
        beat.on = false;
      };
    });
    const [beat] = beats;
    assert.ok(beat !== undefined && beat.ms === STEPS_BEAT_MS && beat.ms < 10_000);
    const before = statSync(stepsFileOf(tokenFile)).ino;
    beat.work();
    assert.notEqual(statSync(stepsFileOf(tokenFile)).ino, before, 'each beat writes the step again');
    const written = Date.parse(readSteps(tokenFile)?.at ?? '');
    assert.equal((await stepOf(tokenFile, 'next', [], written + 29_000)).status, 0);
    const killed = await stepOf(tokenFile, 'next', ['--after', 'link'], written + 31_000);
    assert.equal(killed.status, 3);
    assert.match(killed.out, /its command stopped/);
    assert.ok(!readFileSync(stepsFileOf(tokenFile), 'utf8').includes(pairing.code), 'nor does its file keep the link');
    assert.match(killed.out, /new --token-file path/);
    assert.ok(!killed.out.includes(pairing.code));
    const word = await stepOf(tokenFile, 'typed', [], written + 31_000);
    assert.equal(word.status, 3);
    pairing.signal('SIGTERM');
    assert.equal(await pairing.run, 143);
    assert.equal(beat.on, false, 'no timer is left');
    relay.stop();
  });

  it('takes the place of the steps an earlier pairing left, and says why a link could not be made', async () => {
    const tokenFile = newPath();
    const left = { v: 1, pairing: randomId(), step: 'ended', at: new Date().toISOString(), why: 'the person refused' };
    writeFileSync(stepsFileOf(tokenFile), JSON.stringify(left), { mode: 0o600 });
    const meetingPoint = new MemoryMeetingPoint();
    const relay = fakeRelay();
    const pairing = await startPairing(meetingPoint, relay, tokenFile, undefined, false);
    assert.equal(readSteps(tokenFile)?.pairing, pairing.id);
    pairing.signal('SIGTERM');
    await pairing.run;
    relay.stop();

    class NoRoom extends MemoryMeetingPoint {
      override create(): Promise<void> {
        return Promise.reject(new Error('the meeting point did not answer'));
      }
    }
    const other = newPath();
    const io = { home: agentHome(), now: Date.now, sleep: async () => {}, out: () => {}, err: () => {} };
    const status = await pairRemote(
      { agent: 'my-agent', tokenFile: other, forMs: HOUR, remote: 'meeting.test' },
      { ...io, meetingPoint: new NoRoom(), signals: () => () => {} },
    );
    assert.equal(status, 4);
    assert.equal(existsSync(other), false);
    const why = await stepOf(other, 'next');
    assert.equal(why.status, 3);
    assert.match(why.out, /The pairing ended: the meeting point did not answer; no pairing was made/);
  });

  it('pairs as before when its steps cannot be written, and says so', async () => {
    const meetingPoint = new MemoryMeetingPoint();
    const relay = fakeRelay();
    const tokenFile = newPath();
    mkdirSync(stepsFileOf(tokenFile));
    const pairing = await startPairing(meetingPoint, relay, tokenFile);
    await until(() => pairing.lines.some((line) => line.startsWith('The number is')), 'the number');
    relay.confirm();
    pairing.end.confirm(Date.now() + HOUR);
    assert.equal(await pairing.run, 0);
    assert.equal(pairing.errors.length, 1);
    assert.match(pairing.errors[0] ?? '', /cannot write .*\.steps/);
    assert.match(pairing.lines.at(-1) ?? '', /^Use it only once the person says their page showed the same number: /);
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

  describe("a paired agent's files through its token file (AT14)", () => {
    /** The person's relay as a token file reaches it, here or through the tunnel: it keeps each file sent and names
     * where, and serves download 7's bytes. It records every request, the bytes of each. */
    function fileRelay(served: Buffer) {
      const seen: { method: string; url: string; authorized: boolean; bytes: Buffer }[] = [];
      const token = randomSecret();
      const server = createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on('data', (chunk: Buffer) => chunks.push(chunk));
        req.on('end', () => {
          const url = req.url ?? '/';
          seen.push({
            method: req.method ?? '',
            url,
            authorized: req.headers.authorization === `Bearer ${token}`,
            bytes: Buffer.concat(chunks),
          });
          const send = (status: number, body: unknown) => {
            res.writeHead(status, { 'content-type': 'application/json' });
            res.end(JSON.stringify(body));
          };
          const name = new URL(url, 'http://relay').searchParams.get('name');
          if (req.method === 'PUT' && url.startsWith('/files/qa-remote?')) {
            return send(201, { path: `/Users/person/.tabrika/uploads/P/0123456789abcdef/${name}` });
          }
          if (req.method === 'GET' && url === '/downloads/qa-remote/9') {
            return send(410, { error: "tabrika: qa-remote's pairing already took download 9", taken: true });
          }
          if (req.method === 'GET' && url === '/downloads/qa-remote/7') {
            res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': served.length });
            return res.end(served);
          }
          return send(404, { error: 'not found' });
        });
      });
      return { server, seen, token };
    }

    function io() {
      const ran: string[][] = [];
      const out: string[] = [];
      const errors: string[] = [];
      const value: TransferIo = {
        run: (args) => {
          ran.push(args);
          return { status: 0, stdout: '✓ Done\n', stderr: '' };
        },
        out: (line) => out.push(line),
        err: (line) => errors.push(line),
      };
      return { value, ran, out, errors };
    }

    it('sends each file with PUT /files and its own path, uploads by that path, refuses before sending, and downloads bytes alone', async () => {
      const served = Buffer.from(Array.from({ length: 4096 }, (_, at) => at % 251));
      const relay = fileRelay(served);
      await new Promise<void>((resolve) => relay.server.listen(0, '127.0.0.1', resolve));
      const { port } = relay.server.address() as AddressInfo;
      try {
        // a token file, as `tabrika pair` writes it on this computer (a remote one's tunnel answers the same)
        const tokenFile = newPath();
        writeFileSync(
          tokenFile,
          JSON.stringify({
            v: 1,
            relay: `http://127.0.0.1:${port}`,
            pairing: randomId(),
            token: relay.token,
            agent: 'qa-remote',
          }),
          { mode: 0o600 },
        );
        const file = readTokenFile(tokenFile);
        assert.ok(!isRemote(file));
        const to = { port: file.port, token: file.token, version: '0.15.0' };

        const x = join(folder, 'x');
        mkdirSync(x);
        const report = join(x, 'report.pdf');
        const bytes = Buffer.from(Array.from({ length: 2048 }, (_, at) => (at * 7) % 256));
        writeFileSync(report, bytes);
        // named through a symlinked folder: the file's own path, every symlink followed, is what the relay notes it by,
        // and what agent-browser, which checks the file on this computer, is given; never the person's saved path
        const linked = join(folder, 'linked');
        symlinkSync(x, linked);
        const own = realpathSync(report);
        const sent = io();
        const named = join(linked, 'report.pdf');
        assert.equal(await upload(to, file.agent, ['#file', named], sent.value), 0, sent.errors.join('\n'));
        assert.deepEqual(
          relay.seen.map(({ method, url, authorized }) => {
            const { pathname, searchParams } = new URL(url, 'http://relay');
            return { method, pathname, name: searchParams.get('name'), from: searchParams.get('from'), authorized };
          }),
          [{ method: 'PUT', pathname: '/files/qa-remote', name: 'report.pdf', from: own, authorized: true }],
        );
        assert.notEqual(own, named);
        assert.ok(relay.seen[0]?.bytes.equals(bytes), 'the bytes of the file');
        assert.deepEqual(sent.ran, [['upload', '#file', own]]);
        assert.deepEqual(sent.out, ['✓ Done']);

        // refused before anything is sent: a folder, a shared folder's path, a file over 100 MB, with a good one beside
        const big = join(x, 'big.bin');
        writeFileSync(big, '');
        truncateSync(big, 100 * 1024 * 1024 + 1); // sparse: no disk taken
        for (const [files, why] of [
          [[report, x], /is a folder/],
          [['\\\\host\\share\\a'], /shared folder/],
          [['//host/share/a'], /shared folder/],
          [[big, report], /over 100 MB/],
          [[join(x, 'gone.pdf')], /is not there/],
        ] as const) {
          const refused = io();
          assert.equal(await upload(to, file.agent, ['#file', ...files], refused.value), 2);
          assert.match(refused.errors.join('\n'), why);
          assert.deepEqual(refused.ran, []);
        }
        assert.equal(relay.seen.length, 1, 'nothing more was sent');

        // a relay older than 0.15.0: by its version before anything is sent, or by its 404 on the route
        const older = io();
        assert.equal(await upload({ ...to, version: '0.14.0' }, file.agent, ['#file', report], older.value), 4);
        assert.deepEqual(older.errors, [OLD_RELAY]);
        assert.equal(relay.seen.length, 1);
        const unknown = io();
        assert.equal(await upload({ port, token: relay.token }, 'other-agent', ['#file', report], unknown.value), 4);
        assert.deepEqual(unknown.errors, [OLD_RELAY]);

        // download 7: the bytes the relay served, never the file at the path a record names
        const decoy = join(x, 'person-downloads.csv');
        writeFileSync(decoy, 'not these bytes');
        const found: Download = {
          id: '7',
          agent: 'qa-remote',
          url: 'https://crm.example.com/report.csv',
          suggestedFilename: '../report.csv',
          state: 'completed',
          path: decoy,
        };
        const target = join(folder, 'got', 'report.csv');
        const got = io();
        assert.equal(await download(to, file.agent, found, target, got.value), 0, got.errors.join('\n'));
        assert.ok(readFileSync(target).equals(served), 'the bytes the relay served');
        assert.equal(statSync(target).mode & 0o777, 0o600);
        assert.equal(relay.seen.at(-1)?.url, '/downloads/qa-remote/7');
        assert.equal(relay.seen.at(-1)?.authorized, true);
        // a target that is there: refused before the fetch, which the relay gives once
        const fetched = relay.seen.length;
        const inFolder = io();
        assert.equal(await download(to, file.agent, found, `${join(folder, 'got')}/`, inFolder.value), 6);
        assert.match(inFolder.errors.join('\n'), /already exists/, 'its own name in a folder, never over a file');
        assert.equal(relay.seen.length, fetched, 'nothing fetched');
        assert.ok(readFileSync(target).equals(served));
        // a relay with no such route (older than 0.15.0) answers its plain 404: the person is asked to update
        const missing = io();
        assert.equal(
          await download(to, file.agent, { ...found, id: '8' }, join(folder, 'got', 'b.csv'), missing.value),
          4,
        );
        assert.deepEqual(missing.errors, [OLD_RELAY]);
        assert.equal(existsSync(join(folder, 'got', 'b.csv')), false);
        // a download given once in full already: refused as such, not as a pairing that ended
        const taken = io();
        assert.equal(
          await download(to, file.agent, { ...found, id: '9' }, join(folder, 'got', 'c.csv'), taken.value),
          6,
        );
        assert.match(taken.errors.join('\n'), /already took download 9/);
        // the name a page chose is held to the names an upload may have, else it is `download`
        assert.equal(savedName('../x/report.csv'), 'report.csv');
        assert.equal(savedName('a\u0007b.pdf'), 'a_b.pdf');
        for (const chosen of ['CON.txt', 'CON .txt', 'report..pdf', 'name.', '..', 'a:b']) {
          assert.equal(savedName(chosen), 'download', chosen);
        }
      } finally {
        relay.server.closeAllConnections();
        await new Promise((resolve) => relay.server.close(resolve));
      }
    });
  });
});
