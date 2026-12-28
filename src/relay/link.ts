// The link to one browser's extension: requests out, replies and events in, over the host's socket.
import type { Socket } from 'node:net';
import { isAgentName } from '../../extension/src/pairing.ts';
import type { Event, ExtensionMessage, Operation, Operations } from '../../extension/src/protocol.ts';
import { encodeFrame, FrameReader } from './frames.ts';
import { log } from './log.ts';
import { type StoreCopy, storeCopyIn } from './store-copy.ts';

interface Pending {
  resolve: (result: unknown) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout | undefined;
}

/** How long a new link may take to say which browser it is. */
const HELLO_TIMEOUT_MS = 10_000;
/** How long the extension may take over a tab operation. An agent's CDP command has no limit here (the agent sets its
 * own); the relay's own commands pass theirs (browser.ts). */
const TAB_OPERATION_TIMEOUT_MS = 30_000;

/** The extension answered a request, with an error: it is there, and does not do it. */
export class ExtensionError extends Error {}

export class ExtensionLink {
  browser = '';
  userAgent = '';
  /** The extension's version; empty for one older than 0.2.0, which did not send it. */
  version = '';
  /** The browser profile's account or its own short name; empty from an extension older than 0.2.0. */
  profile = '';
  /** The fingerprint of the extension's code; empty before 0.3.0. */
  build = '';
  /** The random id this browser profile's extension keeps, which pairings bind to; empty before 0.7.0. */
  install = '';
  /** The local agent names the person stopped in this browser profile and has not allowed since (0.28.0). */
  stopped: readonly string[] = [];
  /** Set for a copy from the store (0.29.0): whether the relay speaks its protocol (store-copy.ts). */
  store: StoreCopy | undefined;
  /** Settles when the extension has said which browser it is. */
  readonly ready: Promise<void>;
  onEvent: (event: Event) => void = () => {};
  onClose: () => void = () => {};

  private readonly socket: Socket;
  private readonly reader = new FrameReader();
  private readonly pending = new Map<number, Pending>();
  private nextId = 1;
  private settleHello: (error?: Error) => void = () => {};

  constructor(socket: Socket) {
    this.socket = socket;
    this.ready = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('the extension did not say hello')), HELLO_TIMEOUT_MS);
      this.settleHello = (error) => {
        clearTimeout(timer);
        if (error) reject(error);
        else resolve();
      };
    });
    socket.on('data', (chunk: Buffer) => this.receive(chunk));
    socket.on('close', () => this.closed());
    socket.on('error', (error) => log(`${this.browser || 'extension'} link error:`, error.message));
  }

  async request<O extends Operation>(
    op: O,
    args: Operations[O]['request'],
    limitMs: number | undefined = op === 'command' ? undefined : TAB_OPERATION_TIMEOUT_MS,
  ): Promise<Operations[O]['result']> {
    // A field named `id` in the arguments would take the request id's place, and the answer would never be matched.
    if ('id' in args) throw new Error(`tabrika: the arguments of ${op} carry an id of their own`);
    if (this.socket.destroyed) throw new Error(`${this.browser} disconnected`);
    const id = this.nextId++;
    // the request id last: nothing in the arguments can replace it
    const frame = encodeFrame({ op, ...args, id });
    return new Promise((resolve, reject) => {
      const timer =
        limitMs === undefined
          ? undefined
          : setTimeout(() => {
              const what = `${op}${'method' in args ? ` ${String(args.method)}` : ''}${'tabId' in args ? ` on tab ${String(args.tabId)}` : ''}`;
              log(`${this.browser} did not answer ${what} in ${limitMs / 1000} s`);
              this.settle(id, new Error(`${this.browser} did not answer ${what}`));
            }, limitMs);
      this.pending.set(id, { resolve: resolve as (result: unknown) => void, reject, timer });
      this.socket.write(frame);
    });
  }

  close(): void {
    this.socket.destroy();
  }

  private receive(chunk: Buffer): void {
    let messages: unknown[];
    try {
      messages = this.reader.push(chunk);
    } catch (error) {
      log('bad frame from the extension:', error);
      this.close();
      return;
    }
    for (const message of messages) this.dispatch(message as ExtensionMessage);
  }

  private dispatch(message: ExtensionMessage): void {
    // An event names itself; a reply has no `event` (pairing events carry an `id` of their own, the link's, a string).
    if (!('event' in message)) {
      if ('error' in message) this.settle(message.id, new ExtensionError(message.error));
      else this.settle(message.id, undefined, message.result);
      return;
    }
    if (message.event === 'hello') {
      this.browser = message.browser;
      this.userAgent = message.userAgent;
      this.version = message.version ?? '';
      this.profile = message.profile ?? '';
      this.build = message.build ?? '';
      this.install =
        typeof message.install === 'string' && /^[A-Za-z0-9_-]{22}$/.test(message.install) ? message.install : '';
      const { stopped } = message as { stopped?: unknown };
      this.stopped = Array.isArray(stopped)
        ? (stopped as unknown[]).filter((name) => typeof name === 'string').filter(isAgentName)
        : [];
      this.store = storeCopyIn(message);
      this.settleHello();
      return;
    }
    this.onEvent(message);
  }

  private settle(id: number, error: Error | undefined, result?: unknown): void {
    const pending = this.pending.get(id);
    if (!pending) return;
    this.pending.delete(id);
    clearTimeout(pending.timer);
    if (error) pending.reject(error);
    else pending.resolve(result);
  }

  private closed(): void {
    this.settleHello(new Error('the extension left before saying hello'));
    for (const id of [...this.pending.keys()]) this.settle(id, new Error(`${this.browser} disconnected`));
    this.onClose();
  }
}
