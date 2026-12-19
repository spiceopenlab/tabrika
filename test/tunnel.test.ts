import assert from 'node:assert/strict';
import { createHash, createHmac, randomBytes } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer as createHttpServer, request as httpRequest } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Duplex } from 'node:stream';
import { describe, it } from 'node:test';
import type { TLSSocket } from 'node:tls';
import { pairingLinkIn, remoteFragment, remoteLinkText } from '../extension/src/pairing.ts';
import type { Site } from '../extension/src/protocol.ts';
import { parsePairArgs } from '../src/cli/pair.ts';
import { checkFileOf, LINK_CHANGED, liveTunnel, pairRemote, tunnelInfoPath } from '../src/cli/tunnel.ts';
import { meetingPointPath } from '../src/relay/config.ts';
import { sitesText } from '../src/relay/grant.ts';
import { Relay } from '../src/relay/relay.ts';
import {
  agentConnection,
  BrowserEnd,
  type BrowserEndState,
  checkNumber,
  linkBrowserSeat,
  linkKey,
  type MeetingPoint,
  MeetingPointError,
  pairingKey,
  randomId,
  randomSecret,
  seatHash,
  seatSecret,
  tlsClient,
  tlsServer,
} from '../src/relay/remote.ts';
import { VERSION } from '../src/version/version.ts';
import { AUTH, until as eventually, FakeExtension, startRelay } from './helpers.ts';
import { MemoryMeetingPoint, tlsRecordsOnly } from './meeting-point.ts';

const HOUR = 3_600_000;
const FOR_MS = 8 * HOUR;
const CRM: Site = { host: 'crm.example.com', write: true };
const MAIL: Site = { host: 'mail.example.com', write: false };
/** The one site the tests of a remote pairing in general name, as a pairing must since 0.11.0, and what the person keeps. */
const EXAMPLE: Site = { host: 'example.com', write: false };
const EXAMPLE_TEXT = sitesText([EXAMPLE]);
const KEPT = { sites: [EXAMPLE], forMs: FOR_MS };

/** Waits until `check` holds, or fails the test after `ms`. */
async function until(check: () => boolean, what: string, ms = 5000): Promise<void> {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) assert.fail(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

/** A pairing as the agent makes it: the room, and both ends' secrets. */
async function newPairing(meetingPoint: MemoryMeetingPoint, agent = 'my-agent') {
  const id = randomId();
  const code = randomSecret();
  const agentSeat = randomSecret();
  const browserSeat = linkBrowserSeat(code);
  await meetingPoint.create(id, seatHash(agentSeat), seatHash(browserSeat));
  return { id, code, agent, agentSeat, browserSeat };
}

/** The relay's end of a pairing the person allowed, with what it told the relay. */
function browserEnd(meetingPoint: MeetingPoint, pairing: Awaited<ReturnType<typeof newPairing>>) {
  const state: BrowserEndState = {
    id: pairing.id,
    agent: pairing.agent,
    forMs: FOR_MS,
    seat: pairing.browserSeat,
    code: pairing.code,
  };
  const seen = { number: undefined as string | undefined, saved: 0, ups: 0, gone: '', streams: [] as TLSSocket[] };
  const end = new BrowserEnd(meetingPoint, state, {
    first: (number) => {
      seen.number = number;
    },
    saved: () => {
      seen.saved++;
    },
    stream: (socket) => {
      seen.streams.push(socket);
    },
    status: (status, why) => {
      if (status === 'up') seen.ups++;
      if (status === 'gone') seen.gone = why;
    },
  });
  return { end, state, seen };
}

/** Two byte streams back to back, like the two sockets of one connection. */
function streamPair(): [Duplex, Duplex] {
  const ends: Duplex[] = [];
  for (let at = 0; at < 2; at++) {
    ends.push(
      new Duplex({
        read() {},
        write(chunk, _encoding, done) {
          ends[1 - at]?.push(chunk);
          done();
        },
        final(done) {
          ends[1 - at]?.push(null);
          done();
        },
      }),
    );
  }
  return [ends[0] as Duplex, ends[1] as Duplex];
}

/** Reads from a socket until `size` bytes came. */
function readBytes(socket: TLSSocket, size: number): Promise<Buffer> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let got = 0;
    const onData = (chunk: Buffer) => {
      chunks.push(chunk);
      got += chunk.length;
      if (got >= size) {
        socket.removeListener('data', onData);
        resolve(Buffer.concat(chunks));
      }
    };
    socket.on('data', onData);
  });
}

