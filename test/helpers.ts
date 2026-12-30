// A relay on a temporary folder and a free port, a fake extension on its socket, and a CDP client for agents; and, for
// the key proof (0.12.0), an agent's own folder, the browser profile's key the fake extension holds, and a fake key
// signer; and, for the check at Allow (0.13.1), a fake of the computer's own check. Every key here is made for the test,
// in memory or in a temporary folder: never the person's; and no test runs the computer's real check.
import assert from 'node:assert/strict';
import { generateKeyPairSync, type KeyObject, sign } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { createServer, connect as netConnect, type Server, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Duplex } from 'node:stream';
import type { TLSSocket } from 'node:tls';
import { isDeepStrictEqual } from 'node:util';
import { WebSocket } from 'ws';
import type {
  Asker,
  Command,
  Event,
  KeyVerdict,
  Operation,
  Operations,
  PairGrant,
  Request,
  SavedFile,
  SignedKey,
  Site,
  Target,
} from '../extension/src/protocol.ts';
import type { Env } from '../src/platform/system.ts';
import type { Config } from '../src/relay/config.ts';
import { encodeFrame, FrameReader } from '../src/relay/frames.ts';
import {
  AGENT_ALPN,
  type AgentSigner,
  fingerprintOf,
  type Role,
  signedText,
  verifyProof,
} from '../src/relay/key-proof.ts';
import { availableHelper, type OsRun, type Ran, TEXT_VARIABLE } from '../src/relay/os-check.ts';
import { Relay, type RelayOptions } from '../src/relay/relay.ts';
import {
  agentConnection,
  linkBrowserSeat,
  linkKey,
  randomId,
  randomSecret,
  seatHash,
  tlsClient,
  tlsServer,
} from '../src/relay/remote.ts';
import { VERSION } from '../src/version/version.ts';
import type { MemoryMeetingPoint } from './meeting-point.ts';

export const TOKEN = 'a'.repeat(64);

/** The folders `agentHome` made, removed by `removeAgentHomes`. */
const agentHomes: string[] = [];

/** A new folder that stands for an agent's $TABRIKA_HOME, on its own computer: never the real one. */
export function agentHome(): string {
  const home = mkdtempSync(join(tmpdir(), 'tabrika-agent-'));
  agentHomes.push(home);
  return home;
}

/** Removes every folder `agentHome` made. */
export function removeAgentHomes(): void {
  for (const home of agentHomes.splice(0)) rmSync(home, { recursive: true, force: true });
}

/** A new ECDSA P-256 key pair, and its public key as SPKI DER, base64url. */
export function testKey(): { privateKey: KeyObject; key: string; fingerprint: string } {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const key = publicKey.export({ type: 'spki', format: 'der' }).toString('base64url');
  return { privateKey, key, fingerprint: fingerprintOf(key) };
}

/** An agent signer holding a test key, as the key file does. */
export function testSigner(key = testKey()): AgentSigner & { key: string; fingerprint: string } {
  return {
    key: key.key,
    fingerprint: key.fingerprint,
    sign: async (value) => signAs(key.privateKey, key.key, 'agent', value),
  };
}

