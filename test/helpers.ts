// A relay on a temporary folder and a free port, a fake extension on its socket, and a CDP client for agents.
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, connect as netConnect, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WebSocket } from 'ws';
import type { Command, Event, Operation, Request, SavedFile, Target } from '../extension/src/protocol.ts';
import type { Config } from '../src/relay/config.ts';
import { encodeFrame, FrameReader } from '../src/relay/frames.ts';
import { Relay, type RelayOptions } from '../src/relay/relay.ts';
import { VERSION } from '../src/version/version.ts';

export const TOKEN = 'a'.repeat(64);
export const AUTH = { authorization: `Bearer ${TOKEN}` };

export async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  await new Promise((resolve) => server.close(resolve));
  if (address === null || typeof address === 'string') throw new Error('no port');
  return address.port;
}

export interface TestRelay {
  relay: Relay;
  config: Config;
  url(path: string): string;
  stop(): Promise<void>;
}

export async function startRelay(options: RelayOptions = {}): Promise<TestRelay> {
  const home = mkdtempSync(join(tmpdir(), 'tabrika-'));
  const config: Config = {
    home,
    socketPath: join(home, 'relay.sock'),
    port: await freePort(),
    token: Buffer.from(TOKEN),
  };
  const relay = new Relay(config, { quietMs: 0, ...options });
  await relay.listen();
  return {
    relay,
    config,
    url: (path) => `ws://127.0.0.1:${config.port}${path}`,
    async stop() {
      await relay.close();
      rmSync(home, { recursive: true, force: true });
    },
  };
}

/** Waits until `check` holds, or fails after `ms` (a second by default). */
export async function until<T>(
  check: () => T | undefined | Promise<T | undefined>,
  what: string,
  ms = 1000,
): Promise<T> {
  for (let tries = 0; tries < ms / 10; tries++) {
    const value = await check();
    if (value !== undefined && value !== false) return value;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`timed out waiting for ${what}`);
}

/** Stands in for the browser extension: a few tabs, and a record of every request the relay sends. */
export class FakeExtension {
  readonly requests: Request[] = [];
  readonly tabs = new Map<number, Target>();
  /** What it answers a request to reload: an early 0.2.0 build that does not know the request answers nothing. */
  reloadAnswer: unknown = true;
  /** Answers to commands by method; anything else answers `{}`. A string is a chrome.debugger error. */
  readonly answers = new Map<string, unknown>();
  /** The files the browser saved, by the address downloaded. */
  readonly saved = new Map<string, SavedFile>();
  /** Operations that fail, with this error. */
  readonly failures = new Map<Operation, string>();
  /** Operations whose answers wait until the test lets them go. */
  private readonly held = new Map<Operation, Promise<void>>();
  /** The local agent names the person allowed in this profile, as the extension keeps them, each with its `all`. */
  readonly localAllowed = new Map<string, { all: boolean }>();
  /** What the person clicks when a local agent's page asks them: Allow (true), Refuse (false), or nothing yet
   * (undefined: the ask waits for `answerLocal`). Allow by default, so that tests about something else connect. */
  localAnswer: boolean | undefined = true;
  /** Each time the person was asked about a local agent (an allowed name is not asked again). */
  readonly personAsked: { agent: string; all: boolean }[] = [];
  /** As a 0.11.0 extension does once its rules are set: each pairing with sites in a `pairings` list is held
   * (`grantHeld`). False stands for one that cannot hold them (no site access) or is older than 0.11.0. */
  holdsGrants = true;
  /** The asks waiting for the person's click. */
  private readonly localWaiting: ((allow: boolean) => void)[] = [];
  private readonly socket: Socket;
  private readonly reader = new FrameReader();
  private lastTab = 0;

  private constructor(socket: Socket) {
    this.socket = socket;
    socket.on('data', (chunk: Buffer) => {
      for (const request of this.reader.push(chunk)) void this.handle(request as Request);
    });
  }

  /** An extension of this version by default; `version: ''` stands for one older than 0.2.0, which sent none. */
  static async connect(
    socketPath: string,
    browser = 'Google Chrome',
    version = VERSION,
    profile?: string,
    build?: string,
    install?: string,
  ): Promise<FakeExtension> {
    const socket = netConnect(socketPath);
    await new Promise((resolve) => socket.once('connect', resolve));
    const extension = new FakeExtension(socket);
    const userAgent = 'Mozilla/5.0 Chrome/150.0.7000.1 Safari/537.36';
    extension.send({
      event: 'hello',
      browser,
      userAgent,
      ...(version === '' ? {} : { version }),
      ...(profile === undefined ? {} : { profile }),
      ...(build === undefined ? {} : { build }),
      ...(install === undefined ? {} : { install }),
    });
    return extension;
  }

  addTab(url: string, agent?: string): Target {
    const tabId = ++this.lastTab;
    const target: Target = { targetId: `T${tabId}`, tabId, url, title: url, ...(agent === undefined ? {} : { agent }) };
    this.tabs.set(tabId, target);
    return target;
  }

  send(message: Event | { id: number; result: unknown } | { id: number; error: string }): void {
    this.socket.write(encodeFrame(message));
  }

  event(command: Command): void {
    this.send({ event: 'cdp', ...command });
  }

  sent<O extends Operation>(op: O): Extract<Request, { op: O }>[] {
    return this.requests.filter((request): request is Extract<Request, { op: O }> => request.op === op);
  }

