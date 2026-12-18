import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { join } from 'node:path';
import { Duplex } from 'node:stream';
import { describe, it } from 'node:test';
import type { TLSSocket } from 'node:tls';
import { pairingLinkIn, remoteFragment, remoteLinkText } from '../extension/src/pairing.ts';
import { meetingPointPath } from '../src/relay/config.ts';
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
      remote: { agent: 'my-agent', forMs: FOR_MS, host: meetingPoint.host },
    });
    const asked = await prompt('ask');
    assert.equal(asked.agent, 'my-agent');
    assert.equal(asked.host, 'meeting.test', 'the page names the meeting point');
    await assert.rejects(
      agentConnection(meetingPoint, id, agentSeat, 'link', linkKey(code, 'my-agent', FOR_MS)),
      (error: unknown) => error instanceof Error && (error as { status?: number }).status === 503,
      'before Allow the relay is not at the meeting point',
    );
    extension.send({ event: 'pairAnswer', id, code, allow: true });
    await prompt('connecting');
    const first = await eventually(
      () =>
        agentConnection(meetingPoint, id, agentSeat, 'link', linkKey(code, 'my-agent', FOR_MS)).catch(() => undefined),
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
        () => extension.sent('pairPrompt').find((request) => request.id === id && request.state === 'unknown'),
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