/** Two byte streams back to back, like the two sockets of one connection. */
export function streamPair(): [Duplex, Duplex] {
  const ends: Duplex[] = [];
  for (let at = 0; at < 2; at++) {
    ends.push(
      new Duplex({
        read() {},
        write(chunk, _encoding, done) {
          const other = ends[1 - at];
          setImmediate(() => other?.push(chunk));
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

/** One TLS-PSK connection, the agent's end and the relay's, with the key proof's ALPN offered (and picked when
 * `keys`), as a remote pairing's first connection runs it; `alpn` null: an agent older than 0.12.0, which offers none. */
export async function tlsPair(
  keys = true,
  alpn: readonly string[] | null = AGENT_ALPN,
): Promise<{ agent: TLSSocket; relay: TLSSocket }> {
  const psk = Buffer.alloc(32, 7);
  const [agentSide, relaySide] = streamPair();
  const [agent, relay] = await Promise.all([
    tlsClient(agentSide, 'link', psk, alpn ?? undefined),
    tlsServer(
      relaySide,
      () => psk,
      () => keys,
    ).then(({ socket }) => socket),
  ]);
  return { agent, relay };
}

/** A remote link an agent made (its room at the meeting point), opened in `extension`'s tab: its pages, and the
 * agent's first connection with the link's key, offering `alpn` (none: an agent older than 0.12.0). */
export async function openLink(
  meetingPoint: MemoryMeetingPoint,
  extension: FakeExtension,
  options: { agent?: string; forMs?: number; sites?: string; tabId?: number } = {},
) {
  const { agent = 'my-agent', forMs = 8 * 3_600_000, sites = 'r:example.com', tabId = 7 } = options;
  const id = randomId();
  const code = randomSecret();
  const agentSeat = randomSecret();
  await meetingPoint.create(id, seatHash(agentSeat), seatHash(linkBrowserSeat(code)));
  extension.send({ event: 'pairOpened', tabId, id, code, remote: { agent, forMs, host: meetingPoint.host, sites } });
  const pages = () => extension.sent('pairPrompt').filter((request) => request.link === id);
  const page = (state: string, ms = 3000) =>
    until(() => pages().find((request) => request.state === state), `the ${state} page`, ms);
  const connect = (alpn?: readonly string[], ms = 3000) =>
    until(
      () =>
        agentConnection(meetingPoint, id, agentSeat, 'link', linkKey(code, agent, forMs, sites), alpn).catch(
          () => undefined,
        ),
      'the first handshake',
      ms,
    );
  /** Whether the room is gone: the agent's seat opens nothing (404). */
  const roomGone = () =>
    agentConnection(meetingPoint, id, agentSeat, 'link', linkKey(code, agent, forMs, sites)).then(
      (socket) => {
        socket.destroy();
        return false;
      },
      (error: unknown) => (error as { status?: number }).status === 404,
    );
  return { id, code, agent, agentSeat, pages, page, connect, roomGone };
}

/** A signature by `privateKey` over `tabrika-keys/1` ‖ `role` ‖ the value, as the key proof makes it. */
export function signAs(privateKey: KeyObject, key: string, role: Role, value: Buffer): SignedKey {
  const sig = sign('sha256', signedText(role, value), { key: privateKey, dsaEncoding: 'ieee-p1363' });
  return { key, sig: sig.toString('base64url') };
}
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

/** The computer's check at Allow of a test relay unless it says otherwise: a system with none, whose helpers never run
 * (os-check.ts asks nothing on Linux), so no test reaches the computer's real check. */
export const NO_OS_CHECK: NonNullable<RelayOptions['osCheck']> = {
  platform: 'linux',
  run: async () => {
    throw new Error('a test ran the computer check');
  },
};

/** The computer's check at Allow for a test (src/relay/os-check.ts): a fake `run` that records each helper the relay
 * runs and answers as the test says, standing in for osascript on macOS (by default) or PowerShell on Windows. Never
 * the real helper: no test puts a Touch ID or Windows Hello prompt in front of the person. */
export class FakeVerifier {
  /** Each helper run: its program, arguments, environment, time limit, and what stops it. */
  readonly calls: { file: string; args: string[]; env: Env; timeoutMs: number; signal?: AbortSignal }[] = [];
  /** What the computer says when asked whether it can ask: yes, no (its own "cannot"), or a helper that fails. */
  available: 'yes' | 'no' | 'fail' = 'yes';
  /** The person's answer to a prompt: yes, no, nothing until the helper's time limit (`silent`, as the runner reports a
   * helper it stopped), or a helper that fails. */
  answer: 'yes' | 'no' | 'silent' | 'fail' = 'yes';
  readonly platform: NodeJS.Platform;
  private held: Promise<void> | undefined;

  constructor(platform: NodeJS.Platform = 'darwin') {
    this.platform = platform;
  }

  /** What a relay takes as its check at Allow. */
  get options(): NonNullable<RelayOptions['osCheck']> {
    return { platform: this.platform, run: this.run, env: { SystemRoot: 'C:\\Windows' } };
  }

  /** Holds every prompt's answer until the returned function is called. */
  hold(): () => void {
    let release = () => {};
    this.held = new Promise((resolve) => (release = resolve));
    return () => {
      this.held = undefined;
      release();
    };
  }

  readonly run: OsRun = async (file, args, options) => {
    const { signal } = options;
    this.calls.push({
      file,
      args: [...args],
      env: options.env,
      timeoutMs: options.timeoutMs,
      ...(signal === undefined ? {} : { signal }),
    });
    if (isDeepStrictEqual([...args], availableHelper(this.platform, options.env)?.args)) return this.availability();
    // a held prompt ends when it is stopped, as the real runner kills its helper: no answer
    const stopped = new Promise<'stopped'>((resolve) => {
      if (signal?.aborted === true) resolve('stopped');
      signal?.addEventListener('abort', () => resolve('stopped'), { once: true });
    });
    if ((await Promise.race([this.held, stopped])) === 'stopped' || signal?.aborted === true)
      return { code: null, stdout: '' };
    return this.reply();
  };

  /** The calls that asked the person, as opposed to whether the computer can ask. */
  prompts(): { file: string; args: string[]; env: Env; timeoutMs: number; signal?: AbortSignal }[] {
    return this.calls.filter(({ args, env }) => !isDeepStrictEqual(args, availableHelper(this.platform, env)?.args));
  }

  /** The words of each prompt, in order: the last argument on macOS, the environment's on Windows. */
  asks(): string[] {
    return this.prompts().map(({ args, env }) =>
      this.platform === 'win32' ? (env[TEXT_VARIABLE] ?? '') : (args.at(-1) ?? ''),
    );
  }

  private availability(): Ran {
    if (this.available === 'fail') return { code: 1, stdout: '' };
    const mac = this.platform !== 'win32';
    if (this.available === 'yes') return { code: 0, stdout: mac ? 'available\n' : 'Available' };
    return { code: 0, stdout: mac ? 'unavailable\n' : 'NotConfiguredForUser' };
  }

  private reply(): Ran {
    const mac = this.platform !== 'win32';
    switch (this.answer) {
      case 'yes':
        return { code: 0, stdout: mac ? 'yes\n' : 'Verified' };
      case 'no':
        return { code: 0, stdout: mac ? 'no\n' : 'Canceled' };
      case 'silent':
        return { code: null, stdout: '' };
      case 'fail':
        return { code: 1, stdout: '' };
    }
  }
}

export async function startRelay(options: RelayOptions = {}): Promise<TestRelay> {
  const home = mkdtempSync(join(tmpdir(), 'tabrika-'));
  const config: Config = {
    home,
    socketPath: join(home, 'relay.sock'),
    port: await freePort(),
    token: Buffer.from(TOKEN),
  };
  const relay = new Relay(config, { quietMs: 0, osCheck: NO_OS_CHECK, ...options });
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

/** Waits until `check` holds, or fails after `ms`: long by default, as a computer that runs many test
 * files at once is slow, and a check that holds waits no longer for it. */
export async function until<T>(
  check: () => T | undefined | Promise<T | undefined>,
  what: string,
  ms = 10_000,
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
  /** Answers to commands by method; anything else answers `{}`. A string is a chrome.debugger error. A page is a site's
   * unless a test says otherwise. */
  readonly answers = new Map<string, unknown>([
    ['Page.getFrameTree', { frameTree: { frame: { id: 'F', securityOrigin: 'https://example.com' } } }],
  ]);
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
  readonly personAsked: { agent: string; all: boolean; asker?: Asker }[] = [];
  /** The tools and folders the person allowed (0.28.0), each as its two parts in one text. */
  readonly askersAllowed = new Set<string>();
  /** As a 0.11.0 extension does once its rules are set: each pairing with sites in a `pairings` list is held
   * (`grantHeld`). False stands for one that cannot hold them (no site access) or is older than 0.11.0. */
  holdsGrants = true;
  /** What it answers a site permission change (0.18.0): nothing refused by default; undefined stands for an extension
   * older than 0.18.0, whose reply holds no result. */
  permissionAnswer: { refused?: string } | undefined = {};
  /** As a 0.12.0 extension: this profile's key, and the agent keys the person saved, by fingerprint. */
  readonly browserKey = testKey();
  readonly savedAgents = new Map<string, { name: string; since: string }>();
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
    // a linked socket comes paused from its proofs (link-proof.ts `readExactly`), and a listener alone does not let a
    // paused socket flow: as the native host pipes it (src/host/main.ts), the extension reads it
    socket.resume();
  }

  /** An extension of this version by default; `version: ''` stands for one older than 0.2.0, which sent none. A socket
   * already linked (Windows' loopback link, after its proof) stands for the relay's socket path. `more`: what else its
   * hello says, as a copy from the store does. */
  static async connect(
    socketPath: string | Socket,
    browser = 'Google Chrome',
    version = VERSION,
    profile?: string,
    build?: string,
    install?: string,
    more: Pick<Extract<Event, { event: 'hello' }>, 'protocol' | 'store'> = {},
  ): Promise<FakeExtension> {
    const socket = typeof socketPath === 'string' ? netConnect(socketPath) : socketPath;
    if (typeof socketPath === 'string') await new Promise((resolve) => socket.once('connect', resolve));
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
      ...more,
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

  /** What this browser answers a device that says it holds its invite, and one that asks to be added (0.21.0): neither
   * is taken by default, as with no invite open. */
  takesHello: (request: Operations['deviceHello']['request']) => Promise<unknown> = async () => ({ taken: false });
  takesKnock: (request: Operations['deviceKnock']['request']) => Promise<unknown> = async () => ({ taken: false });
  /** What it answers about a device that was added (0.22.0): it holds none by default (device-side.ts plays one that
   * does). */
  device: (request: DeviceRequest) => Promise<unknown> = async () => {
    throw new Error('tabrika: this profile holds no such device');
  };
  /** Commands of these CDP methods are never answered, as by a page that does not answer. */
  readonly unanswered = new Set<string>();
  /** Answers a request before the stand-ins below do, as a real browser behind the fake extension does
   * (test/driver/rig.ts); undefined leaves the request to them. */
  forward: ((request: Request) => Promise<{ result: unknown } | { error: string } | undefined>) | undefined;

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
    const forwarded = await this.forward?.(request);
    if (forwarded !== undefined) {
      this.send({ id: request.id, ...forwarded });
      return;
    }
    if (request.op === 'localAsk' && !this.failures.has('localAsk')) {
      this.send({ id: request.id, result: await this.localAsk(request) });
      return;
    }
    if (request.op === 'deviceHello' || request.op === 'deviceKnock') {
      const result = request.op === 'deviceHello' ? this.takesHello(request) : this.takesKnock(request);
      this.send({ id: request.id, result: await result });
      return;
    }
    if (isDeviceRequest(request) && !this.failures.has(request.op)) {
      const { id } = request;
      const answer = await this.device(request).then(
        (result) => ({ id, result }),
        (error: unknown) => ({ id, error: error instanceof Error ? error.message : String(error) }),
      );
      this.send(answer);
      return;
    }
    this.send({ id: request.id, ...this.perform(request) });
  }

  /** As the extension does: an allowed name (with every tab, when asked), or an allowed tool and folder, at once, else
   * the person's click, which keeps the one it was about; never asked (`ask` false), any other is a no. The whole rule
   * is the extension's own (test/local-asks.test.ts). */
  private async localAsk({ agent, all, ask, asker }: Operations['localAsk']['request']): Promise<boolean> {
    const kept = this.localAllowed.get(agent);
    if (kept !== undefined && (!all || kept.all)) return true;
    const about = all || asker === undefined ? undefined : `${asker.tool} ${asker.folder}`;
    if (about !== undefined && this.askersAllowed.has(about)) return true;
    if (ask === false) return false;
    this.personAsked.push({ agent, all, ...(about === undefined || asker === undefined ? {} : { asker }) });
    const allow = this.localAnswer ?? (await new Promise<boolean>((resolve) => this.localWaiting.push(resolve)));
    if (allow && about !== undefined) this.askersAllowed.add(about);
    else if (allow) this.localAllowed.set(agent, { all: all || kept?.all === true });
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
      case 'everyTab':
        return { result: null };
      case 'localAsk':
        return { result: false }; // answered in `handle`
      case 'signExporter': {
        const result = this.vouch(request);
        return result === undefined ? { error: 'not signed' } : { result };
      }
      case 'nameCheck': {
        const looksLike = this.looksLike(request.calls);
        return { result: looksLike === undefined ? {} : { looksLike } };
      }
      case 'lookupAgain':
        return { result: { saved: this.savedAgents.has(request.fingerprint) } };
      case 'firstWriteConfirmed':
      case 'hubChanged':
      case 'deviceChanged':
      case 'inviteOver':
        return { result: null };
      case 'deviceHello':
      case 'deviceKnock':
      case 'deviceEntered':
      case 'deviceOpened':
      case 'deviceNonce':
      case 'deviceAllow':
      case 'deviceWrites':
      case 'deviceWrite':
        return { result: { taken: false } }; // answered in `handle`
      case 'sitePermission':
        return { result: this.permissionAnswer };
    }
  }

  /** As the extension: this profile's signature over a value of 32 bytes that the agent signed, with what it holds of the
   * agent's key; nothing over anything else. */
  vouch({
    value: text,
    agent,
    calls,
  }: Pick<Operations['signExporter']['request'], 'value' | 'agent' | 'calls'>):
    | (SignedKey & { verdict: KeyVerdict })
    | undefined {
    const value = Buffer.from(text, 'base64url');
    if (value.length !== 32 || !verifyProof(agent, 'agent', value)) return undefined;
    const signed = signAs(this.browserKey.privateKey, this.browserKey.key, 'browser', value);
    return { ...signed, verdict: this.verdictOf(fingerprintOf(agent.key), calls) };
  }

  /** What this profile holds of an agent's key: saved under a name, or not, or not but under a lookalike name. */
  private verdictOf(fingerprint: string, calls: string): KeyVerdict {
    const saved = this.savedAgents.get(fingerprint);
    if (saved !== undefined) return { kind: 'saved', name: saved.name, since: saved.since };
    const name = this.looksLike(calls);
    return name === undefined ? { kind: 'unsaved' } : { kind: 'clash', name };
  }

  /** The saved name a link's name looks like (the extension's own rule is finer): the same start, in lower case. */
  private looksLike(calls: string): string | undefined {
    const wanted = calls.toLowerCase();
    return [...this.savedAgents.values()].find(({ name }) => wanted.startsWith(name.toLowerCase()))?.name;
  }
}

/** The requests about a device that was added (0.22.0), and about the first changes it may answer (0.23.0). */
const OF_DEVICES = [
  ...(['deviceEntered', 'deviceOpened', 'deviceNonce', 'deviceAllow'] as const),
  ...(['deviceWrites', 'deviceWrite'] as const),
];
export type DeviceRequest = Extract<Request, { op: (typeof OF_DEVICES)[number] }>;
const isDeviceRequest = (request: Request): request is DeviceRequest => OF_DEVICES.some((op) => op === request.op);

/** A key signer on a Unix socket of mode 600 in a folder of mode 700: one line `{"sign"}` in, one line `{"key","sig"}`
 * out. It records every line it reads; `wrong` makes it sign another value, `other` answer with another key. */
export class FakeSigner {
  readonly path: string;
  readonly folder: string;
  readonly lines: string[] = [];
  key = testKey();
  wrong = false;
  private readonly server: Server;

  private constructor(folder: string, server: Server) {
    this.folder = folder;
    this.path = join(folder, 'signer.sock');
    this.server = server;
  }

  static async start(mode = 0o600): Promise<FakeSigner> {
    const parent = mkdtempSync(join(tmpdir(), 'tabrika-signer-'));
    const folder = join(parent, 's');
    mkdirSync(folder, { mode: 0o700 });
    const server = createServer();
    const signer = new FakeSigner(folder, server);
    server.on('connection', (socket) => {
      let got = '';
      socket.on('data', (chunk) => {
        got += chunk.toString('utf8');
        const at = got.indexOf('\n');
        if (at < 0) return;
        const line = got.slice(0, at);
        signer.lines.push(line);
        const value = Buffer.from((JSON.parse(line) as { sign: string }).sign, 'base64url');
        const signed = signAs(
          signer.key.privateKey,
          signer.key.key,
          'agent',
          signer.wrong ? Buffer.alloc(32, 1) : value,
        );
        socket.end(`${JSON.stringify(signed)}\n`);
      });
    });
    await new Promise<void>((resolve) => server.listen(signer.path, resolve));
    chmodSync(signer.path, mode);
    return signer;
  }

  async stop(): Promise<void> {
    await new Promise((resolve) => this.server.close(resolve));
    rmSync(join(this.folder, '..'), { recursive: true, force: true });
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

// ---------------------------------------------------------------------------------------------------------------------
// A scoped pairing (0.11.0): the person's Brave profile on a relay, an ask, the person's Allow, and the paired agent.

export const HOUR = 3_600_000;
export const CRM: Site = { host: 'crm.example.com', write: true };
export const MAIL: Site = { host: 'mail.example.com', write: false };
export const INSTALL = 'A'.repeat(22);

export const bearer = (token: string) => ({ authorization: `Bearer ${token}` });

export interface Ctx {
  relay: TestRelay;
  brave: FakeExtension;
  notices: string[];
}

/** Runs a test with a relay and the person's Brave profile on it, and stops both whatever happens. */
export async function withRelay(options: RelayOptions, test: (ctx: Ctx) => Promise<void>): Promise<void> {
  const notices: string[] = [];
  const relay = await startRelay({ notify: (text) => notices.push(text), ...options });
  const brave = await FakeExtension.connect(
    relay.config.socketPath,
    'Brave Browser',
    VERSION,
    'someone',
    undefined,
    INSTALL,
  );
  try {
    await until(() => relay.relay.browserNames().length === 1 || undefined, 'brave');
    await test({ relay, brave, notices });
  } finally {
    brave.close();
    await relay.stop();
  }
}

export type Answer = { status: number; body: Record<string, unknown> };
export async function call(relay: TestRelay, path: string, init: RequestInit = {}): Promise<Answer> {
  const response = await fetch(`http://127.0.0.1:${relay.config.port}${path}`, init);
  return { status: response.status, body: (await response.json().catch(() => ({}))) as Record<string, unknown> };
}
export const post = (relay: TestRelay, path: string, body?: unknown, headers: Record<string, string> = {}) =>
  call(relay, path, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });

export type Link = { id: string; code: string; claim: string; body: Record<string, unknown> };
export async function ask(relay: TestRelay, body: Record<string, unknown>): Promise<Link> {
  const answer = await post(relay, '/pair', body);
  assert.equal(answer.status, 201, JSON.stringify(answer.body));
  const [, id = '', code = ''] = /\/pair\/([^#]+)#(.+)$/.exec(String(answer.body.link)) ?? [];
  return { id, code, claim: String(answer.body.claim), body: answer.body };
}
export const claimState = (relay: TestRelay, link: Link) =>
  call(relay, `/pair/${link.id}/state`, { headers: { authorization: `Claim ${link.claim}` } });

/** The person opens the link: its page asks. */
export async function opened(brave: FakeExtension, link: { id: string; code: string }, tabId = 70) {
  brave.send({ event: 'pairOpened', tabId, id: link.id, code: link.code });
  return until(
    () => brave.sent('pairPrompt').find((prompt) => prompt.link === link.id && prompt.state === 'ask'),
    'the ask',
  );
}
export function answer(
  brave: FakeExtension,
  link: { id: string; code: string },
  grant?: PairGrant,
  allow = true,
): void {
  brave.send({ event: 'pairAnswer', id: link.id, code: link.code, allow, ...(grant === undefined ? {} : { grant }) });
}
/** The asker sees the Allow and takes the token. */
export async function taken(relay: TestRelay, link: Link): Promise<Record<string, unknown>> {
  const body = await until(async () => {
    const shown = (await claimState(relay, link)).body;
    return shown.state === 'allowed' ? shown : undefined;
  }, 'the Allow');
  assert.equal(
    (await post(relay, `/pair/${link.id}/ack`, undefined, { authorization: `Claim ${link.claim}` })).status,
    200,
  );
  return body;
}
/** my-agent asks for crm.example.com (Write) and mail.example.com (Read), and the person allows what `kept` says. */
export async function scoped(ctx: Ctx, kept: PairGrant = { sites: [CRM, MAIL], forMs: HOUR }) {
  const link = await ask(ctx.relay, { agent: 'my-agent', sites: [CRM, MAIL] });
  await opened(ctx.brave, link);
  answer(ctx.brave, link, kept);
  const body = await taken(ctx.relay, link);
  return { link, token: String(body.token) };
}
/** The paired agent, connected once the browser holds its sites. */
export async function connected(ctx: Ctx, token: string): Promise<AgentClient> {
  return until(
    () => AgentClient.connect(ctx.relay.url('/devtools/browser/my-agent'), bearer(token)).catch(() => undefined),
    'the paired agent connecting',
  );
}
/** The agent opens a tab on a kept site and attaches to it. */
export async function tabOf(ctx: Ctx, mine: AgentClient) {
  const { targetId } = await mine.run('Target.createTarget', { url: 'https://crm.example.com/' });
  const sessionId = await mine.attach(String(targetId));
  const tab = [...ctx.brave.tabs.values()].find((each) => each.targetId === targetId);
  assert.ok(tab !== undefined);
  return { sessionId, tab };
}
