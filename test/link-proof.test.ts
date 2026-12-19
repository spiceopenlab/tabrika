import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { connect, createServer, type Server, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { type Config, linkPortPath, proofOf, savedLinkPort } from '../src/relay/config.ts';
import { hostLink, writeLinkPort } from '../src/relay/extension-link.ts';
import { encodeFrame, FrameReader } from '../src/relay/frames.ts';
import { endsOf, LINK_MAGIC, linkProof, proveAsHost, proveAsRelay, readExactly } from '../src/relay/link-proof.ts';
import { Relay } from '../src/relay/relay.ts';
import { bindRetrying } from '../src/relay/start.ts';
import { VERSION } from '../src/version/version.ts';
import { freePort, NO_OS_CHECK, until } from './helpers.ts';

const TOKEN = Buffer.from('0f'.repeat(32));
const OTHER = Buffer.from('a1'.repeat(32));

/** A loopback server whose connections go to `onSocket`, and a client connected to it. */
async function pair(onSocket: (socket: Socket) => void): Promise<{ server: Server; client: Socket }> {
  const server = createServer(onSocket);
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  const { port } = server.address() as { port: number };
  const client = connect(port, '127.0.0.1');
  await new Promise<void>((done) => client.once('connect', done));
  return { server, client };
}

/** A program in the middle: a loopback listener that connects onward to `port` for each connection it takes, and
 * passes every byte on both ways, unchanged. */
async function bridgeTo(port: number): Promise<{ server: Server; port: number; taken: () => number }> {
  let taken = 0;
  const server = createServer((inbound) => {
    taken += 1;
    const outbound = connect(port, '127.0.0.1');
    for (const socket of [inbound, outbound]) socket.on('error', () => {});
    inbound.pipe(outbound);
    outbound.pipe(inbound);
    inbound.once('close', () => outbound.destroy());
    outbound.once('close', () => inbound.destroy());
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  return { server, port: (server.address() as { port: number }).port, taken: () => taken };
}

/** The host's half, directly to `server`. */
async function handshakeWith(server: Server, token: Buffer): Promise<boolean> {
  const client = connect((server.address() as { port: number }).port, '127.0.0.1');
  try {
    await new Promise<void>((done) => client.once('connect', done));
    return await proveAsHost(client, token, 1_000);
  } finally {
    client.destroy();
  }
}

async function handshake(relayToken: Buffer, hostToken: Buffer): Promise<{ relay: boolean; host: boolean }> {
  let relay: Promise<boolean> = Promise.resolve(false);
  const { server, client } = await pair((socket) => {
    relay = proveAsRelay(socket, relayToken, 1_000).then((ok) => {
      if (!ok) socket.destroy();
      return ok;
    });
  });
  try {
    const host = await proveAsHost(client, hostToken, 1_000);
    return { relay: await relay, host };
  } finally {
    client.destroy();
    server.close();
  }
}

describe('the link proof', () => {
  it('passes when both ends hold the token, and the bytes after it pass unchanged', async () => {
    let relaySide: Socket | undefined;
    let relayOk: Promise<boolean> = Promise.resolve(false);
    const { server, client } = await pair((socket) => {
      relaySide = socket;
      relayOk = proveAsRelay(socket, TOKEN, 1_000);
    });
    try {
      assert.equal(await proveAsHost(client, TOKEN, 1_000), true);
      assert.equal(await relayOk, true);
      client.write('from the browser');
      assert.equal((await readExactly(relaySide as Socket, 16, 1_000))?.toString(), 'from the browser');
    } finally {
      client.destroy();
      server.close();
    }
  });

  it('fails on both ends when either lacks the token', async () => {
    assert.deepEqual(await handshake(TOKEN, OTHER), { relay: false, host: false });
    assert.deepEqual(await handshake(OTHER, TOKEN), { relay: false, host: false });
  });

  it("forwards nothing of the browser's to a listener that cannot prove itself", async () => {
    // A stranger on the port: it sends a hello, then reads what the host sends and answers garbage.
    const seen: Buffer[] = [];
    const { server, client } = await pair((socket) => {
      socket.write(Buffer.concat([LINK_MAGIC, randomBytes(32)]));
      socket.on('data', (chunk: Buffer) => {
        seen.push(chunk);
        socket.write(randomBytes(32));
      });
    });
    try {
      assert.equal(await proveAsHost(client, TOKEN, 1_000), false);
      // Only the host's own handshake went out: its magic, its nonce and its proof, 68 bytes.
      assert.equal(Buffer.concat(seen).length, 68);
    } finally {
      client.destroy();
      server.close();
    }
  });

  it('gives a client that cannot prove itself no proof of the relay', async () => {
    let relayOk: Promise<boolean> = Promise.resolve(true);
    const { server, client } = await pair((socket) => {
      relayOk = proveAsRelay(socket, TOKEN, 1_000);
    });
    try {
      const hello = await readExactly(client, 36, 1_000);
      assert.ok(hello);
      const received: Buffer[] = [];
      client.on('data', (chunk: Buffer) => received.push(chunk));
      client.write(Buffer.concat([LINK_MAGIC, randomBytes(32), randomBytes(32)]));
      assert.equal(await relayOk, false);
      await new Promise((done) => setTimeout(done, 50));
      assert.equal(Buffer.concat(received).length, 0);
    } finally {
      client.destroy();
      server.close();
    }
  });

  it("is never the relay's /proof answer, nor the other side's proof, nor a proof for another connection", () => {
    const relayNonce = randomBytes(32);
    const hostNonce = randomBytes(32);
    const ends = { host: 50_001, relay: 50_002 };
    const host = linkProof(TOKEN, 'host', relayNonce, hostNonce, ends);
    const relay = linkProof(TOKEN, 'relay', relayNonce, hostNonce, ends);
    assert.notDeepEqual(host, relay);
    const bare = Buffer.from(proofOf(TOKEN, Buffer.concat([relayNonce, hostNonce]).toString('hex')), 'hex');
    assert.notDeepEqual(host, bare);
    assert.notDeepEqual(relay, bare);
    for (const other of [
      { host: 50_003, relay: 50_002 },
      { host: 50_001, relay: 50_003 },
      { host: 50_002, relay: 50_001 },
    ]) {
      assert.notDeepEqual(linkProof(TOKEN, 'host', relayNonce, hostNonce, other), host, JSON.stringify(other));
      assert.notDeepEqual(linkProof(TOKEN, 'relay', relayNonce, hostNonce, other), relay, JSON.stringify(other));
    }
  });

  it('reads the same ends on both sides of one connection', async () => {
    let relaySide: Socket | undefined;
    const { server, client } = await pair((socket) => {
      relaySide = socket;
    });
    try {
      await until(() => relaySide, 'the connection on the server');
      const host = endsOf(client, 'host');
      assert.ok(host !== undefined);
      assert.deepEqual(endsOf(relaySide as Socket, 'relay'), host);
      assert.equal(host.relay, (server.address() as { port: number }).port);
    } finally {
      client.destroy();
      server.close();
    }
  });

  it('fails on both ends through a program in the middle that passes every byte on, and lets no frame through', async () => {
    const results: boolean[] = [];
    const leaked: Buffer[] = [];
    const relay = createServer((socket) => {
      socket.on('error', () => {});
      void proveAsRelay(socket, TOKEN, 1_000).then((ok) => {
        results.push(ok);
        if (!ok) socket.destroy();
        else {
          socket.on('data', (chunk: Buffer) => leaked.push(chunk));
          socket.resume();
        }
      });
    });
    await new Promise<void>((done) => relay.listen(0, '127.0.0.1', done));
    const bridge = await bridgeTo((relay.address() as { port: number }).port);
    const client = connect(bridge.port, '127.0.0.1');
    client.on('error', () => {});
    try {
      await new Promise<void>((done) => client.once('connect', done));
      assert.equal(await proveAsHost(client, TOKEN, 1_000), false, 'the host does not take the relay through it');
      await until(() => results.length > 0, 'the relay to decide');
      assert.deepEqual(results, [false], 'the relay does not take the host through it');
      if (!client.destroyed) client.write(hello());
      await new Promise((done) => setTimeout(done, 50));
      assert.equal(Buffer.concat(leaked).length, 0, 'no frame reaches the relay');
      // The same relay, reached directly: both proofs pass.
      assert.deepEqual(await handshakeWith(relay, TOKEN), true);
      assert.deepEqual(results, [false, true]);
    } finally {
      client.destroy();
      bridge.server.close();
      relay.close();
    }
  });

  it('gives up when the other end says nothing', async () => {
    const { server, client } = await pair(() => {});
    try {
      assert.equal(await proveAsHost(client, TOKEN, 100), false);
    } finally {
      client.destroy();
      server.close();
    }
  });
});

/** A relay config on the TCP link, in a temporary folder, on a free agents' port. */
async function tcpConfig(token: Buffer = TOKEN): Promise<Config> {
  const home = mkdtempSync(join(tmpdir(), 'tabrika-'));
  return { home, socketPath: join(home, 'relay.sock'), link: 'tcp', port: await freePort(), token };
}

const INSTALL = 'A'.repeat(22);

/** What a browser's extension says first, as a frame. */
const hello = (browser = 'Google Chrome'): Buffer =>
  encodeFrame({
    event: 'hello',
    browser,
    userAgent: 'Mozilla/5.0 Chrome/150.0.7000.1',
    version: VERSION,
    install: INSTALL,
  });

/** The frames the socket brings, as they come. */
function framesOf(socket: Socket): unknown[] {
  const reader = new FrameReader();
  const frames: unknown[] = [];
  socket.on('data', (chunk: Buffer) => frames.push(...reader.push(chunk)));
  socket.resume();
  return frames;
}

describe('the extension link over TCP', () => {
  it('saves its port whole, and a host that holds the token passes frames both ways once both have proved it', async () => {
    const config = await tcpConfig();
    const relay = new Relay(config, { quietMs: 0, osCheck: NO_OS_CHECK });
    const stop = new AbortController();
    let host: Socket | undefined;
    try {
      await relay.listen();
      const port = savedLinkPort(config.home);
      assert.ok(port !== undefined && port !== config.port, 'a port of its own, saved');
      assert.match(readFileSync(linkPortPath(config.home), 'utf8'), /^[0-9]+\n$/);
      const files = readdirSync(config.home);
      assert.deepEqual(
        files.filter((file) => file.startsWith('link-port.') || file === 'relay.sock'),
        [],
        'no draft left beside it, and no socket file',
      );
      host = await hostLink(config, { retryMs: 20, proofMs: 1_000, signal: stop.signal });
      assert.ok(host, 'the host is linked');
      const frames = framesOf(host);
      host.write(hello());
      await until(() => relay.browserNames().includes('Google Chrome'), 'the browser on the relay');
      // The relay answers a hello with the profile's pairings: a frame the other way.
      const [first] = await until(() => (frames.length > 0 ? frames : undefined), 'a frame from the relay');
      assert.equal((first as { op?: string }).op, 'pairings');
    } finally {
      stop.abort();
      host?.destroy();
      await relay.close();
      rmSync(config.home, { recursive: true, force: true });
    }
  });

  it('reads no frame from a client that cannot prove it holds the token, and tells it nothing past its hello', async () => {
    const config = await tcpConfig();
    const relay = new Relay(config, { quietMs: 0, osCheck: NO_OS_CHECK });
    try {
      await relay.listen();
      for (const lie of ['random', 'the /proof answer'] as const) {
        const client = connect(savedLinkPort(config.home) ?? 0, '127.0.0.1');
        client.on('error', () => {});
        const relayHello = await readExactly(client, 36, 1_000);
        assert.ok(relayHello);
        const relayNonce = relayHello.subarray(4);
        const hostNonce = randomBytes(32);
        // The relay's `/proof` answer signs any nonce it is given: never a link proof, whatever is asked of it.
        const proof =
          lie === 'random'
            ? randomBytes(32)
            : Buffer.from(proofOf(TOKEN, Buffer.concat([relayNonce, hostNonce]).toString('hex')), 'hex');
        const after: Buffer[] = [];
        client.on('data', (chunk: Buffer) => after.push(chunk));
        client.resume();
        const ended = new Promise((done) => client.once('close', done));
        client.write(Buffer.concat([LINK_MAGIC, hostNonce, proof, hello('Squatter')]));
        await ended;
        assert.equal(Buffer.concat(after).length, 0, `${lie}: no proof of the relay, nothing else`);
      }
      assert.deepEqual(relay.browserNames(), []);
    } finally {
      await relay.close();
      rmSync(config.home, { recursive: true, force: true });
    }
  });

  it("gives the browser's bytes to no listener that cannot prove itself, says so once, and finds the relay that comes", async () => {
    const config = await tcpConfig();
    // A program that took a port and answers like a relay without the token.
    const seen: Buffer[][] = [];
    const squatter = createServer((socket) => {
      const got: Buffer[] = [];
      seen.push(got);
      socket.on('error', () => {});
      socket.write(Buffer.concat([LINK_MAGIC, randomBytes(32)]));
      socket.on('data', (chunk: Buffer) => {
        got.push(chunk);
        socket.write(randomBytes(32));
      });
    });
    await new Promise<void>((done) => squatter.listen(0, '127.0.0.1', done));
    await writeLinkPort(config.home, (squatter.address() as { port: number }).port);
    const said: string[] = [];
    const stop = new AbortController();
    const relay = new Relay(config, { quietMs: 0, osCheck: NO_OS_CHECK });
    let host: Socket | undefined;
    try {
      const linked = hostLink(config, {
        retryMs: 20,
        proofMs: 500,
        say: (line) => said.push(line),
        signal: stop.signal,
      });
      await until(() => seen.length >= 3, 'three tries at the squatter', 5_000);
      for (const got of seen.slice(0, 2)) assert.equal(Buffer.concat(got).length, 68, "the host's own proof alone");
      assert.equal(said.length, 1, 'said once for that port');
      assert.match(said[0] ?? '', /^tabrika: the program on 127\.0\.0\.1:\d+ did not prove it is Tabrika's relay$/);
      // The relay starts: it saves its own port, and the host, trying again, reaches it.
      await relay.listen();
      host = await linked;
      assert.ok(host);
      host.write(hello());
      await until(() => relay.browserNames().includes('Google Chrome'), 'the browser on the relay', 3_000);
    } finally {
      stop.abort();
      host?.destroy();
      squatter.close();
      await relay.close();
      rmSync(config.home, { recursive: true, force: true });
    }
  });

  it('links no host through a program on a stale link port that passes every byte on to the relay', async () => {
    const config = await tcpConfig();
    const relay = new Relay(config, { quietMs: 0, osCheck: NO_OS_CHECK });
    const said: string[] = [];
    const stop = new AbortController();
    let bridge: Awaited<ReturnType<typeof bridgeTo>> | undefined;
    let host: Socket | undefined;
    try {
      await relay.listen();
      const port = savedLinkPort(config.home);
      assert.ok(port !== undefined);
      // The port the host reads is the program's, which passes everything on to the relay's real one.
      bridge = await bridgeTo(port);
      await writeLinkPort(config.home, bridge.port);
      const through = hostLink(config, {
        retryMs: 20,
        proofMs: 500,
        say: (line) => said.push(line),
        signal: stop.signal,
      });
      await until(() => (bridge?.taken() ?? 0) >= 3, 'three tries through the program', 5_000);
      stop.abort();
      assert.equal(await through, undefined, 'never linked through it');
      assert.deepEqual(relay.browserNames(), []);
      assert.equal(said.length, 1);
      // The relay's own port, reached directly: linked.
      await writeLinkPort(config.home, port);
      host = await hostLink(config, { retryMs: 20, proofMs: 1_000, signal: AbortSignal.timeout(5_000) });
      assert.ok(host);
      host.write(hello());
      await until(() => relay.browserNames().includes('Google Chrome'), 'the browser on the relay');
    } finally {
      stop.abort();
      host?.destroy();
      bridge?.server.close();
      await relay.close();
      rmSync(config.home, { recursive: true, force: true });
    }
  });

  it('gives a host that lacks the token nothing: the relay closes it, and it never says it is linked', async () => {
    const config = await tcpConfig();
    const relay = new Relay(config, { quietMs: 0, osCheck: NO_OS_CHECK });
    const stop = new AbortController();
    try {
      await relay.listen();
      const linked = hostLink({ ...config, token: OTHER }, { retryMs: 20, proofMs: 500, signal: stop.signal });
      await new Promise((done) => setTimeout(done, 300));
      stop.abort();
      assert.equal(await linked, undefined);
      assert.deepEqual(relay.browserNames(), []);
    } finally {
      stop.abort();
      await relay.close();
      rmSync(config.home, { recursive: true, force: true });
    }
  });

  it("a second relay waits for the agents' port while the first holds it, then saves its own link port", async () => {
    const config = await tcpConfig();
    const first = new Relay(config, { quietMs: 0, osCheck: NO_OS_CHECK });
    const second = new Relay(config, { quietMs: 0, osCheck: NO_OS_CHECK });
    const stop = new AbortController();
    let host: Socket | undefined;
    try {
      await first.listen();
      const firstPort = savedLinkPort(config.home);
      assert.equal(await bindRetrying(() => second.listen(), { ms: 200, every: 20 }), false, 'gives up while held');
      assert.equal(savedLinkPort(config.home), firstPort, "the first's link port stays");
      const bound = bindRetrying(() => second.listen(), { ms: 5_000, every: 20 });
      await new Promise((done) => setTimeout(done, 100));
      await first.close();
      assert.equal(await bound, true);
      const secondPort = savedLinkPort(config.home);
      assert.ok(secondPort !== undefined && secondPort !== firstPort, 'its own port, saved over the first');
      host = await hostLink(config, { retryMs: 20, proofMs: 1_000, signal: stop.signal });
      assert.equal(host?.remotePort, secondPort);
      assert.ok(!existsSync(`${linkPortPath(config.home)}.${process.pid}.next`));
    } finally {
      stop.abort();
      host?.destroy();
      await first.close();
      await second.close();
      rmSync(config.home, { recursive: true, force: true });
    }
  });
});