describe('the remote tunnel', () => {
  it('pairs with the link, then connects with K: bytes pass, the room sees only TLS records, both ends show one number', async () => {
    const meetingPoint = new MemoryMeetingPoint();
    const pairing = await newPairing(meetingPoint);
    const { end, state, seen } = browserEnd(meetingPoint, pairing);
    end.start();
    await until(() => seen.ups === 1, 'the control socket');

    const first = await agentConnection(
      meetingPoint,
      pairing.id,
      pairing.agentSeat,
      'link',
      linkKey(pairing.code, 'my-agent', FOR_MS),
    );
    const agentNumber = checkNumber(first);
    const key = pairingKey(first);
    first.destroy();
    await until(() => seen.number !== undefined && seen.saved === 1, "the relay's first handshake");
    assert.match(agentNumber, /^\d{3} \d{3}$/);
    assert.equal(seen.number, agentNumber, 'both ends show the same number');
    assert.equal(state.key, key.toString('base64url'), 'the relay keeps K');
    assert.equal(state.code, undefined, 'and no longer the code');
    assert.equal(state.seat, seatSecret(key, 'browser'));

    const agentSeat = seatSecret(key, 'agent');
    assert.equal(await meetingPoint.reseat(pairing.id, pairing.agentSeat, seatHash(agentSeat)), true);
    await until(() => seen.ups === 2, 'the control socket, back with its new secret');

    const later = await agentConnection(meetingPoint, pairing.id, agentSeat, 'pairing', key);
    await until(() => seen.streams.length === 1, 'the stream the relay serves');
    const served = seen.streams[0] as TLSSocket;
    const marker = Buffer.from('GET /status HTTP/1.1 tabrika-plain-marker');
    later.write(marker);
    assert.deepEqual(await readBytes(served, marker.length), marker);
    const big = Buffer.alloc(3 * 1024 * 1024, 7);
    served.write(big);
    assert.equal((await readBytes(later, big.length)).length, big.length);
    const streams = meetingPoint.passed.map((frames) => Buffer.concat(frames)).filter((stream) => stream.length > 0);
    assert.equal(streams.length, 4, 'two connections, two ends each');
    for (const stream of streams) {
      assert.equal(stream.indexOf('tabrika-plain-marker'), -1, 'the room passed no plain text');
      assert.ok(tlsRecordsOnly(stream), 'TLS records only');
    }

    await assert.rejects(
      agentConnection(meetingPoint, pairing.id, pairing.agentSeat, 'link', linkKey(pairing.code, 'my-agent', FOR_MS)),
      (error: unknown) => error instanceof MeetingPointError && error.status === 403,
      "the link's secrets open nothing once both seats re-registered",
    );
    later.destroy();
    served.destroy();
    await end.end();
    assert.equal(meetingPoint.openSockets(pairing.id), 0, 'the end closes every socket');
  });

  it("refuses the link's key once K exists, and a link edited to another name or length", async () => {
    const meetingPoint = new MemoryMeetingPoint();
    const pairing = await newPairing(meetingPoint);
    const { end, seen } = browserEnd(meetingPoint, pairing);
    end.start();
    await until(() => seen.ups === 1, 'the control socket');
    // A handshake failure, not a refused seat: the meeting point let both ends in and TLS refused the key.
    const handshakeFailed = (error: unknown) => error instanceof Error && !(error instanceof MeetingPointError);
    await assert.rejects(
      agentConnection(meetingPoint, pairing.id, pairing.agentSeat, 'link', linkKey(pairing.code, 'other', FOR_MS)),
      handshakeFailed,
      'another name in the link: another key',
    );
    await assert.rejects(
      agentConnection(
        meetingPoint,
        pairing.id,
        pairing.agentSeat,
        'link',
        linkKey(pairing.code, 'my-agent', 2 * FOR_MS),
      ),
      handshakeFailed,
      'another length in the link: another key',
    );
    await until(() => meetingPoint.openSockets(pairing.id) === 1, 'both sockets of the failed connections closing');
    assert.equal(seen.number, undefined);
    const first = await agentConnection(
      meetingPoint,
      pairing.id,
      pairing.agentSeat,
      'link',
      linkKey(pairing.code, 'my-agent', FOR_MS),
    );
    first.destroy();
    await until(() => seen.number !== undefined, 'the first handshake');
    await assert.rejects(
      agentConnection(meetingPoint, pairing.id, pairing.agentSeat, 'link', linkKey(pairing.code, 'my-agent', FOR_MS)),
      handshakeFailed,
      "the link's key works once",
    );
    await until(() => meetingPoint.openSockets(pairing.id) === 1, 'both sockets of that connection closing');
    await assert.rejects(
      agentConnection(meetingPoint, pairing.id, pairing.agentSeat, 'pairing', randomBytes(32)),
      handshakeFailed,
      'a wrong K fails the handshake',
    );
    await until(() => meetingPoint.openSockets(pairing.id) === 1, 'both sockets of that connection closing');
    end.stop();
  });

  it('shows two different numbers when an end sits in the middle', async () => {
    const code = randomSecret();
    const key = linkKey(code, 'my-agent', FOR_MS);
    const [agentSide, middleFromAgent] = streamPair();
    const [middleToRelay, relaySide] = streamPair();
    const [agent, middleServer, middleClient, relay] = await Promise.all([
      tlsClient(agentSide, 'link', key),
      tlsServer(middleFromAgent, () => key).then(({ socket }) => socket),
      tlsClient(middleToRelay, 'link', key),
      tlsServer(relaySide, () => key).then(({ socket }) => socket),
    ]);
    assert.notEqual(checkNumber(agent), checkNumber(relay), 'the person sees another number than the agent posted');
    assert.equal(checkNumber(agent), checkNumber(middleServer));
    for (const socket of [agent, middleServer, middleClient, relay]) socket.destroy();
  });

  it('keeps the pairing when the reply to its re-registration is lost', async () => {
    const meetingPoint = new MemoryMeetingPoint();
    const pairing = await newPairing(meetingPoint);
    // The room takes the relay's new seat, but its answer never arrives.
    const reseat = meetingPoint.reseat.bind(meetingPoint);
    let lost = false;
    meetingPoint.reseat = async (id, secret, next) => {
      const seated = await reseat(id, secret, next);
      if (lost) return seated;
      lost = true;
      throw new MeetingPointError(0, 'the answer was lost');
    };
    const { end, state, seen } = browserEnd(meetingPoint, pairing);
    end.start();
    await until(() => seen.ups === 1, 'the control socket');
    const first = await agentConnection(
      meetingPoint,
      pairing.id,
      pairing.agentSeat,
      'link',
      linkKey(pairing.code, 'my-agent', FOR_MS),
    );
    const key = pairingKey(first);
    first.destroy();
    await until(() => lost, 'the lost answer');
    assert.equal(state.seat, pairing.browserSeat, 'the relay still holds the link seat');
    await reseat(pairing.id, pairing.agentSeat, seatHash(seatSecret(key, 'agent')));
    await until(() => seen.ups === 2, 'the control socket, back with the seat from K');
    assert.equal(state.seat, seatSecret(key, 'browser'));
    assert.equal(seen.gone, '', 'the pairing lives on');
    end.stop();
  });

  it('tells the relay when the room is gone', async () => {
    const meetingPoint = new MemoryMeetingPoint();
    const pairing = await newPairing(meetingPoint);
    const { end, seen } = browserEnd(meetingPoint, pairing);
    end.start();
    await until(() => seen.ups === 1, 'the control socket');
    await meetingPoint.end(pairing.id, pairing.agentSeat);
    await until(() => seen.gone !== '', 'the relay hearing the end');
    end.stop();
  });
});

