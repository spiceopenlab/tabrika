import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash, createHmac, createPublicKey, generateKeyPairSync, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer as createHttpServer, request as httpRequest } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Duplex } from 'node:stream';
import { after, describe, it } from 'node:test';
import { TLSSocket, type TLSSocketOptions, type TlsOptions } from 'node:tls';
import { pairingLinkIn, remoteFragment, remoteLinkText } from '../extension/src/pairing.ts';
import type { Site } from '../extension/src/protocol.ts';
import {
  AGENT_KEY,
  keyFingerprint,
  keysCommand,
  knownBrowsers,
  loadKey,
  rememberBrowser,
  trust,
} from '../src/cli/keys.ts';
import { parsePairArgs, runWith } from '../src/cli/pair.ts';
import { checkFileOf, pairStepCommand, readSteps, stepsFileOf, typedLine } from '../src/cli/pair-steps.ts';
import {
  LINK_CHANGED,
  liveTunnel,
  pairRemote,
  readTunnelInfo,
  startTunnel,
  type Tunnel,
  tunnelInfoPath,
} from '../src/cli/tunnel.ts';
import { meetingPointPath } from '../src/relay/config.ts';
import { sitesText } from '../src/relay/grant.ts';
import { addHub, loadHubs, removeHub } from '../src/relay/hubs.ts';
import {
  AGENT_ALPN,
  agentProof,
  BrowserProofError,
  checkLaterProof,
  codeFrom,
  exportedValue,
  fingerprintOf,
  HTTP_ALPN,
  KEYS_ALPN,
  readFrame,
  relayProof,
  sendLaterProof,
  spacedCode,
  verifyProof,
  writeFrame,
} from '../src/relay/key-proof.ts';
import { keyRefusedText, OLDER_EXTENSION, Relay, type RelayOptions, TOO_MANY_WHY } from '../src/relay/relay.ts';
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
import {
  AUTH,
  agentHome,
  until as eventually,
  FakeExtension,
  NO_OS_CHECK,
  openLink,
  removeAgentHomes,
  signAs,
  startRelay,
  testKey,
  testSigner,
  tlsPair,
} from './helpers.ts';
import { MemoryMeetingPoint, tlsRecordsOnly } from './meeting-point.ts';

const HOUR = 3_600_000;
const FOR_MS = 8 * HOUR;
const CRM: Site = { host: 'crm.example.com', write: true };
const MAIL: Site = { host: 'mail.example.com', write: false };
/** The one site the tests of a remote pairing in general name, as a pairing must since 0.11.0, and what the person keeps. */
const EXAMPLE: Site = { host: 'example.com', write: false };
const EXAMPLE_TEXT = sitesText([EXAMPLE]);
const KEPT = { sites: [EXAMPLE], forMs: FOR_MS };
/** An extension older than 0.12.0, which has no card; and one that runs the key proof's card. */
const OLD = '0.11.0';
const KEYED = '0.12.0';

after(removeAgentHomes);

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

describe("the key proof's connection", () => {
  it('negotiates tabrika-keys/1 on TLS 1.2 with a PSK, and both ends export the same value (A9)', async () => {
    const keyed = await tlsPair(true);
    assert.equal(keyed.agent.getProtocol(), 'TLSv1.2');
    assert.equal(keyed.agent.alpnProtocol, KEYS_ALPN);
    assert.equal(keyed.relay.alpnProtocol, KEYS_ALPN);
    assert.ok(exportedValue(keyed.agent).equals(exportedValue(keyed.relay)), 'one value at both ends');
    assert.equal(exportedValue(keyed.agent).length, 32);
    const plain = await tlsPair(false);
    assert.equal(plain.agent.alpnProtocol, HTTP_ALPN, 'a connection the relay asks no proof of');
    const older = await tlsPair(true, null);
    assert.equal(older.relay.alpnProtocol, false, 'an agent older than 0.12.0 offers nothing');
    // a relay older than 0.12.0 knows no ALPN: the agent sees none, and sends no proof
    const psk = Buffer.alloc(32, 7);
    const [agentSide, relaySide] = streamPair();
    const options: TLSSocketOptions & Pick<TlsOptions, 'pskCallback'> = {
      isServer: true,
      ciphers: 'ECDHE-PSK-CHACHA20-POLY1305',
      minVersion: 'TLSv1.2',
      maxVersion: 'TLSv1.2',
      pskCallback: () => psk,
    };
    const oldRelay = new TLSSocket(relaySide, options);
    const agent = await tlsClient(agentSide, 'link', psk, AGENT_ALPN);
    assert.equal(agent.alpnProtocol, false);
    for (const socket of [
      keyed.agent,
      keyed.relay,
      plain.agent,
      plain.relay,
      older.agent,
      older.relay,
      agent,
      oldRelay,
    ])
      socket.destroy();
  });

  it('reads a frame before HTTP on the same connection, even when the request comes in the same chunk (A11)', async () => {
    const { agent, relay } = await tlsPair(true);
    const signer = testSigner();
    const server = createHttpServer((req, res) => res.end(JSON.stringify({ path: req.url })));
    const checked = checkLaterProof(relay, signer.fingerprint).then((refused) => {
      if (refused === undefined) {
        server.emit('connection', relay);
        relay.resume(); // as the relay does: the frame left it paused
      }
      return refused;
    });
    const signed = await signer.sign(exportedValue(agent));
    agent.write(
      `${JSON.stringify({ frame: 'keyProof', ...signed })}\nGET /x HTTP/1.1\r\nhost: relay\r\nconnection: close\r\n\r\n`,
    );
    const chunks: Buffer[] = [];
    agent.on('data', (chunk: Buffer) => chunks.push(chunk));
    await new Promise((resolve) => agent.once('end', resolve));
    assert.equal(await checked, undefined, 'the proof checked');
    const answer = Buffer.concat(chunks).toString('utf8');
    assert.match(answer, /^HTTP\/1\.1 200/);
    assert.ok(answer.endsWith('{"path":"/x"}'), answer);
    agent.destroy();
    relay.destroy();
  });

  it('runs keyProof1, keyProof2 and keyProof3: both signatures verify and both ends derive one code (AT3)', async () => {
    const { agent, relay } = await tlsPair();
    const signer = testSigner();
    const browser = testKey();
    const asked: { agent: { key: string; sig: string }; value: string }[] = [];
    const [agentEnd, relayEnd] = await Promise.all([
      agentProof(agent, signer, () => false),
      relayProof(relay, async (signed, value) => {
        asked.push({ agent: signed, value });
        return {
          ...signAs(browser.privateKey, browser.key, 'browser', Buffer.from(value, 'base64url')),
          verdict: { kind: 'unsaved' },
        };
      }),
    ]);
    assert.ok(relayEnd.kind === 'proved', relayEnd.kind);
    assert.equal(relayEnd.code, agentEnd.code, 'one code');
    assert.match(agentEnd.code, /^\d{6}$/);
    assert.equal(relayEnd.agentFingerprint, signer.fingerprint);
    assert.equal(agentEnd.browserFingerprint, browser.fingerprint);
    assert.equal(agentEnd.browserKnows, false);
    // each key travels as SPKI DER, base64url; each signature covers its role and this connection's value
    const spki = createPublicKey({ key: Buffer.from(signer.key, 'base64url'), format: 'der', type: 'spki' });
    assert.equal(spki.asymmetricKeyDetails?.namedCurve, 'prime256v1');
    const value = exportedValue(agent);
    assert.equal(asked[0]?.value, value.toString('base64url'));
    assert.ok(verifyProof(asked[0]?.agent, 'agent', value));
    assert.equal(verifyProof(asked[0]?.agent, 'browser', value), false, 'the role is signed');
    // the code: SHA-256 of tabrika-code/1, the value, Na and Nb, its first 4 bytes mod 10^6
    const na = Buffer.alloc(32, 1);
    const nb = Buffer.alloc(32, 2);
    const digest = createHash('sha256').update('tabrika-code/1').update(value).update(na).update(nb).digest();
    assert.equal(codeFrom(value, na, nb), String(digest.readUInt32BE(0) % 1_000_000).padStart(6, '0'));
    agent.destroy();
    relay.destroy();
  });

  it("refuses the agent's own signature sent back as the browser's, and a browser that signs as the agent", async () => {
    // a relay that reflects the agent's signature in keyProof2: the role differs, the agent pairs nothing
    const reflected = await tlsPair();
    const signer = testSigner();
    const reflecting = (async () => {
      const first = await readFrame(reflected.relay);
      writeFrame(reflected.relay, {
        frame: 'keyProof2',
        key: first.key,
        sig: first.sig,
        nonce: randomBytes(32).toString('base64url'),
        knows: true,
      });
    })();
    await assert.rejects(
      agentProof(reflected.agent, signer, () => true),
      (error: unknown) => error instanceof BrowserProofError && /signature does not verify/.test(error.message),
    );
    await reflecting;
    // a browser profile whose signature is over the agent's role: the relay sends no keyProof2
    const { agent, relay } = await tlsPair();
    const browser = testKey();
    const [relayEnd] = await Promise.all([
      relayProof(relay, async (_signed, value) => ({
        ...signAs(browser.privateKey, browser.key, 'agent', Buffer.from(value, 'base64url')),
        verdict: { kind: 'unsaved' },
      })),
      agentProof(agent, signer, () => false, 200).catch(() => undefined),
    ]);
    assert.equal(relayEnd.kind, 'unanswered');
    for (const socket of [reflected.agent, reflected.relay, agent, relay]) socket.destroy();
  });
});

