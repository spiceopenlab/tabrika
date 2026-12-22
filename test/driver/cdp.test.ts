// The driver's CDP client (src/driver/cdp.ts) against a small server of the test's own: commands answered by id, in
// any order; errors with the method that got them; a command with no answer in its time, after which the connection
// runs the next; each session's events kept apart; the one close, which fails what still waits; and a handshake
// refused, as the relay refuses one, with its status and words.
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, describe, it } from 'node:test';
import { type WebSocket, WebSocketServer } from 'ws';
import { Cdp, CdpClosed, CdpError, CdpTimeout, ConnectError } from '../../src/driver/cdp.ts';
import { freePort } from '../helpers.ts';

type Message = { id: number; method: string; params: Record<string, unknown>; sessionId?: string };

describe('the CDP client', () => {
  let server: Server;
  let wss: WebSocketServer;
  let port: number;
  const sockets: WebSocket[] = [];
  const heard: { headers: Record<string, unknown>; url: string }[] = [];

  before(async () => {
    server = createServer();
    wss = new WebSocketServer({ noServer: true });
    server.on('upgrade', (req, socket, head) => {
      if (req.url === '/refused') {
        socket.end('HTTP/1.1 403 Forbidden\r\n\r\ntabrika: the person did not allow it\n');
        return;
      }
      heard.push({ headers: req.headers, url: req.url ?? '' });
      wss.handleUpgrade(req, socket, head, (ws) => {
        sockets.push(ws);
        ws.on('message', (data) => {
          const message = JSON.parse(data.toString()) as Message;
          const session = message.sessionId === undefined ? {} : { sessionId: message.sessionId };
          if (message.method === 'Slow.echo') {
            setTimeout(() => ws.send(JSON.stringify({ id: message.id, ...session, result: message.params })), 50);
          } else if (message.method === 'Bad.method') {
            ws.send(JSON.stringify({ id: message.id, error: { code: -32601, message: "'Bad.method' wasn't found" } }));
          } else if (message.method === 'Never.answered') {
            // no answer
          } else if (message.method === 'Late.answer') {
            setTimeout(() => ws.send(JSON.stringify({ id: message.id, result: { late: true } })), 150);
          } else if (message.method === 'Events.send') {
            for (const sessionId of ['A', 'B']) {
              ws.send(JSON.stringify({ method: 'Page.loadEventFired', sessionId, params: { from: sessionId } }));
            }
            ws.send(JSON.stringify({ method: 'Target.targetCreated', params: { browser: true } }));
            ws.send(JSON.stringify({ id: message.id, result: {} }));
          } else ws.send(JSON.stringify({ id: message.id, ...session, result: { echo: message.params } }));
        });
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    port = (server.address() as AddressInfo).port;
  });

  after(async () => {
    for (const socket of sockets) socket.terminate();
    wss.close();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });

  it('sends its headers on the handshake alone, and answers each command by its id, in any order', async () => {
    const cdp = await Cdp.connect(`ws://127.0.0.1:${port}/devtools/browser/drv-1`, { authorization: 'Bearer x' });
    try {
      assert.equal(heard.at(-1)?.headers.authorization, 'Bearer x');
      assert.equal(heard.at(-1)?.url, '/devtools/browser/drv-1');
      const slow = cdp.send('Slow.echo', { n: 1 }, 'S1');
      const quick = cdp.send('Quick.echo', { n: 2 });
      assert.deepEqual(await quick, { echo: { n: 2 } });
      assert.deepEqual(await slow, { n: 1 });
    } finally {
      cdp.close();
    }
  });

  it('rejects with the browser’s error and the method that got it, and with no answer in the time given', async () => {
    const cdp = await Cdp.connect(`ws://127.0.0.1:${port}/`);
    try {
      const error = await cdp.send('Bad.method').catch((reason: unknown) => reason);
      assert.ok(error instanceof CdpError);
      assert.equal(error.message, "'Bad.method' wasn't found");
      assert.equal(error.method, 'Bad.method');
      assert.equal(error.code, -32601);
      const late = await cdp.send('Never.answered', {}, undefined, 50).catch((reason: unknown) => reason);
      assert.ok(late instanceof CdpTimeout);
      assert.match(late.message, /Never\.answered got no answer in 0\.1 s/);
      assert.equal(late.method, 'Never.answered');
    } finally {
      cdp.close();
    }
  });

  it('stays open after a command with no answer in its time, drops the answer that comes later, and runs the next', async () => {
    const cdp = await Cdp.connect(`ws://127.0.0.1:${port}/`);
    try {
      const late = await cdp.send('Late.answer', {}, undefined, 50).catch((reason: unknown) => reason);
      assert.ok(late instanceof CdpTimeout);
      // the answer comes after the command gave up, and is dropped
      await new Promise((done) => setTimeout(done, 200));
      assert.ok(cdp.open);
      assert.deepEqual(await cdp.send('Quick.echo', { n: 3 }, undefined, 1000), { echo: { n: 3 } });
      assert.deepEqual(await cdp.send('Late.answer', {}, undefined, 1000), { late: true });
    } finally {
      cdp.close();
    }
  });

  it('keeps each session’s events apart from the browser’s and from each other', async () => {
    const cdp = await Cdp.connect(`ws://127.0.0.1:${port}/`);
    try {
      const all: string[] = [];
      const stop = cdp.onEvent(({ method, sessionId }) => all.push(`${sessionId ?? 'browser'} ${method}`));
      const ofB = cdp.next('Page.loadEventFired', 'B', 2000);
      const ofBrowser = cdp.next('Target.targetCreated', undefined, 2000);
      const none = cdp.next('Page.loadEventFired', 'C', 100);
      await cdp.send('Events.send');
      assert.deepEqual(await ofB, { from: 'B' });
      assert.deepEqual(await ofBrowser, { browser: true });
      assert.equal(await none, undefined);
      stop();
      assert.deepEqual(all, ['A Page.loadEventFired', 'B Page.loadEventFired', 'browser Target.targetCreated']);
    } finally {
      cdp.close();
    }
  });

  it('closes once: what still waits fails as a closed connection, and nothing more is sent', async () => {
    const cdp = await Cdp.connect(`ws://127.0.0.1:${port}/`);
    const waiting = cdp.send('Never.answered').catch((reason: unknown) => reason);
    const event = cdp.next('Page.loadEventFired', 'A', 5000);
    sockets.at(-1)?.close(1011, 'the browser left');
    assert.ok((await waiting) instanceof CdpClosed);
    assert.equal(((await waiting) as Error).message, 'CDP connection closed');
    assert.match(await cdp.closed, /the browser left/);
    assert.equal(await event, undefined);
    assert.equal(cdp.open, false);
    assert.ok((await cdp.send('Quick.echo').catch((reason: unknown) => reason)) instanceof CdpClosed);
  });

  it('says how a handshake was refused: its status, its words, and a port with nothing on it', async () => {
    const refused = await Cdp.connect(`ws://127.0.0.1:${port}/refused`).catch((reason: unknown) => reason);
    assert.ok(refused instanceof ConnectError);
    assert.equal(refused.status, 403);
    assert.equal(refused.statusText, 'Forbidden');
    assert.equal(refused.body, 'tabrika: the person did not allow it');
    const nothing = await Cdp.connect(`ws://127.0.0.1:${await freePort()}/`).catch((reason: unknown) => reason);
    assert.ok(nothing instanceof ConnectError);
    assert.equal(nothing.status, 0);
    assert.equal(nothing.code, 'ECONNREFUSED');
  });
});