/** One HTTP request over a tunnelled connection: its status and JSON body. */
function getOver(socket: TLSSocket, path: string): Promise<{ status: number; body: Record<string, unknown> }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest({ path, createConnection: () => socket, headers: { host: 'relay' } }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => chunks.push(chunk));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        resolve({
          status: res.statusCode ?? 0,
          body: text === '' ? {} : (JSON.parse(text) as Record<string, unknown>),
        });
      });
    });
    req.on('error', reject);
    req.end();
  });
}

const INSTALL = 'I'.repeat(22);

describe("the relay's end of a remote pairing", () => {
  /** A relay, its browser, and an agent that made a room and sent the link: up to the number on the page. */
  async function toTheCheck(meetingPoint: MemoryMeetingPoint, relay: Awaited<ReturnType<typeof startRelay>>) {
    writeFileSync(meetingPointPath(relay.config.home), `${meetingPoint.host}\n`); // `tabrika meeting-point`
    const extension = await FakeExtension.connect(
      relay.config.socketPath,
      'Google Chrome',
      VERSION,
      'someone@example.com',
      undefined,
      INSTALL,
    );
    extensions.push(extension);
    const told = await eventually(() => extension.sent('pairings')[0], 'the relay taking the browser');
    assert.equal(told.meetingPoint, meetingPoint.host, 'the browser hears the saved meeting point');
    const id = randomId();
    const code = randomSecret();
    const agentSeat = randomSecret();
    await meetingPoint.create(id, seatHash(agentSeat), seatHash(linkBrowserSeat(code)));
    const prompt = (state: string) =>
      eventually(
        () => extension.sent('pairPrompt').find((request) => request.state === state),
        `the ${state} page`,
        3000,
      );
    extension.send({
      event: 'pairOpened',
      tabId: 7,
      id,
      code,
      remote: { agent: 'my-agent', forMs: FOR_MS, host: meetingPoint.host, sites: EXAMPLE_TEXT },
    });
    const asked = await prompt('ask');
    assert.equal(asked.agent, 'my-agent');
    assert.equal(asked.host, 'meeting.test', 'the page names the meeting point');
    await assert.rejects(
      agentConnection(meetingPoint, id, agentSeat, 'link', linkKey(code, 'my-agent', FOR_MS, EXAMPLE_TEXT)),
      (error: unknown) => error instanceof Error && (error as { status?: number }).status === 503,
      'before Allow the relay is not at the meeting point',
    );
    extension.send({ event: 'pairAnswer', id, code, allow: true, grant: KEPT });
    await prompt('connecting');
    const first = await eventually(
      () =>
        agentConnection(meetingPoint, id, agentSeat, 'link', linkKey(code, 'my-agent', FOR_MS, EXAMPLE_TEXT)).catch(
          () => undefined,
        ),
      'the first handshake',
      3000,
    );
    const number = checkNumber(first);
    const key = pairingKey(first);
    first.destroy();
    assert.equal((await prompt('check')).check, number, 'the page shows the number the agent has');
    const seat = seatSecret(key, 'agent');
    // true when the relay's seat landed first, false when it lands next: either way the room seats.
    await meetingPoint.reseat(id, agentSeat, seatHash(seat));
    const connect = () =>
      eventually(
        () => agentConnection(meetingPoint, id, seat, 'pairing', key).catch(() => undefined),
        'a connection with K',
        3000,
      );
    return { extension, id, code, key, seat, prompt, connect };
  }

  /** What `tabrika meeting-point` does after saving: asks the relay to tell every browser. */
  async function setMeetingPoint(relay: Awaited<ReturnType<typeof startRelay>>) {
    const response = await fetch(`http://127.0.0.1:${relay.config.port}/meeting-point`, {
      method: 'POST',
      headers: AUTH,
    });
    assert.equal(response.status, 200);
    return (await response.json()) as { meetingPoint: string | null };
  }

  it('takes links on the saved meeting point only, and tells each browser when it changes', () =>
    withRelay(async (meetingPoint, relay) => {
      const extension = await FakeExtension.connect(
        relay.config.socketPath,
        'Google Chrome',
        VERSION,
        'someone@example.com',
        undefined,
        INSTALL,
      );
      extensions.push(extension);
      const first = await eventually(() => extension.sent('pairings')[0], 'the relay taking the browser');
      assert.equal(first.meetingPoint, undefined, 'none saved: no remote link is taken');
      const unsaved = await fetch(`http://127.0.0.1:${relay.config.port}/meeting-point`, { method: 'POST' });
      assert.equal(unsaved.status, 404, 'without the relay token the route is not there');
      writeFileSync(meetingPointPath(relay.config.home), `${meetingPoint.host}\n`);
      assert.equal((await setMeetingPoint(relay)).meetingPoint, meetingPoint.host);
      await eventually(() => extension.sent('pairings').at(-1)?.meetingPoint === meetingPoint.host, 'the new address');
      const id = randomId();
      const code = randomSecret();
      extension.send({
        event: 'pairOpened',
        tabId: 8,
        id,
        code,
        remote: { agent: 'my-agent', forMs: FOR_MS, host: 'elsewhere.example.com' },
      });
      await eventually(
        () => extension.sent('pairPrompt').find((request) => request.link === id && request.state === 'unknown'),
        'a link on another meeting point shown as unknown',
        3000,
      );
      rmSync(meetingPointPath(relay.config.home));
      assert.equal((await setMeetingPoint(relay)).meetingPoint, null);
      await eventually(() => extension.sent('pairings').at(-1)?.meetingPoint === undefined, 'no address any more');
    }));

  const extensions: FakeExtension[] = [];
  /** Runs a test with a relay and a meeting point, and stops them whatever happens. */
  async function withRelay(
    test: (meetingPoint: MemoryMeetingPoint, relay: Awaited<ReturnType<typeof startRelay>>) => Promise<void>,
  ): Promise<void> {
    const meetingPoint = new MemoryMeetingPoint();
    const relay = await startRelay({ meetingPoint });
    try {
      await test(meetingPoint, relay);
    } finally {
      for (const extension of extensions.splice(0)) extension.close();
      await relay.stop();
    }
  }

  it('serves nothing until the person confirmed the number, then serves that pairing alone', () =>
    withRelay(async (meetingPoint, relay) => {
      const { extension, id, code, key, seat, prompt, connect } = await toTheCheck(meetingPoint, relay);
      const before = await getOver(await connect(), '/status?agent=my-agent');
      assert.equal(before.status, 403);
      assert.equal(before.body.unconfirmed, true, 'not confirmed: refused');
      extension.send({ event: 'pairConfirm', id, code, same: true });
      await prompt('allowed');
      const after = await getOver(await connect(), '/status?agent=my-agent');
      assert.equal(after.status, 200, 'confirmed: served');
      assert.equal((await getOver(await connect(), '/status?agent=other')).status, 403, 'its own agent only');
      assert.equal((await getOver(await connect(), '/pairings')).status, 403, 'no pairing list through the tunnel');
      assert.equal((await getOver(await connect(), `/pair/${id}/state`)).status, 404, 'no pairing routes');
      assert.equal((await getOver(await connect(), '/meeting-point')).status, 403, 'no setting through the tunnel');
      // the person saves another meeting point: this pairing keeps the one it was made on
      writeFileSync(meetingPointPath(relay.config.home), 'other.example.com\n');
      assert.equal((await setMeetingPoint(relay)).meetingPoint, 'other.example.com');
      assert.equal((await getOver(await connect(), '/status?agent=my-agent')).status, 200, 'still served');
      const kept = JSON.parse(readFileSync(join(relay.config.home, 'pairings.json'), 'utf8')) as {
        pairings: { id: string; remote?: { key?: string; seat: string } }[];
      };
      const remote = kept.pairings.find((pairing) => pairing.id === id)?.remote;
      assert.equal(remote?.key, key.toString('base64url'), 'the relay keeps K');
      assert.equal(remote?.seat, seatSecret(key, 'browser'), 'and its seat re-registered');
      assert.equal(statSync(join(relay.config.home, 'pairings.json')).mode & 0o777, 0o600);
      extension.send({ event: 'pairEnd', id });
      await eventually(
        () =>
          agentConnection(meetingPoint, id, seat, 'pairing', key).then(
            (socket) => {
              socket.destroy();
              return undefined;
            },
            (error: unknown) => ((error as { status?: number }).status === 404 ? true : undefined),
          ),
        'the room ending with the pairing',
        3000,
      );
    }));

  it('meets its agent again after a restart, with no new click', async () => {
    const meetingPoint = new MemoryMeetingPoint();
    const first = await startRelay({ meetingPoint });
    let second: Relay | undefined;
    try {
      const { extension, id, code, prompt, connect } = await toTheCheck(meetingPoint, first);
      extension.send({ event: 'pairConfirm', id, code, same: true });
      await prompt('allowed');
      for (const each of extensions.splice(0)) each.close();
      await first.relay.close();
      // the person saves another meeting point meanwhile: the pairing still meets at the host it was made on
      writeFileSync(meetingPointPath(first.config.home), 'other.example.com\n');
      const asked: string[] = [];
      const at = (host: string) => {
        asked.push(host);
        return meetingPoint;
      };
      second = new Relay(first.config, { quietMs: 0, meetingPoint: at });
      await second.listen();
      const again = await FakeExtension.connect(
        first.config.socketPath,
        'Google Chrome',
        VERSION,
        'someone@example.com',
        undefined,
        INSTALL,
      );
      extensions.push(again);
      await eventually(() => again.sent('pairings')[0]?.list.length === 1, 'its End item again');
      assert.equal(
        (await getOver(await connect(), '/status?agent=my-agent')).status,
        200,
        'served, from K kept on disk',
      );
      assert.deepEqual([...new Set(asked)], [meetingPoint.host], "only at the pairing's own host");
    } finally {
      for (const each of extensions.splice(0)) each.close();
      await second?.close();
      rmSync(first.config.home, { recursive: true, force: true });
    }
  });

  /** The person's browser, on a relay whose meeting point is saved. */
  async function browserFor(meetingPoint: MemoryMeetingPoint, relay: Awaited<ReturnType<typeof startRelay>>) {
    writeFileSync(meetingPointPath(relay.config.home), `${meetingPoint.host}\n`); // `tabrika meeting-point`
    const extension = await FakeExtension.connect(
      relay.config.socketPath,
      'Google Chrome',
      VERSION,
      'someone@example.com',
      undefined,
      INSTALL,
    );
    extensions.push(extension);
    await eventually(() => extension.sent('pairings')[0], 'the relay taking the browser');
    return extension;
  }

  /** `tabrika pair my-agent --remote` against the meeting point in memory: the link it printed, opened in `extension`.
   * Its waits between tries pass through `pace` (10 ms by default). */
  async function agentPairs(
    meetingPoint: MemoryMeetingPoint,
    extension: FakeExtension,
    pace: (ms: number) => Promise<void> = (ms) => new Promise((resolve) => setTimeout(resolve, Math.min(ms, 10))),
  ) {
    const folder = mkdtempSync(join(tmpdir(), 'tabrika-pair-'));
    const tokenFile = join(folder, 'token.json');
    const lines: string[] = [];
    const errors: string[] = [];
    const run = pairRemote(
      { agent: 'my-agent', tokenFile, forMs: FOR_MS, remote: meetingPoint.host, sites: [EXAMPLE] },
      {
        meetingPoint,
        sleep: pace,
        now: Date.now,
        out: (line) => lines.push(line),
        err: (line) => errors.push(line),
        signals: () => () => {},
      },
    );
    const link = new URL(await eventually(() => lines.find((line) => line.startsWith('https://')), 'the link', 3000));
    const id = link.pathname.split('/').at(-1) ?? '';
    const code = remoteFragment(link.hash.slice(1))?.code ?? '';
    const prompt = (state: string) =>
      eventually(
        () => extension.sent('pairPrompt').find((request) => request.link === id && request.state === state),
        `the ${state} page`,
        3000,
      );
    extension.send({
      event: 'pairOpened',
      tabId: 7,
      id,
      code,
      remote: { agent: 'my-agent', forMs: FOR_MS, host: meetingPoint.host, sites: EXAMPLE_TEXT },
    });
    await prompt('ask');
    const cleanUp = () => rmSync(folder, { recursive: true, force: true });
    return { run, lines, errors, id, code, tokenFile, prompt, cleanUp };
  }

  it('never offers a link whose room is gone: the page says expired, nothing waits, and an Allow does nothing', () =>
    withRelay(async (meetingPoint, relay) => {
      const extension = await browserFor(meetingPoint, relay);
      const gone = { id: randomId(), code: randomSecret(), tabId: 7 }; // no room: 404
      const other = { id: randomId(), code: randomSecret(), tabId: 8 }; // a room whose browser seat is another: 403
      await meetingPoint.create(other.id, seatHash(randomSecret()), seatHash(linkBrowserSeat(randomSecret())));
      for (const link of [gone, other]) {
        extension.send({
          event: 'pairOpened',
          tabId: link.tabId,
          id: link.id,
          code: link.code,
          remote: { agent: 'my-agent', forMs: FOR_MS, host: meetingPoint.host, sites: EXAMPLE_TEXT },
        });
        const shown = await eventually(
          () => extension.sent('pairPrompt').find((request) => request.link === link.id),
          'the page',
          3000,
        );
        assert.equal(shown.state, 'expired');
        assert.equal(shown.agent, 'my-agent');
        extension.send({ event: 'pairAnswer', id: link.id, code: link.code, allow: true, grant: KEPT });
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
      const pages = extension.sent('pairPrompt').map(({ state }) => state);
      assert.deepEqual(pages, ['expired', 'expired'], 'never ask, never connecting');
      const listed = (await (
        await fetch(`http://127.0.0.1:${relay.config.port}/pairings`, { headers: AUTH })
      ).json()) as { pairings: unknown[] };
      assert.deepEqual(listed.pairings, [], 'no pairing waits, none was allowed');
    }));

  it('ends an allowed pairing whose agent stopped connecting for 60 s, with its room', async () => {
    let now = Date.now();
    const meetingPoint = new MemoryMeetingPoint();
    const relay = await startRelay({ meetingPoint, clock: () => now });
    try {
      const extension = await browserFor(meetingPoint, relay);
      const id = randomId();
      const code = randomSecret();
      const agentSeat = randomSecret();
      await meetingPoint.create(id, seatHash(agentSeat), seatHash(linkBrowserSeat(code)));
      extension.send({
        event: 'pairOpened',
        tabId: 7,
        id,
        code,
        remote: { agent: 'my-agent', forMs: FOR_MS, host: meetingPoint.host, sites: EXAMPLE_TEXT },
      });
      const page = (state: string) => () =>
        extension.sent('pairPrompt').find((request) => request.link === id && request.state === state);
      await eventually(page('ask'), 'the ask', 3000);
      extension.send({ event: 'pairAnswer', id, code, allow: true, grant: KEPT });
      await eventually(page('connecting'), 'connecting', 3000);
      now += 59_000;
      await new Promise((resolve) => setTimeout(resolve, 1300)); // a sweep of the relay's
      assert.equal(page('stopped')(), undefined, 'at 59 s it still waits');
      now += 1_000;
      await eventually(page('stopped'), 'the stopped page', 3000);
      await eventually(
        () =>
          agentConnection(meetingPoint, id, agentSeat, 'link', linkKey(code, 'my-agent', FOR_MS, EXAMPLE_TEXT)).then(
            (socket) => {
              socket.destroy();
              return undefined;
            },
            (error: unknown) => ((error as { status?: number }).status === 404 ? true : undefined),
          ),
        'the room ending',
        3000,
      );
    } finally {
      for (const extension of extensions.splice(0)) extension.close();
      await relay.stop();
    }
  });

  /** `tabrika pair my-agent --remote --write crm.example.com --read mail.example.com`: the link it printed, opened in
   * `extension` with its sites part as it stands, or as `edited` gives it. */
  async function agentAsksSites(meetingPoint: MemoryMeetingPoint, extension: FakeExtension, edited?: string) {
    const folder = mkdtempSync(join(tmpdir(), 'tabrika-pair-'));
    const tokenFile = join(folder, 'token.json');
    const lines: string[] = [];
    const errors: string[] = [];
    const run = pairRemote(
      { agent: 'my-agent', tokenFile, forMs: HOUR, remote: meetingPoint.host, sites: [CRM, MAIL] },
      {
        meetingPoint,
        sleep: (ms) => new Promise((resolve) => setTimeout(resolve, Math.min(ms, 10))),
        now: Date.now,
        out: (line) => lines.push(line),
        err: (line) => errors.push(line),
        signals: () => () => {},
      },
    );
    const link = new URL(await eventually(() => lines.find((line) => line.startsWith('https://')), 'the link', 3000));
    const id = link.pathname.split('/').at(-1) ?? '';
    // `<code>.<agent>.<seconds>.<sites>`: neither the code, the name nor the seconds hold a dot
    const [code = '', , , ...rest] = link.hash.slice(1).split('.');
    const sites = rest.join('.');
    const prompt = (state: string) =>
      eventually(
        () => extension.sent('pairPrompt').find((request) => request.link === id && request.state === state),
        `the ${state} page`,
        3000,
      );
    extension.send({
      event: 'pairOpened',
      tabId: 7,
      id,
      code,
      remote: { agent: 'my-agent', forMs: HOUR, host: meetingPoint.host, sites: edited ?? sites },
    });
    const asked = await prompt('ask');
    const cleanUp = () => rmSync(folder, { recursive: true, force: true });
    return { run, lines, errors, id, code, sites, asked, tokenFile, prompt, cleanUp };
  }

  it('pairs a link that names its sites, and the agent prints the grant the person kept', () =>
    withRelay(async (meetingPoint, relay) => {
      const extension = await browserFor(meetingPoint, relay);
      const agentEnd = await agentAsksSites(meetingPoint, extension);
      try {
        assert.equal(agentEnd.sites, 'w:crm.example.com,r:mail.example.com', 'sorted by host, each with its access');
        assert.deepEqual(agentEnd.asked.sites, [CRM, MAIL], 'the page shows the sites the link names');
        const kept = [{ host: 'crm.example.com', write: false }, MAIL];
        extension.send({
          event: 'pairAnswer',
          id: agentEnd.id,
          code: agentEnd.code,
          allow: true,
          grant: { sites: kept, forMs: HOUR },
        });
        await agentEnd.prompt('check');
        extension.send({ event: 'pairConfirm', id: agentEnd.id, code: agentEnd.code, same: true });
        assert.equal(await agentEnd.run, 0, agentEnd.errors.join('\n'));
        assert.ok(
          agentEnd.lines.some((line) =>
            /^Allowed until \d{4}-\d{2}-\d{2} \d{2}:\d{2} [+-]\d{2}:\d{2}: crm\.example\.com \(read\), mail\.example\.com \(read\)$/.test(
              line,
            ),
          ),
          agentEnd.lines.join('\n'),
        );
      } finally {
        agentEnd.cleanUp();
      }
    }));

  it('pairs nothing from a link whose sites part was edited, and says it could not be opened as sent', () =>
    withRelay(async (meetingPoint, relay) => {
      const extension = await browserFor(meetingPoint, relay);
      const agentEnd = await agentAsksSites(meetingPoint, extension, 'w:mail.example.com');
      try {
        const mail = { host: 'mail.example.com', write: true };
        assert.deepEqual(agentEnd.asked.sites, [mail], 'the page shows what the edited link names');
        extension.send({
          event: 'pairAnswer',
          id: agentEnd.id,
          code: agentEnd.code,
          allow: true,
          grant: { sites: [mail], forMs: HOUR },
        });
        assert.equal(await agentEnd.run, 3);
        assert.deepEqual(agentEnd.errors, [LINK_CHANGED]);
        assert.match(LINK_CHANGED, /^tabrika: the browser could not open this link as sent/);
        assert.equal(existsSync(agentEnd.tokenFile), false, 'no token file');
        assert.equal(
          extension.sent('pairPrompt').some((request) => request.link === agentEnd.id && request.state === 'check'),
          false,
          'no number to compare: the first handshake never completed',
        );
      } finally {
        agentEnd.cleanUp();
      }
    }));

  it("ends the pairing and its room on Cancel while it waits for the agent, and the agent's tabrika pair exits 3", () =>
    withRelay(async (meetingPoint, relay) => {
      const extension = await browserFor(meetingPoint, relay);
      // The agent's tries wait until the test lets them go: the page stays at connecting.
      let letGo: () => void = () => {};
      const held = new Promise<void>((resolve) => {
        letGo = resolve;
      });
      const agentEnd = await agentPairs(meetingPoint, extension, async (ms) => {
        await held;
        await new Promise((resolve) => setTimeout(resolve, Math.min(ms, 10)));
      });
      try {
        extension.send({ event: 'pairAnswer', id: agentEnd.id, code: agentEnd.code, allow: true, grant: KEPT });
        await agentEnd.prompt('connecting');
        extension.send({ event: 'pairAnswer', id: agentEnd.id, code: agentEnd.code, allow: false }); // Cancel
        await agentEnd.prompt('refused');
        letGo();
        assert.equal(await agentEnd.run, 3);
        assert.ok(agentEnd.errors.some((line) => line.startsWith('tabrika: the person refused')));
        assert.equal(existsSync(agentEnd.tokenFile), false);
        assert.equal(existsSync(checkFileOf(agentEnd.tokenFile)), false);
        const listed = (await (
          await fetch(`http://127.0.0.1:${relay.config.port}/pairings`, { headers: AUTH })
        ).json()) as { pairings: unknown[] };
        assert.deepEqual(listed.pairings, [], 'the pairing ended');
      } finally {
        letGo();
        agentEnd.cleanUp();
      }
    }));

  it("tells the agent's tabrika pair at once when the person refuses a remote link, and ends its room", () =>
    withRelay(async (meetingPoint, relay) => {
      const extension = await browserFor(meetingPoint, relay);
      const agentEnd = await agentPairs(meetingPoint, extension);
      try {
        const started = Date.now();
        extension.send({ event: 'pairAnswer', id: agentEnd.id, code: agentEnd.code, allow: false });
        await agentEnd.prompt('refused');
        assert.equal(await agentEnd.run, 3);
        assert.ok(Date.now() - started < 5000, 'within 5 s, not after 10 minutes');
        assert.ok(agentEnd.errors.some((line) => line.startsWith('tabrika: the person refused')));
        await assert.rejects(
          meetingPoint.end(agentEnd.id, linkBrowserSeat(agentEnd.code)),
          (error: unknown) => (error as { status?: number }).status === 404,
          'the room is gone',
        );
      } finally {
        agentEnd.cleanUp();
      }
    }));

  it('ends the pairing when the person says the numbers differ', () =>
    withRelay(async (meetingPoint, relay) => {
      const { extension, id, code, key, seat, prompt } = await toTheCheck(meetingPoint, relay);
      extension.send({ event: 'pairConfirm', id, code, same: false });
      await prompt('mismatch');
      await assert.rejects(
        agentConnection(meetingPoint, id, seat, 'pairing', key),
        (error: unknown) => (error as { status?: number }).status === 404,
        'the room is gone',
      );
      const kept = JSON.parse(readFileSync(join(relay.config.home, 'pairings.json'), 'utf8')) as {
        pairings: { id: string; remote?: { key?: string; seat: string } }[];
      };
      const remote = kept.pairings.find((pairing) => pairing.id === id)?.remote;
      assert.ok(
        remote !== undefined && remote.key === undefined && remote.seat === '',
        'an ended pairing keeps no key',
      );
    }));
});

describe('remote links', () => {
  it('carry the sites sorted by host, whatever order the agent named them in', () => {
    const fragment = (...args: string[]) => {
      const asked = parsePairArgs(
        ['my-agent', '--remote', 'tabrika.example.com', ...args, '--token-file', '/tmp/x.json'],
        {},
      );
      assert.ok(typeof asked !== 'string' && asked.sites !== undefined, String(asked));
      return sitesText(asked.sites);
    };
    const linkSites = 'w:crm.example.com,r:mail.example.com';
    assert.equal(fragment('--write', 'crm.example.com', '--read', 'mail.example.com'), linkSites);
    assert.equal(fragment('--read', 'mail.example.com', '--write', 'crm.example.com'), linkSites);
    assert.equal(
      fragment('--write', 'mail.example.com', '--read', 'crm.example.com'),
      'r:crm.example.com,w:mail.example.com',
    );
  });

  it("carry the agent and the length in the fragment, and are taken on the person's own meeting point only", () => {
    const host = 'tabrika.example.com';
    const link = { id: randomId(), code: randomSecret(), agent: 'my-agent', forMs: FOR_MS };
    const url = remoteLinkText(link, host);
    assert.ok(url.startsWith(`https://${host}/pair/${link.id}#`));
    const check = { url, port: 9340, agentTab: false, attached: false, meetingPoint: host };
    assert.deepEqual(pairingLinkIn(check), {
      id: link.id,
      code: link.code,
      remote: { agent: 'my-agent', forMs: FOR_MS, host },
    });
    assert.deepEqual(pairingLinkIn({ ...check, url: url.replace(host, 'Tabrika.Example.com') })?.remote?.host, host);
    assert.equal(pairingLinkIn({ ...check, agentTab: true }), undefined, "never in an agent's tab");
    assert.equal(pairingLinkIn({ ...check, attached: true }), undefined, 'never in a debugged tab');
    assert.equal(pairingLinkIn({ ...check, url: url.replace(host, 'pair.example.com') }), undefined, 'another host');
    assert.equal(pairingLinkIn({ ...check, meetingPoint: undefined }), undefined, 'no meeting point saved');
    assert.equal(
      pairingLinkIn({ ...check, url: url.replace(host, `${host}.evil.example`) }),
      undefined,
      'a host that only starts with it',
    );
    assert.equal(remoteFragment(`${link.code}.my-agent.30`), undefined, 'shorter than a minute');
    assert.equal(remoteFragment(`${link.code}.my-agent.${8 * 86_400}`), undefined, 'longer than 7 days');
    assert.equal(remoteFragment(`${link.code}.ma lo.3600`), undefined, 'not an agent name');
  });
});

describe("a tunnel's proof", () => {
  it('is the HMAC of the labelled nonce: a tunnel that signs the bare nonce is not taken', async () => {
    const folder = mkdtempSync(join(tmpdir(), 'tabrika-proof-'));
    const tokenFile = join(folder, 'token.json');
    const token = randomSecret();
    let labelled = true;
    const server = createHttpServer((req, res) => {
      const nonce = /^\/proof\/([0-9a-f]+)/.exec(req.url ?? '')?.[1] ?? '';
      const key = createHash('sha256').update(token).digest('base64url');
      const signed = createHmac('sha256', key).update(labelled ? `tabrika proof: ${nonce}` : nonce);
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ proof: signed.digest('hex') }));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const { port } = server.address() as AddressInfo;
      writeFileSync(tunnelInfoPath(tokenFile), JSON.stringify({ v: 1, port, token, pid: process.pid }), {
        mode: 0o600,
      });
      const live = await liveTunnel(tokenFile, randomId());
      assert.equal(typeof live === 'object' ? live.port : live, port, 'the labelled proof is taken');
      labelled = false;
      assert.equal(await liveTunnel(tokenFile, randomId()), undefined, 'the bare one is not');
    } finally {
      await new Promise((resolve) => server.close(resolve));
      rmSync(folder, { recursive: true, force: true });
    }
  });
});