  close(): void {
    this.socket.destroy();
  }

  /** Commands of these CDP methods are never answered, as by a page that does not answer. */
  readonly unanswered = new Set<string>();

  /** Holds the answers to an operation until the returned function is called. */
  hold(op: Operation): () => void {
    let release = () => {};
    this.held.set(op, new Promise((resolve) => (release = resolve)));
    return () => {
      this.held.delete(op);
      release();
    };
  }

  /** The person clicks on every local agent's page that waits: an Allow keeps the name. */
  answerLocal(allow: boolean): void {
    for (const answer of this.localWaiting.splice(0)) answer(allow);
  }

  private async handle(request: Request): Promise<void> {
    this.requests.push(request);
    if (request.op === 'command' && this.unanswered.has(request.method)) return;
    await this.held.get(request.op);
    if (request.op === 'localAsk' && !this.failures.has('localAsk')) {
      this.send({ id: request.id, result: await this.localAsk(request.agent, request.all, request.ask !== false) });
      return;
    }
    this.send({ id: request.id, ...this.perform(request) });
  }

  /** As the extension does: an allowed name (with every tab, when asked) at once, else the person's click; never asked
   * (`ask` false), any other name is a no. */
  private async localAsk(agent: string, all: boolean, ask: boolean): Promise<boolean> {
    const kept = this.localAllowed.get(agent);
    if (kept !== undefined && (!all || kept.all)) return true;
    if (!ask) return false;
    this.personAsked.push({ agent, all });
    const allow = this.localAnswer ?? (await new Promise<boolean>((resolve) => this.localWaiting.push(resolve)));
    if (allow) this.localAllowed.set(agent, { all: all || kept?.all === true });
    return allow;
  }

  private perform(request: Request): { result: unknown } | { error: string } {
    const failure = this.failures.get(request.op);
    if (failure !== undefined) return { error: failure };
    switch (request.op) {
      case 'listTargets':
        return { result: [...this.tabs.values()] };
      case 'openTab': {
        const target = this.addTab(request.url, request.agent);
        this.send({ event: 'tabCreated', target });
        return { result: target };
      }
      case 'closeTab':
        this.tabs.delete(request.tabId);
        this.send({ event: 'tabRemoved', tabId: request.tabId });
        return { result: null };
      case 'attach': {
        const target = this.tabs.get(request.tabId);
        return target ? { result: target } : { error: 'No tab with given id' };
      }
      case 'command': {
        const answer = this.answers.get(request.method) ?? {};
        return typeof answer === 'string' ? { error: answer } : { result: answer };
      }
      case 'detach':
        return { result: null };
      case 'findDownload':
        return { result: this.saved.get(request.url) ?? null };
      case 'reload':
        return { result: this.reloadAnswer };
      case 'pairings':
        if (this.holdsGrants) {
          for (const item of request.list) if (item.sites !== undefined) this.send({ event: 'grantHeld', id: item.id });
        }
        return { result: null };
      case 'pairPrompt':
      case 'closeTabs':
        return { result: null };
      case 'localAsk':
        return { result: false }; // answered in `handle`
    }
  }
}

type CdpReply = { id: number; result?: Record<string, unknown>; error?: { code: number; message: string } };
type CdpEvent = { method: string; sessionId?: string; params: Record<string, unknown> };

/** An agent: a CDP client on the relay's WebSocket. */
export class AgentClient {
  readonly events: CdpEvent[] = [];
  readonly ws: WebSocket;
  private readonly replies = new Map<number, (reply: CdpReply) => void>();
  private lastId = 0;

  private constructor(ws: WebSocket) {
    this.ws = ws;
    ws.on('message', (data) => {
      const message = JSON.parse(data.toString()) as CdpReply | CdpEvent;
      if ('id' in message) this.replies.get(message.id)?.(message);
      else this.events.push(message);
    });
  }

  static async connect(url: string, headers: Record<string, string> = AUTH): Promise<AgentClient> {
    const ws = new WebSocket(url, { headers });
    await new Promise((resolve, reject) => ws.once('open', resolve).once('error', reject));
    return new AgentClient(ws);
  }

  call(method: string, params: Record<string, unknown> = {}, sessionId?: string): Promise<CdpReply> {
    const id = ++this.lastId;
    this.ws.send(JSON.stringify({ id, method, params, ...(sessionId === undefined ? {} : { sessionId }) }));
    return new Promise((resolve) => this.replies.set(id, resolve));
  }

  /** The result of a command that must succeed. */
  async run(method: string, params: Record<string, unknown> = {}, sessionId?: string) {
    const reply = await this.call(method, params, sessionId);
    if (reply.error) throw new Error(`${method}: ${reply.error.message}`);
    return reply.result ?? {};
  }

  async attach(targetId: string): Promise<string> {
    const { sessionId } = await this.run('Target.attachToTarget', { targetId, flatten: true });
    if (typeof sessionId !== 'string') throw new Error('no session id');
    return sessionId;
  }

  close(): void {
    this.ws.close();
  }
}

/** The status code the relay answers a WebSocket upgrade with, when it refuses it. */
export function refusal(url: string, headers: Record<string, string> = AUTH): Promise<number> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, { headers });
    ws.once('open', () => {
      ws.close();
      reject(new Error('the relay accepted it'));
    });
    ws.once('unexpected-response', (_req, res) => {
      resolve(res.statusCode ?? 0);
      ws.terminate();
    });
    ws.once('error', () => {});
  });
}