describe("the relay's end of a remote pairing", () => {
  /** A relay, its browser (0.12.0), and an agent that made a room, sent the link and proved its key: up to the `new`
   * card, with the code the person types, and the agent's later connections, each proving the key. */
  async function toTheCard(meetingPoint: MemoryMeetingPoint, relay: Awaited<ReturnType<typeof startRelay>>) {
    writeFileSync(meetingPointPath(relay.config.home), `${meetingPoint.host}\n`); // `tabrika meeting-point`
    const extension = await FakeExtension.connect(
      relay.config.socketPath,
      'Google Chrome',
      KEYED,
      'someone@example.com',
      undefined,
      INSTALL,
    );
    extensions.push(extension);
    const told = await eventually(() => extension.sent('pairings')[0], 'the relay taking the browser');
    assert.equal(told.meetingPoint, meetingPoint.host, 'the browser hears the saved meeting point');
    const link = await openLink(meetingPoint, extension);
    const waiting = await link.page('waiting-agent');
    assert.equal(waiting.agent, 'my-agent');
    assert.equal(waiting.host, 'meeting.test', 'the page names the meeting point');
    const signer = testSigner();
    const first = await link.connect(AGENT_ALPN);
    const proof = await agentProof(first, signer, () => false);
    const key = pairingKey(first);
    first.end();
    await link.page('new');
    const seat = seatSecret(key, 'agent');
    // true when the relay's seat landed first, false when it lands next: either way the room seats.
    await meetingPoint.reseat(link.id, link.agentSeat, seatHash(seat));
    const connect = async () => {
      const socket = await eventually(
        () => agentConnection(meetingPoint, link.id, seat, 'pairing', key, AGENT_ALPN).catch(() => undefined),
        'a connection with K',
        3000,
      );
      await sendLaterProof(socket, signer);
      return socket;
    };
    const typed = spacedCode(proof.code);
    const { id, code } = link;
    const allow = () => extension.send({ event: 'pairAnswer', id, code, allow: true, grant: KEPT, typed });
    return { extension, id, code, key, seat, signer, typed, prompt: link.page, pages: link.pages, connect, allow };
  }

  /** What `tabrika meeting-point` does after saving: asks the relay to tell every browser. */
  async function setMeetingPoint(relay: Awaited<ReturnType<typeof startRelay>>) {
    const response = await fetch(`http://127.0.0.1:${relay.config.port}/meeting-point`, {
      method: 'POST',
      headers: AUTH,
    });
    assert.equal(response.status, 200);
    return (await response.json()) as { meetingPoint: string | null; hubs: string[] };
  }

  it('takes links on the saved meeting point only, and tells each browser when it changes', () =>
    withRelay(async (meetingPoint, relay) => {
      const extension = await FakeExtension.connect(
        relay.config.socketPath,
        'Google Chrome',
        KEYED,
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
      const [saved] = loadHubs(relay.config.home, assert.fail) ?? [];
      removeHub(relay.config.home, saved?.id ?? '', assert.fail); // `tabrika meeting-point --off`
      assert.equal((await setMeetingPoint(relay)).meetingPoint, null);
      await eventually(() => extension.sent('pairings').at(-1)?.meetingPoint === undefined, 'no address any more');
    }));

  const extensions: FakeExtension[] = [];
  /** Runs a test with a relay and a meeting point, and stops them whatever happens. */
  async function withRelay(
    test: (meetingPoint: MemoryMeetingPoint, relay: Awaited<ReturnType<typeof startRelay>>) => Promise<void>,
    options: RelayOptions = {},
  ): Promise<void> {
    const meetingPoint = new MemoryMeetingPoint();
    const relay = await startRelay({ meetingPoint, ...options });
    try {
      await test(meetingPoint, relay);
    } finally {
      for (const extension of extensions.splice(0)) extension.close();
      await relay.stop();
    }
  }

  it('serves nothing until the person allowed the card, then serves that pairing alone', () =>
    withRelay(async (meetingPoint, relay) => {
      const { id, key, seat, prompt, connect, allow } = await toTheCard(meetingPoint, relay);
      const before = await getOver(await connect(), '/status?agent=my-agent');
      assert.equal(before.status, 403);
      assert.equal(before.body.unconfirmed, true, 'not allowed yet: refused, with the 0.11.0 body');
      allow();
      await prompt('allowed');
      const after = await getOver(await connect(), '/status?agent=my-agent');
      assert.equal(after.status, 200, 'allowed: served');
      assert.equal((await getOver(await connect(), '/status?agent=other')).status, 403, 'its own agent only');
      assert.equal((await getOver(await connect(), '/pairings')).status, 403, 'no pairing list through the tunnel');
      assert.equal((await getOver(await connect(), `/pair/${id}/state`)).status, 404, 'no pairing routes');
      assert.equal((await getOver(await connect(), '/meeting-point')).status, 403, 'no setting through the tunnel');
      // the person saves another meeting point beside it: this pairing keeps the one it was made on
      addHub(relay.config.home, 'other.example.com', 'Other', assert.fail);
      assert.deepEqual((await setMeetingPoint(relay)).hubs, [meetingPoint.host, 'other.example.com']);
      assert.equal((await getOver(await connect(), '/status?agent=my-agent')).status, 200, 'still served');
      const kept = JSON.parse(readFileSync(join(relay.config.home, 'pairings.json'), 'utf8')) as {
        pairings: { id: string; remote?: { key?: string; seat: string } }[];
      };
      const remote = kept.pairings.find((pairing) => pairing.id === id)?.remote;
      assert.equal(remote?.key, key.toString('base64url'), 'the relay keeps K');
      assert.equal(remote?.seat, seatSecret(key, 'browser'), 'and its seat re-registered');
      assert.equal(statSync(join(relay.config.home, 'pairings.json')).mode & 0o777, 0o600);
      const extension = extensions[0];
      extension?.send({ event: 'pairEnd', id });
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
      const { prompt, connect, allow } = await toTheCard(meetingPoint, first);
      allow();
      await prompt('allowed');
      for (const each of extensions.splice(0)) each.close();
      await first.relay.close();
      // the person saves another meeting point meanwhile: the pairing still meets at the host it was made on
      addHub(first.config.home, 'other.example.com', 'Other', assert.fail);
      const asked: string[] = [];
      const at = (host: string) => {
        asked.push(host);
        return meetingPoint;
      };
      second = new Relay(first.config, { quietMs: 0, meetingPoint: at, osCheck: NO_OS_CHECK });
      await second.listen();
      const again = await FakeExtension.connect(
        first.config.socketPath,
        'Google Chrome',
        KEYED,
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

  /** The person's browser, on a relay whose meeting point is saved: an extension of 0.12.0 by default. */
  async function browserFor(
    meetingPoint: MemoryMeetingPoint,
    relay: Awaited<ReturnType<typeof startRelay>>,
    version = KEYED,
  ) {
    writeFileSync(meetingPointPath(relay.config.home), `${meetingPoint.host}\n`); // `tabrika meeting-point`
    const extension = await FakeExtension.connect(
      relay.config.socketPath,
      'Google Chrome',
      version,
      'someone@example.com',
      undefined,
      INSTALL,
    );
    extensions.push(extension);
    await eventually(() => extension.sent('pairings')[0], 'the relay taking the browser');
    return extension;
  }

  it('shows a remote link opened in an extension older than 0.12.0 as unknown: no card, no key proof asked', () =>
    withRelay(async (meetingPoint, relay) => {
      const extension = await browserFor(meetingPoint, relay, OLD);
      const link = await openLink(meetingPoint, extension);
      const shown = await link.page('unknown');
      assert.equal(shown.why, OLDER_EXTENSION);
      extension.send({ event: 'pairAnswer', id: link.id, code: link.code, allow: true, grant: KEPT });
      await new Promise((resolve) => setTimeout(resolve, 100));
      assert.deepEqual(extension.sent('signExporter'), []);
      assert.deepEqual(await allowedIds(relay), [], 'nothing is paired');
    }));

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
      assert.deepEqual(pages, ['expired', 'expired'], 'never a card');
      assert.deepEqual(await allowedIds(relay), [], 'no pairing waits, none was allowed');
    }));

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
        home: agentHome(),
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
    const asked = await prompt('waiting-agent');
    const typed = () => lines.find((line) => line.startsWith('The code is '))?.slice('The code is '.length, -1);
    const cleanUp = () => rmSync(folder, { recursive: true, force: true });
    return { run, lines, errors, id, code, sites, asked, tokenFile, prompt, typed, cleanUp };
  }

  it('pairs a link that names its sites, and the agent prints the grant the person kept', () =>
    withRelay(async (meetingPoint, relay) => {
      const extension = await browserFor(meetingPoint, relay);
      const agentEnd = await agentAsksSites(meetingPoint, extension);
      try {
        assert.equal(agentEnd.sites, 'w:crm.example.com,r:mail.example.com', 'sorted by host, each with its access');
        assert.deepEqual(agentEnd.asked.sites, [CRM, MAIL], 'the page shows the sites the link names');
        await agentEnd.prompt('new');
        const typed = await eventually(agentEnd.typed, 'the code', 3000);
        const kept = [{ host: 'crm.example.com', write: false }, MAIL];
        extension.send({
          event: 'pairAnswer',
          id: agentEnd.id,
          code: agentEnd.code,
          allow: true,
          grant: { sites: kept, forMs: HOUR },
          typed,
        });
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
        assert.equal(await agentEnd.run, 3);
        assert.deepEqual(agentEnd.errors, [LINK_CHANGED]);
        assert.match(LINK_CHANGED, /^tabrika: the browser could not open this link as sent/);
        assert.equal(existsSync(agentEnd.tokenFile), false, 'no token file');
        extension.send({
          event: 'pairAnswer',
          id: agentEnd.id,
          code: agentEnd.code,
          allow: true,
          grant: { sites: [mail], forMs: HOUR },
        });
        await new Promise((resolve) => setTimeout(resolve, 100));
        assert.deepEqual(extension.sent('signExporter'), [], 'no key proof: the first handshake never completed');
        assert.deepEqual(await allowedIds(relay), []);
      } finally {
        agentEnd.cleanUp();
      }
    }));

  it("ends the link and its room on Refuse while the card waits for the agent, and the agent's tabrika pair exits 3", () =>
    withRelay(async (meetingPoint, relay) => {
      const extension = await browserFor(meetingPoint, relay);
      // The agent's tries wait until the test lets them go: the card waits for its agent.
      let letGo: () => void = () => {};
      const held = new Promise<void>((resolve) => {
        letGo = resolve;
      });
      const agentEnd = await keyedPairs(meetingPoint, extension, {
        pace: async (ms) => {
          await held;
          await new Promise((resolve) => setTimeout(resolve, Math.min(ms, 10)));
        },
      });
      try {
        await agentEnd.prompt('waiting-agent');
        extension.send({ event: 'pairAnswer', id: agentEnd.id, code: agentEnd.code, allow: false });
        await agentEnd.prompt('refused');
        letGo();
        assert.equal(await agentEnd.run, 3);
        assert.ok(
          agentEnd.errors.some((line) => line.startsWith('tabrika: the person refused')),
          agentEnd.errors.join('\n'),
        );
        assert.equal(existsSync(agentEnd.tokenFile), false);
        assert.equal(existsSync(checkFileOf(agentEnd.tokenFile)), false);
        assert.deepEqual(await allowedIds(relay), [], 'the link ended');
      } finally {
        letGo();
        agentEnd.cleanUp();
      }
    }));

  it("tells the agent's tabrika pair at once when the person refuses its card, and ends its room", () =>
    withRelay(async (meetingPoint, relay) => {
      const extension = await browserFor(meetingPoint, relay);
      const agentEnd = await keyedPairs(meetingPoint, extension);
      try {
        await agentEnd.prompt('new');
        const started = Date.now();
        extension.send({ event: 'pairAnswer', id: agentEnd.id, code: agentEnd.code, allow: false });
        await agentEnd.prompt('refused');
        assert.equal(await agentEnd.run, 3);
        assert.ok(Date.now() - started < 5000, 'within 5 s, not after 10 minutes');
        assert.ok(
          agentEnd.errors.some((line) => line.startsWith('tabrika: the person refused')),
          agentEnd.errors.join('\n'),
        );
        await assert.rejects(
          meetingPoint.end(agentEnd.id, linkBrowserSeat(agentEnd.code)),
          (error: unknown) => (error as { status?: number }).status === 404,
          'the room is gone',
        );
      } finally {
        agentEnd.cleanUp();
      }
    }));

  it('ends the link after three wrong codes, with its room, and keeps no key', () =>
    withRelay(async (meetingPoint, relay) => {
      const { extension, id, code, key, seat, typed, prompt, pages, allow } = await toTheCard(meetingPoint, relay);
      const wrong = typed === '000 000' ? '000 001' : '000 000';
      extension.send({ event: 'pairCode', id, code, typed: wrong });
      const once = await prompt('code-wrong');
      assert.equal(once.card?.triesLeft, 2);
      extension.send({ event: 'pairCode', id, code, typed: wrong });
      await eventually(
        () => pages().find((page) => page.state === 'code-wrong' && page.card?.triesLeft === 1),
        'one try left',
        3000,
      );
      extension.send({ event: 'pairCode', id, code, typed: wrong });
      await prompt('code-locked');
      allow();
      await assert.rejects(
        agentConnection(meetingPoint, id, seat, 'pairing', key),
        (error: unknown) => (error as { status?: number }).status === 404,
        'the room is gone',
      );
      const kept = JSON.parse(readFileSync(join(relay.config.home, 'pairings.json'), 'utf8')) as {
        pairings: { id: string; remote?: { key?: string; seat: string } }[];
      };
      const remote = kept.pairings.find((pairing) => pairing.id === id)?.remote;
      assert.ok(remote !== undefined && remote.key === undefined && remote.seat === '', 'an ended link keeps no key');
      assert.deepEqual(await allowedIds(relay), []);
    }));

  // ---------------------------------------------------------------------------------------------------------------------
  // The key proof's card (0.12.0)

  /** `tabrika pair my-agent --remote` with the agent's own folder (`home`), against a browser of 0.12.0: the link it
   * printed, opened in `extension`, and the code it printed, once it did. */
  async function keyedPairs(
    meetingPoint: MemoryMeetingPoint,
    extension: FakeExtension,
    options: {
      home?: string;
      skipKnownCode?: boolean;
      requireKeys?: boolean;
      pace?: (ms: number) => Promise<void>;
      agent?: string;
    } = {},
  ) {
    const home = options.home ?? agentHome();
    const agent = options.agent ?? 'my-agent';
    const folder = mkdtempSync(join(tmpdir(), 'tabrika-pair-'));
    const tokenFile = join(folder, 'token.json');
    const lines: string[] = [];
    const errors: string[] = [];
    let stop: (signal: NodeJS.Signals) => void = () => {};
    const run = pairRemote(
      {
        agent,
        tokenFile,
        forMs: FOR_MS,
        remote: meetingPoint.host,
        sites: [EXAMPLE],
        ...(options.skipKnownCode === true ? { skipKnownCode: true } : {}),
        ...(options.requireKeys === true ? { requireKeys: true } : {}),
      },
      {
        meetingPoint,
        home,
        sleep: options.pace ?? ((ms) => new Promise((resolve) => setTimeout(resolve, Math.min(ms, 10)))),
        now: Date.now,
        out: (line) => lines.push(line),
        err: (line) => errors.push(line),
        signals: (handler) => {
          stop = handler;
          return () => {};
        },
      },
    );
    const link = new URL(await eventually(() => lines.find((line) => line.startsWith('https://')), 'the link', 3000));
    const id = link.pathname.split('/').at(-1) ?? '';
    const code = remoteFragment(link.hash.slice(1))?.code ?? '';
    const pages = () => extension.sent('pairPrompt').filter((request) => request.link === id);
    const prompt = (state: string, ms = 3000) =>
      eventually(() => pages().find((request) => request.state === state), `the ${state} page`, ms);
    extension.send({
      event: 'pairOpened',
      tabId: 7,
      id,
      code,
      remote: { agent, forMs: FOR_MS, host: meetingPoint.host, sites: EXAMPLE_TEXT },
    });
    /** The code the agent printed (`123 456`), once it did. */
    const typed = () => lines.find((line) => line.startsWith('The code is '))?.slice('The code is '.length, -1);
    const cleanUp = () => rmSync(folder, { recursive: true, force: true });
    return {
      run,
      lines,
      errors,
      id,
      code,
      home,
      tokenFile,
      pages,
      prompt,
      typed,
      stop: () => stop('SIGTERM'),
      cleanUp,
    };
  }

  /** `tabrika pair next` or `tabrika pair typed` beside a pairing's own run, `now` by its clock: its status, what it
   * said, and the error if any. */
  async function stepOf(
    { tokenFile, home }: { tokenFile: string; home: string },
    command: 'next' | 'typed',
    more: string[] = [],
    now: () => number = Date.now,
  ) {
    const out: string[] = [];
    const err: string[] = [];
    const status = await pairStepCommand([command, '--token-file', tokenFile, ...more], {
      home,
      now,
      sleep: (ms) => new Promise((resolve) => setTimeout(resolve, Math.min(ms, 10))),
      out: (line) => out.push(line),
      err: (line) => err.push(line),
    });
    return { status, out: out.join('\n'), err: err.join('\n') };
  }

  it('says each step of a pairing as it comes, and trusts its browser on the word alone (AT5, AT6, AT10)', () =>
    withRelay(async (meetingPoint, relay) => {
      const extension = await browserFor(meetingPoint, relay, KEYED);
      let letGo: () => void = () => {};
      const held = new Promise<void>((resolve) => {
        letGo = resolve;
      });
      const agentEnd = await keyedPairs(meetingPoint, extension, {
        pace: async (ms) => {
          await held;
          await new Promise((resolve) => setTimeout(resolve, Math.min(ms, 10)));
        },
      });
      const kept = () => readFileSync(stepsFileOf(agentEnd.tokenFile), 'utf8');
      try {
        const printed = agentEnd.lines.find((line) => line.startsWith('https://')) ?? '';
        const link = await stepOf(agentEnd, 'next');
        assert.equal(link.status, 0);
        assert.ok(link.out.split('\n').includes(printed), 'the link the command printed');
        const early = await stepOf(agentEnd, 'typed');
        assert.equal(early.status, 1);
        assert.match(early.err, /has not allowed it yet/);

        // it waits for the code while the person opens the link
        const waiting = stepOf(agentEnd, 'next', ['--after', 'link']);
        letGo();
        const code = await waiting;
        const typed = await eventually(agentEnd.typed, 'the code', 3000);
        assert.equal(code.status, 0);
        assert.ok(code.out.split('\n').includes(typed), 'the code the command prints');
        assert.ok(!kept().includes(agentEnd.code), 'the link is no longer in the file');
        assert.equal((await stepOf(agentEnd, 'typed')).status, 1, 'a word before the Allow trusts nothing');

        const allowed = stepOf(agentEnd, 'next', ['--after', 'code']);
        await agentEnd.prompt('new'); // an Allow sent before its page offers one is not recorded
        extension.send({ event: 'pairAnswer', id: agentEnd.id, code: agentEnd.code, allow: true, grant: KEPT, typed });
        const paired = await allowed;
        assert.equal(paired.status, 0);
        assert.ok(paired.out.endsWith(`Next: ${typedLine(agentEnd.tokenFile)}`), paired.out);
        assert.equal(await agentEnd.run, 0, agentEnd.errors.join('\n'));
        assert.ok(!kept().includes(typed), 'nor the code');
        const browser = extension.browserKey.fingerprint;
        assert.ok(kept().includes(browser));
        assert.equal(knownBrowsers(agentEnd.home)[0]?.trusted, false, 'the Allow alone trusts nothing');

        const word = await stepOf(agentEnd, 'typed');
        assert.equal(word.status, 0, word.err);
        assert.deepEqual(
          knownBrowsers(agentEnd.home).map(({ fingerprint, trusted }) => ({ fingerprint, trusted })),
          [{ fingerprint: browser, trusted: true }],
        );
        assert.ok(!kept().includes(browser), 'nor the fingerprint');
        const ready = await stepOf(agentEnd, 'next', ['--after', 'paired']);
        assert.equal(ready.status, 0);
        assert.ok(ready.out.endsWith(`\n${runWith(agentEnd.tokenFile)}`), ready.out);
      } finally {
        letGo();
        agentEnd.cleanUp();
      }
    }));

  it('names tabrika keys trust when the Allow cannot be written in its steps', () =>
    withRelay(async (meetingPoint, relay) => {
      const extension = await browserFor(meetingPoint, relay, KEYED);
      const agentEnd = await keyedPairs(meetingPoint, extension);
      try {
        const typed = await eventually(agentEnd.typed, 'the code', 3000);
        rmSync(stepsFileOf(agentEnd.tokenFile));
        mkdirSync(stepsFileOf(agentEnd.tokenFile)); // nothing can take its place
        await agentEnd.prompt('new'); // an Allow sent before its page offers one is not recorded
        extension.send({ event: 'pairAnswer', id: agentEnd.id, code: agentEnd.code, allow: true, grant: KEPT, typed });
        assert.equal(await agentEnd.run, 0, agentEnd.errors.join('\n'));
        assert.equal(agentEnd.errors.length, 1);
        assert.match(agentEnd.errors[0] ?? '', /cannot write .*\.steps/);
        const browser = extension.browserKey.fingerprint;
        assert.ok(agentEnd.lines.at(-1)?.endsWith(`they typed ${typed}, then run tabrika keys trust ${browser}`));
      } finally {
        agentEnd.cleanUp();
      }
    }));

  it('says that the person refused, or that nobody opened the link, and how to ask again (AT8)', () =>
    withRelay(async (meetingPoint, relay) => {
      const extension = await browserFor(meetingPoint, relay, KEYED);
      const agentEnd = await keyedPairs(meetingPoint, extension);
      try {
        await agentEnd.prompt('new');
        const waiting = stepOf(agentEnd, 'next', ['--after', 'code']);
        extension.send({ event: 'pairAnswer', id: agentEnd.id, code: agentEnd.code, allow: false });
        assert.equal(await agentEnd.run, 3);
        const refused = await waiting;
        assert.equal(refused.status, 3);
        assert.match(refused.out, /The pairing ended: the person refused/);
        assert.match(refused.out, /To ask again, run `tabrika pair` with a new --token-file path/);
        assert.equal(existsSync(agentEnd.tokenFile), false, 'the token file is gone');
        const word = await stepOf(agentEnd, 'typed');
        assert.equal(word.status, 3);
        assert.deepEqual(
          knownBrowsers(agentEnd.home).filter(({ trusted }) => trusted),
          [],
        );
      } finally {
        agentEnd.cleanUp();
      }

      // a link nobody opens: its 10 minutes pass
      const folder = mkdtempSync(join(tmpdir(), 'tabrika-pair-'));
      const alone = { tokenFile: join(folder, 'token.json'), home: agentHome() };
      let now = Date.now();
      try {
        const run = pairRemote(
          { agent: 'my-agent', tokenFile: alone.tokenFile, forMs: HOUR, remote: meetingPoint.host, sites: [CRM] },
          {
            meetingPoint,
            home: alone.home,
            sleep: async () => {
              now += 60_000;
            },
            now: () => now,
            out: () => {},
            err: () => {},
            signals: () => () => {},
          },
        );
        assert.equal(await run, 3);
        const late = await stepOf(alone, 'next', ['--after', 'link'], () => now);
        assert.equal(late.status, 3);
        assert.match(late.out, /The pairing ended: nobody opened the link and clicked Allow in 10 minutes/);
        assert.match(late.out, /To ask again/);
        assert.equal(existsSync(alone.tokenFile), false);
      } finally {
        rmSync(folder, { recursive: true, force: true });
      }
    }));

  /** The pairings the relay lists as allowed. */
  async function allowedIds(relay: Awaited<ReturnType<typeof startRelay>>): Promise<string[]> {
    const listed = (await (
      await fetch(`http://127.0.0.1:${relay.config.port}/pairings`, { headers: AUTH })
    ).json()) as {
      pairings: { id: string; state: string }[];
    };
    return listed.pairings.filter(({ state }) => state === 'allowed').map(({ id }) => id);
  }

  /** A pair known both ways: the browser saved the agent's key as `Printer`, and the agent trusts the browser's key. */
  async function knownPair(extension: FakeExtension, home = agentHome(), trusted = true) {
    const agentKey = await keyFingerprint(loadKey(home));
    extension.savedAgents.set(agentKey, { name: 'Printer', since: '2026-12-01T09:00:00.000Z' });
    rememberBrowser(home, extension.browserKey.key);
    if (trusted) trust(home, extension.browserKey.fingerprint);
    return { home, agentKey };
  }

  it('pairs a new agent with a new browser: the person types the code, and the pairing is bound to the agent key', () =>
    withRelay(async (meetingPoint, relay) => {
      const extension = await browserFor(meetingPoint, relay, KEYED);
      const agentEnd = await keyedPairs(meetingPoint, extension);
      try {
        const waiting = await agentEnd.prompt('waiting-agent');
        assert.deepEqual(waiting.card, { calls: 'my-agent' });
        const shown = await agentEnd.prompt('new');
        assert.deepEqual(shown.card, { calls: 'my-agent' }, 'no name: a key this profile has not saved');
        const typed = await eventually(agentEnd.typed, 'the code', 3000);
        assert.match(typed, /^\d{3} \d{3}$/);
        assert.equal(readFileSync(checkFileOf(agentEnd.tokenFile), 'utf8').trim(), typed, 'the code, in a file too');
        for (const page of agentEnd.pages())
          assert.ok(!JSON.stringify(page).includes(typed.replace(' ', '')), 'the page never gets the code');
        // the browser signed the value the agent's key signed, and was told the agent's own words
        const [asked] = extension.sent('signExporter');
        assert.equal(asked?.calls, 'my-agent');
        assert.equal(asked?.link, agentEnd.id);
        const agentKey = await keyFingerprint(loadKey(agentEnd.home));
        assert.equal(fingerprintOf(asked?.agent.key ?? ''), agentKey);

        extension.send({ event: 'pairCode', id: agentEnd.id, code: agentEnd.code, typed });
        await eventually(
          () => agentEnd.pages().find((page) => page.state === 'new' && page.card?.matched === true),
          'the code matched',
          3000,
        );
        extension.send({ event: 'pairAnswer', id: agentEnd.id, code: agentEnd.code, allow: true, grant: KEPT, typed });
        await agentEnd.prompt('allowed');
        assert.equal(await agentEnd.run, 0, agentEnd.errors.join('\n'));
        assert.deepEqual(
          extension.sent('lookupAgain').map(({ fingerprint }) => fingerprint),
          [agentKey],
          'asked again at the record',
        );

        // the token file names the key that paired it; the agent keeps the browser's key, untrusted
        const file = JSON.parse(readFileSync(agentEnd.tokenFile, 'utf8')) as { keyRef?: unknown; agentKey?: string };
        assert.deepEqual(file.keyRef, { file: join(agentEnd.home, AGENT_KEY) });
        assert.equal(file.agentKey, agentKey);
        assert.equal(statSync(join(agentEnd.home, AGENT_KEY)).mode & 0o777, 0o600);
        const browser = extension.browserKey.fingerprint;
        assert.ok(
          agentEnd.lines.includes(
            `tabrika: a browser this agent has not paired with: use it only once the person says they typed ${typed}, then run ${typedLine(agentEnd.tokenFile)}`,
          ),
          agentEnd.lines.join('\n'),
        );
        assert.ok(!agentEnd.lines.includes(runWith(agentEnd.tokenFile)), 'no line to run commands before the word');
        assert.deepEqual(
          knownBrowsers(agentEnd.home).map(({ fingerprint, trusted }) => ({ fingerprint, trusted })),
          [{ fingerprint: browser, trusted: false }],
        );
        const said: string[] = [];
        keysCommand(['trust', browser], {
          home: agentEnd.home,
          out: (line) => said.push(line),
          err: (line) => said.push(line),
        });
        assert.equal(knownBrowsers(agentEnd.home)[0]?.trusted, true, 'tabrika keys trust, on the person’s word');

        // the relay keeps the binding, and the room saw TLS records alone
        const kept = JSON.parse(readFileSync(join(relay.config.home, 'pairings.json'), 'utf8')) as {
          pairings: { id: string; agentKey?: string; proof?: boolean }[];
        };
        const record = kept.pairings.find(({ id }) => id === agentEnd.id);
        assert.equal(record?.agentKey, agentKey);
        assert.equal(record?.proof, true);
        assert.ok(meetingPoint.passed.every((stream) => tlsRecordsOnly(Buffer.concat(stream))));
        const listed = extension
          .sent('pairings')
          .at(-1)
          ?.list.find(({ id }) => id === agentEnd.id);
        assert.equal(listed?.fingerprint, agentKey, 'the End item names the key, for Forget');
      } finally {
        agentEnd.cleanUp();
      }
    }));

  it('ends the link at a signature over another value, or an Na that is not its commit: signature-bad, nothing allowed', () =>
    withRelay(async (meetingPoint, relay) => {
      const extension = await browserFor(meetingPoint, relay, KEYED);
      const signer = testSigner();
      // the agent signs another connection's value
      const other = await openLink(meetingPoint, extension);
      const socket = await other.connect(AGENT_ALPN);
      assert.equal(socket.alpnProtocol, KEYS_ALPN);
      const elsewhere = await signer.sign(randomBytes(32));
      writeFrame(socket, {
        frame: 'keyProof1',
        ...elsewhere,
        commit: createHash('sha256').update(randomBytes(32)).digest('base64url'),
      });
      await other.page('signature-bad');
      assert.deepEqual(extension.sent('signExporter'), [], 'the browser signs nothing');
      await eventually(other.roomGone, 'the room ending', 3000);
      extension.send({ event: 'pairAnswer', id: other.id, code: other.code, allow: true, grant: KEPT });
      // an Na that is not the one its commit named
      const lying = await openLink(meetingPoint, extension, { tabId: 8 });
      const next = await lying.connect(AGENT_ALPN);
      const value = exportedValue(next);
      const na = randomBytes(32);
      writeFrame(next, {
        frame: 'keyProof1',
        ...(await signer.sign(value)),
        commit: createHash('sha256').update(na).digest('base64url'),
      });
      const second = await readFrame(next);
      assert.equal(second.frame, 'keyProof2');
      assert.ok(verifyProof(second, 'browser', value), 'the browser signed this connection’s value');
      assert.equal(verifyProof(second, 'agent', value), false, 'never as the agent: the role differs');
      writeFrame(next, { frame: 'keyProof3', nonce: randomBytes(32).toString('base64url'), knows: false });
      await lying.page('signature-bad');
      await eventually(lying.roomGone, 'the room ending', 3000);
      await new Promise((resolve) => setTimeout(resolve, 100));
      assert.deepEqual(await allowedIds(relay), [], 'nothing can be allowed');
      assert.ok(!other.pages().some(({ state }) => state === 'allowed'));
      socket.destroy();
      next.destroy();
    }));

  it('asks no code of a pair known both ways when the agent passes --skip-known-code, and asks it in every other case', () =>
    withRelay(async (meetingPoint, relay) => {
      const extension = await browserFor(meetingPoint, relay, KEYED);
      // known both ways, with the flag: the Allow alone (and --require-keys changes nothing: this relay proves its key)
      const known = await knownPair(extension);
      const both = await keyedPairs(meetingPoint, extension, {
        home: known.home,
        skipKnownCode: true,
        requireKeys: true,
      });
      try {
        const card = await both.prompt('known');
        assert.deepEqual(card.card, { calls: 'my-agent', name: 'Printer', since: '2026-12-01T09:00:00.000Z' });
        await eventually(
          () => both.lines.some((line) => line.includes('the person clicks Allow, with no code')),
          'the no-code line',
        );
        assert.equal(both.typed(), undefined, 'the CLI prints no code');
        assert.equal(existsSync(checkFileOf(both.tokenFile)), false, 'and writes none');
        extension.send({ event: 'pairAnswer', id: both.id, code: both.code, allow: true, grant: KEPT });
        await both.prompt('allowed');
        assert.equal(await both.run, 0, both.errors.join('\n'));
        assert.ok(!both.lines.some((line) => line.includes('has not paired with')), both.lines.join('\n'));
        assert.equal(both.lines.at(-1), runWith(both.tokenFile), 'no word is missing: it may be used at once');
        const steps = readSteps(both.tokenFile);
        assert.ok(steps?.step === 'ready' && steps.typed === undefined);
        const typed = await stepOf(both, 'typed');
        assert.equal(typed.status, 1, 'no code was asked: there is no word to record');
      } finally {
        both.cleanUp();
      }
      extension.send({ event: 'pairEnd', id: both.id });
      await eventually(async () => (await allowedIds(relay)).length === 0, 'the pairing ended', 3000);

      /** A pairing that must ask the code: its card, and the CLI's code; then the code typed, and the Allow. */
      const asksTheCode = async (home: string, skipKnownCode: boolean, state: string) => {
        const agentEnd = await keyedPairs(meetingPoint, extension, { home, skipKnownCode });
        try {
          await agentEnd.prompt(state);
          const typed = await eventually(agentEnd.typed, 'the code', 3000);
          assert.ok(existsSync(checkFileOf(agentEnd.tokenFile)));
          extension.send({ event: 'pairAnswer', id: agentEnd.id, code: agentEnd.code, allow: true, grant: KEPT });
          await new Promise((resolve) => setTimeout(resolve, 100));
          assert.ok(!agentEnd.pages().some((page) => page.state === 'allowed'), 'no Allow before the code matched');
          assert.deepEqual(await allowedIds(relay), []);
          extension.send({
            event: 'pairAnswer',
            id: agentEnd.id,
            code: agentEnd.code,
            allow: true,
            grant: KEPT,
            typed,
          });
          await agentEnd.prompt('allowed');
          assert.equal(await agentEnd.run, 0, agentEnd.errors.join('\n'));
          extension.send({ event: 'pairEnd', id: agentEnd.id });
          await eventually(async () => (await allowedIds(relay)).length === 0, 'the pairing ended', 3000);
          return { lines: agentEnd.lines, typed, tokenFile: agentEnd.tokenFile };
        } finally {
          agentEnd.cleanUp();
        }
      };
      // the browser knows the agent, which does not trust the browser: the agent's knows is false, the card asks
      const untrusted = await knownPair(extension, agentHome(), false);
      const asked = await asksTheCode(untrusted.home, true, 'known-code');
      assert.ok(
        asked.lines.includes(
          `tabrika: a browser this agent has not paired with: use it only once the person says they typed ${asked.typed}, then run ${typedLine(asked.tokenFile)}`,
        ),
        asked.lines.join('\n'),
      );
      // the agent trusts the browser, which forgot the agent: the browser's store does not back the agent's knows
      const forgot = await knownPair(extension);
      extension.savedAgents.delete(forgot.agentKey);
      const fresh = await asksTheCode(forgot.home, true, 'new');
      assert.ok(
        fresh.lines.includes(
          `Use it only once the person says they typed ${fresh.typed}, then run ${typedLine(fresh.tokenFile)}`,
        ),
        fresh.lines.join('\n'),
      );
      // known both ways, without --skip-known-code: the code once more
      const flagless = await knownPair(extension);
      await asksTheCode(flagless.home, false, 'known-code');
    }));

  it('shows a 0.11 agent the older card, or the red card under a saved name, and saves nothing', () =>
    withRelay(async (meetingPoint, relay) => {
      const extension = await browserFor(meetingPoint, relay, KEYED);
      extension.savedAgents.set(testKey().fingerprint, { name: 'Printer', since: '2026-12-01T09:00:00.000Z' });
      const older = await openLink(meetingPoint, extension, { agent: 'scanner-bot' });
      const socket = await older.connect(); // a 0.11 agent offers no protocol
      const number = checkNumber(socket);
      const card = await older.page('older');
      assert.deepEqual(card.card, { calls: 'scanner-bot', noKey: true }, 'the code field, no name field');
      assert.deepEqual(extension.sent('signExporter'), [], 'no key to sign');
      extension.send({ event: 'pairCode', id: older.id, code: older.code, typed: number });
      await eventually(
        () => older.pages().find((page) => page.state === 'older' && page.card?.matched),
        'the number typed',
        3000,
      );
      extension.send({ event: 'pairAnswer', id: older.id, code: older.code, allow: true, grant: KEPT });
      await older.page('allowed');
      const kept = JSON.parse(readFileSync(join(relay.config.home, 'pairings.json'), 'utf8')) as {
        pairings: { id: string; agentKey?: string; proof?: boolean }[];
      };
      const record = kept.pairings.find(({ id }) => id === older.id);
      assert.ok(record !== undefined && record.agentKey === undefined && record.proof === undefined, 'bound to no key');
      socket.destroy();

      const lookalike = await openLink(meetingPoint, extension, { agent: 'printer-x', tabId: 8 });
      const second = await lookalike.connect();
      const red = await lookalike.page('name-clash');
      assert.deepEqual(red.card, { calls: 'printer-x', clashWith: 'Printer', noKey: true });
      extension.send({ event: 'pairDifferent', id: lookalike.id, code: lookalike.code });
      extension.send({ event: 'pairCode', id: lookalike.id, code: lookalike.code, typed: checkNumber(second) });
      extension.send({ event: 'pairAnswer', id: lookalike.id, code: lookalike.code, allow: true, grant: KEPT });
      await new Promise((resolve) => setTimeout(resolve, 100));
      assert.deepEqual(
        [...new Set(lookalike.pages().map(({ state }) => state))],
        ['waiting-agent', 'name-clash'],
        'Refuse alone: no other card, no Allow',
      );
      second.destroy();
    }));

  it('pairs nothing when the meeting point changes, drops or reorders what the agent sends', () =>
    withRelay(async (meetingPoint, relay) => {
      const extension = await browserFor(meetingPoint, relay, KEYED);
      const known = await knownPair(extension);
      // Each tamper sees the agent's frames one send at a time: a ClientHello starts a connection; then its records
      // of application data are keyProof1, then keyProof3; the close_notify comes last.
      let seen = 0;
      let held: Buffer | undefined;
      const tampers: Record<string, (frame: Buffer) => Buffer[]> = {
        changed: (frame) => {
          if (seen !== 1) return [frame];
          const changed = Buffer.from(frame);
          changed[changed.length - 1] = (changed[changed.length - 1] ?? 0) ^ 1;
          return [changed];
        },
        dropped: (frame) => (seen === 2 ? [] : [frame]),
        reordered: (frame) => {
          if (seen === 2) {
            held = frame;
            return [];
          }
          if (held !== undefined && frame[0] === 21) {
            const first = held;
            held = undefined;
            return [frame, first];
          }
          return [frame];
        },
      };
      for (const [how, tamper] of Object.entries(tampers)) {
        meetingPoint.tamper = (frames) =>
          frames.flatMap((frame) => {
            if (frame[0] === 22 && frame[5] === 1)
              seen = 0; // a ClientHello: a new connection
            else if (frame[0] === 23) seen++;
            return tamper(frame);
          });
        const agentEnd = await keyedPairs(meetingPoint, extension, { home: known.home, skipKnownCode: true });
        try {
          await agentEnd.prompt('waiting-agent');
          await new Promise((resolve) => setTimeout(resolve, 400));
          extension.send({ event: 'pairAnswer', id: agentEnd.id, code: agentEnd.code, allow: true, grant: KEPT });
          await new Promise((resolve) => setTimeout(resolve, 100));
          // the link waits, or ended once the agent gave up: never a card that offers Allow, never allowed
          const shown = agentEnd.pages().map(({ state }) => state);
          assert.ok(
            shown.every((state) => ['waiting-agent', 'expired', 'stopped'].includes(state)),
            `${how}: ${shown.join(', ')}`,
          );
          assert.deepEqual(await allowedIds(relay), [], `${how}: nothing is paired`);
          assert.ok(
            extension
              .sent('signExporter')
              .every(({ agent, value }) => verifyProof(agent, 'agent', Buffer.from(value, 'base64url'))),
          );
        } finally {
          agentEnd.stop();
          await agentEnd.run;
          agentEnd.cleanUp();
        }
      }
      meetingPoint.tamper = undefined;
      const control = await keyedPairs(meetingPoint, extension, { home: known.home, skipKnownCode: true });
      try {
        await control.prompt('known');
        extension.send({ event: 'pairAnswer', id: control.id, code: control.code, allow: true, grant: KEPT });
        assert.equal(await control.run, 0, 'untouched, the same pair pairs');
      } finally {
        control.cleanUp();
      }
    }));

  /** `tabrika <args>` as an agent on another computer runs it, with its token file. */
  const tabrika = (args: string[], home: string, tokenFile: string) =>
    new Promise<{ code: unknown; stdout: string; stderr: string }>((resolve) => {
      const own = Object.entries(process.env).filter(([name]) => !name.startsWith('TABRIKA_'));
      const env = {
        ...Object.fromEntries(own),
        ...{ TABRIKA_HOME: home, TABRIKA_TOKEN_FILE: tokenFile, TABRIKA_DRIVER: 'own' },
      };
      const cli = join(import.meta.dirname, '..', 'src', 'cli', 'main.ts');
      execFile(process.execPath, [cli, ...args], { env, timeout: 60_000 }, (error, stdout, stderr) =>
        resolve({ code: error?.code ?? 0, stdout, stderr }),
      );
    });

  it("tells a command through the tunnel that its agent's tab was closed, before it runs", () =>
    withRelay(async (meetingPoint, relay) => {
      const extension = await browserFor(meetingPoint, relay, KEYED);
      const known = await knownPair(extension);
      const agentEnd = await keyedPairs(meetingPoint, extension, { home: known.home, skipKnownCode: true });
      let tunnel: Tunnel | undefined;
      try {
        await agentEnd.prompt('known');
        extension.send({ event: 'pairAnswer', id: agentEnd.id, code: agentEnd.code, allow: true, grant: KEPT });
        assert.equal(await agentEnd.run, 0, agentEnd.errors.join('\n'));
        tunnel = await startTunnel(agentEnd.tokenFile, { meetingPoint, home: known.home, idleMs: 60_000 });
        const target = extension.addTab('https://example.com/', 'my-agent');
        extension.send({ event: 'tabCreated', target });
        extension.tabs.delete(target.tabId);
        extension.send({ event: 'tabRemoved', tabId: target.tabId });
        assert.deepEqual(await tabrika(['get', 'url'], known.home, agentEnd.tokenFile), {
          code: 3,
          stdout: '',
          stderr:
            'tabrika: your tab was closed in the browser, perhaps by the person. Nothing ran. `tabrika open <url>` opens a page again.\n',
        });
      } finally {
        await tunnel?.close();
        agentEnd.stop();
        await agentEnd.run;
        agentEnd.cleanUp();
      }
    }));

  it('serves a tunnel that proves the key, and refuses another key or no proof, telling the person once', async () => {
    const meetingPoint = new MemoryMeetingPoint();
    const notes: string[] = [];
    const first = await startRelay({ meetingPoint, notify: (text) => notes.push(text) });
    let second: Relay | undefined;
    const tunnels: Tunnel[] = [];
    let cleanUp = () => {};
    try {
      const extension = await browserFor(meetingPoint, first, KEYED);
      const known = await knownPair(extension);
      const agentEnd = await keyedPairs(meetingPoint, extension, { home: known.home, skipKnownCode: true });
      cleanUp = agentEnd.cleanUp;
      await agentEnd.prompt('known');
      extension.send({ event: 'pairAnswer', id: agentEnd.id, code: agentEnd.code, allow: true, grant: KEPT });
      assert.equal(await agentEnd.run, 0, agentEnd.errors.join('\n'));
      const status = async () => {
        const tunnel = await startTunnel(agentEnd.tokenFile, { meetingPoint, home: known.home, idleMs: 60_000 });
        tunnels.push(tunnel);
        const info = readTunnelInfo(agentEnd.tokenFile);
        const response = await fetch(`http://127.0.0.1:${tunnel.port}/status?agent=my-agent`, {
          headers: { authorization: `Bearer ${info?.token}` },
        });
        const body = (await response.json()) as { error?: string };
        await tunnel.close();
        return { status: response.status, body };
      };
      assert.equal((await status()).status, 200, 'the key that paired it: served');
      const before = notes.length;

      // the key file now holds another key
      const keyFile = join(known.home, AGENT_KEY);
      const pairedKey = readFileSync(keyFile);
      const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
      writeFileSync(keyFile, privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 });
      const refused = await status();
      assert.equal(refused.status, 403);
      assert.match(refused.body.error ?? '', /^tabrika: /);
      assert.deepEqual(notes.slice(before), [keyRefusedText('my-agent')]);
      assert.equal(
        keyRefusedText('my-agent'),
        "Tabrika: Someone tried to use my-agent's access from another computer. It was refused.",
      );
      assert.equal((await status()).status, 403);
      // a client of 0.11, which offers http/1.1 alone, or nothing
      const file = JSON.parse(readFileSync(agentEnd.tokenFile, 'utf8')) as {
        key: string;
        agentSeat: string;
        pairing: string;
      };
      const key = Buffer.from(file.key, 'base64url');
      for (const alpn of [[HTTP_ALPN], undefined]) {
        const socket = await agentConnection(
          meetingPoint,
          file.pairing,
          seatSecret(key, 'agent'),
          'pairing',
          key,
          alpn,
        );
        assert.equal((await getOver(socket, '/status?agent=my-agent')).status, 403);
      }
      assert.equal(notes.length, before + 1, 'the person was told once');

      // a restart keeps the key's fingerprint: the refusal holds, the paired key is served
      for (const each of extensions.splice(0)) each.close();
      await first.relay.close();
      second = new Relay(first.config, {
        quietMs: 0,
        meetingPoint,
        notify: (text) => notes.push(text),
        osCheck: NO_OS_CHECK,
      });
      await second.listen();
      const kept = JSON.parse(readFileSync(join(first.config.home, 'pairings.json'), 'utf8')) as {
        pairings: { id: string; agentKey?: string }[];
      };
      assert.equal(kept.pairings.find(({ id }) => id === agentEnd.id)?.agentKey, known.agentKey);
      const again = await browserFor(meetingPoint, { ...first, relay: second }, KEYED);
      assert.equal((await status()).status, 403, 'another key, after the restart');
      writeFileSync(keyFile, pairedKey, { mode: 0o600 });
      assert.equal((await status()).status, 200, 'the paired key, after the restart');
      // once the pairing ends, the relay keeps nothing of it, the refusal it told of included
      const told = (second as unknown as { keyRefusalsTold: Set<string> }).keyRefusalsTold;
      assert.equal(told.has(agentEnd.id), true);
      again.send({ event: 'pairEnd', id: agentEnd.id });
      await eventually(() => !told.has(agentEnd.id), 'the refusal told forgotten with its pairing', 3000);
    } finally {
      for (const tunnel of tunnels) await tunnel.close().catch(() => {});
      for (const each of extensions.splice(0)) each.close();
      await second?.close();
      await first.relay.close().catch(() => {});
      rmSync(first.config.home, { recursive: true, force: true });
      cleanUp();
    }
  });

  it('shows waiting-agent until the agent connects, answers 403 while the card waits, and the CLI waits on', () =>
    withRelay(async (meetingPoint, relay) => {
      const extension = await browserFor(meetingPoint, relay, KEYED);
      // the agent's tries wait until the test lets them go: the card waits for its agent
      let letGo: () => void = () => {};
      const held = new Promise<void>((resolve) => {
        letGo = resolve;
      });
      let waits = 0;
      const agentEnd = await keyedPairs(meetingPoint, extension, {
        pace: async (ms) => {
          await held;
          waits++;
          await new Promise((resolve) => setTimeout(resolve, Math.min(ms, 10)));
        },
      });
      try {
        await agentEnd.prompt('waiting-agent');
        extension.send({ event: 'pairAnswer', id: agentEnd.id, code: agentEnd.code, allow: true, grant: KEPT });
        await new Promise((resolve) => setTimeout(resolve, 100));
        assert.deepEqual(
          [...new Set(agentEnd.pages().map(({ state }) => state))],
          ['waiting-agent'],
          'an Allow sent anyway',
        );
        letGo();
        await agentEnd.prompt('new');
        const typed = await eventually(agentEnd.typed, 'the code', 3000);
        // each connection of the agent while the card waits: 403, unconfirmed, with the 0.11.0 body
        const file = JSON.parse(readFileSync(agentEnd.tokenFile, 'utf8')) as { key: string; pairing: string };
        const key = Buffer.from(file.key, 'base64url');
        const socket = await eventually(
          () =>
            agentConnection(meetingPoint, file.pairing, seatSecret(key, 'agent'), 'pairing', key, AGENT_ALPN).catch(
              () => undefined,
            ),
          'a connection with K',
          3000,
        );
        await sendLaterProof(socket, loadKey(agentEnd.home));
        const waiting = await getOver(socket, '/status?agent=my-agent');
        assert.equal(waiting.status, 403);
        assert.equal(waiting.body.unconfirmed, true);
        const since = waits;
        await eventually(() => waits - since > 6, 'more than 5 answers of 403', 5000);
        assert.equal(agentEnd.errors.length, 0, 'the CLI waits on');
        extension.send({ event: 'pairAnswer', id: agentEnd.id, code: agentEnd.code, allow: true, grant: KEPT, typed });
        assert.equal(await agentEnd.run, 0, agentEnd.errors.join('\n'));
      } finally {
        letGo();
        agentEnd.cleanUp();
      }
    }));

  it('stops a link whose agent never connected in 60 s, with its room, and a sixth waiting link at once', async () => {
    let now = Date.now();
    const meetingPoint = new MemoryMeetingPoint();
    const relay = await startRelay({ meetingPoint, clock: () => now });
    try {
      const extension = await browserFor(meetingPoint, relay, KEYED);
      const silent = await openLink(meetingPoint, extension);
      await silent.page('waiting-agent');
      now += 59_000;
      await new Promise((resolve) => setTimeout(resolve, 1300)); // a sweep of the relay's
      assert.ok(!silent.pages().some(({ state }) => state === 'stopped'), 'at 59 s it still waits');
      now += 1_000;
      const stopped = await silent.page('stopped');
      assert.equal(stopped.why, undefined);
      await eventually(silent.roomGone, 'the room ending', 3000);

      const links = [];
      for (let at = 1; at <= 6; at++)
        links.push(await openLink(meetingPoint, extension, { agent: `agent-${at}`, tabId: 10 + at }));
      for (const link of links.slice(0, 5)) {
        await link.page('waiting-agent');
        const socket = await link.connect(AGENT_ALPN);
        await agentProof(socket, testSigner(), () => false);
        socket.end();
        await link.page('new');
      }
      const sixth = links[5];
      assert.ok(sixth !== undefined);
      // its agent's handshake may not even complete: the link ends as soon as the relay's end has it
      const trying = sixth.connect(AGENT_ALPN, 300).then(
        (socket) => socket.destroy(),
        () => undefined,
      );
      const tooMany = await sixth.page('stopped');
      assert.equal(tooMany.why, TOO_MANY_WHY, '"Too many links at once"');
      assert.equal(TOO_MANY_WHY, 'too many links');
      await trying;
      await eventually(sixth.roomGone, 'its room ending', 3000);
    } finally {
      for (const extension of extensions.splice(0)) extension.close();
      await relay.stop();
    }
  });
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

  it('carry the agent and the length in the fragment, and are taken on the hubs the person saved only', () => {
    const host = 'tabrika.example.com';
    const link = { id: randomId(), code: randomSecret(), agent: 'my-agent', forMs: FOR_MS };
    const url = remoteLinkText(link, host);
    assert.ok(url.startsWith(`https://${host}/pair/${link.id}#`));
    const check = { url, port: 9340, agentTab: false, attached: false, hubs: ['personal.example.net', host] };
    assert.deepEqual(pairingLinkIn(check), {
      id: link.id,
      code: link.code,
      remote: { agent: 'my-agent', forMs: FOR_MS, host },
    });
    assert.deepEqual(pairingLinkIn({ ...check, url: url.replace(host, 'Tabrika.Example.com') })?.remote?.host, host);
    assert.equal(pairingLinkIn({ ...check, agentTab: true }), undefined, "never in an agent's tab");
    assert.equal(pairingLinkIn({ ...check, attached: true }), undefined, 'never in a debugged tab');
    assert.equal(pairingLinkIn({ ...check, url: url.replace(host, 'pair.example.com') }), undefined, 'another host');
    assert.equal(pairingLinkIn({ ...check, hubs: [] }), undefined, 'no hub saved');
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

describe("a stopped link's files", () => {
  /** A meeting point whose room ends only once the test lets it, as one that answers slowly. */
  class SlowEnd extends MemoryMeetingPoint {
    private held: Promise<void> | undefined;
    release: () => void = () => {};

    hold(): void {
      this.held = new Promise((resolve) => {
        this.release = resolve;
      });
    }

    override async end(id: string, secret: string): Promise<void> {
      await this.held;
      return super.end(id, secret);
    }
  }

  it('leaves the token file and .check of a new run with the same --token-file, written while the stop ended its room (AT10)', async () => {
    const meetingPoint = new SlowEnd();
    const folder = mkdtempSync(join(tmpdir(), 'tabrika-stop-'));
    const tokenFile = join(folder, 'token.json');
    /** One `tabrika pair --remote` on the token file: its lines, and its stop. */
    const start = () => {
      const lines: string[] = [];
      const errors: string[] = [];
      let stop: (signal: NodeJS.Signals) => void = () => {};
      const run = pairRemote(
        { agent: 'my-agent', tokenFile, forMs: FOR_MS, remote: meetingPoint.host, sites: [EXAMPLE] },
        {
          meetingPoint,
          home: agentHome(),
          sleep: (ms) => new Promise((resolve) => setTimeout(resolve, Math.min(ms, 10))),
          now: Date.now,
          out: (line) => lines.push(line),
          err: (line) => errors.push(line),
          signals: (handler) => {
            stop = handler;
            return () => {};
          },
        },
      );
      return { run, lines, errors, stop: () => stop('SIGTERM') };
    };
    const pairingIn = () => (JSON.parse(readFileSync(tokenFile, 'utf8')) as { pairing: string }).pairing;
    try {
      const first = start();
      await eventually(() => first.lines.find((line) => line.startsWith('https://')), 'the first link', 3000);
      const firstPairing = pairingIn();
      meetingPoint.hold();
      first.stop();
      // its steps stop and remove its own file at once, while the stop still waits for its room to end
      await eventually(() => !existsSync(tokenFile) || undefined, 'the first file removed', 3000);
      const second = start();
      await eventually(() => second.lines.find((line) => line.startsWith('https://')), 'the second link', 3000);
      const secondPairing = pairingIn();
      assert.notEqual(secondPairing, firstPairing);
      // a .check the first run did not write: what the second run writes while the person types the code
      writeFileSync(checkFileOf(tokenFile), '123 456\n', { mode: 0o600 });
      meetingPoint.release();
      assert.equal(await first.run, 143);
      assert.ok(
        first.errors.some((line) => line.includes('stopped by SIGTERM')),
        first.errors.join('\n'),
      );
      assert.equal(pairingIn(), secondPairing, "the second run's token file is still there");
      assert.equal(readFileSync(checkFileOf(tokenFile), 'utf8'), '123 456\n', 'and its .check');
      const steps = readSteps(tokenFile);
      assert.ok(steps?.step === 'link' && steps.pairing === secondPairing, 'and its steps');
      // the second run, stopped in turn, removes its own token file, and no .check it did not write
      second.stop();
      assert.equal(await second.run, 143);
      assert.equal(existsSync(tokenFile), false);
      assert.equal(readFileSync(checkFileOf(tokenFile), 'utf8'), '123 456\n');
    } finally {
      meetingPoint.release();
      rmSync(folder, { recursive: true, force: true });
    }
  });
});
