// A client of the browser's debugging protocol (CDP) over one WebSocket, as Tabrika's own driver speaks it to the
// relay: commands sent by id and answered by id, flat sessions (one per tab, named by `sessionId` on each message), the
// events of each session, and the one close of the connection. Nothing here knows which methods are allowed: the
// driver sends through `Wire` (types.ts), whose methods are listed, and the relay judges each one again.
import { type RawData, WebSocket } from 'ws';

/** A command's answer. */
export type CdpResult = Record<string, unknown>;

/** An event of the browser, or of one of its sessions. */
export interface CdpEvent {
  method: string;
  params: Record<string, unknown>;
  sessionId?: string;
}

/** The browser answered a command with an error: its message as it sent it, and the command's method. */
export class CdpError extends Error {
  readonly code: number;
  readonly method: string;

  constructor(message: string, code = -32000, method = '') {
    super(message);
    this.code = code;
    this.method = method;
  }
}

/** No answer came in the time a command was given. The connection stays open for the next command, and an answer
 * that comes later is dropped. */
export class CdpTimeout extends CdpError {}

/** The connection closed before a command's answer came. */
export class CdpClosed extends Error {
  constructor() {
    super('CDP connection closed');
  }
}

/** The connection was not made: the HTTP status the server answered the handshake with (0 when it never answered),
 * and what it said in its body. */
export class ConnectError extends Error {
  readonly status: number;
  readonly statusText: string;
  readonly body: string;
  /** The system's name of the error, when the connection was never made (`ECONNREFUSED`). */
  readonly code: string | undefined;

  constructor(status: number, statusText: string, body: string, message: string, code?: string) {
    super(message);
    this.status = status;
    this.statusText = statusText;
    this.body = body;
    this.code = code;
  }
}

interface Pending {
  method: string;
  resolve: (result: CdpResult) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout | undefined;
}

/** How long a handshake may take: the relay holds a new agent's for a few seconds while it asks the browser. */
export const CONNECT_MS = 30_000;

export class Cdp {
  /** Resolves once, when the connection is gone, with why. */
  readonly closed: Promise<string>;
  private readonly socket: WebSocket;
  private readonly pending = new Map<number, Pending>();
  private readonly listeners = new Set<(event: CdpEvent) => void>();
  private lastId = 0;
  private gone = false;

  private constructor(socket: WebSocket) {
    this.socket = socket;
    this.closed = new Promise((resolve) => {
      const end = (why: string) => {
        if (this.gone) return;
        this.gone = true;
        for (const { reject, timer } of this.pending.values()) {
          clearTimeout(timer);
          reject(new CdpClosed());
        }
        this.pending.clear();
        resolve(why);
      };
      socket.on('close', (code, reason) => end(`closed (${code}${reason.length > 0 ? `: ${reason}` : ''})`));
      socket.on('error', (error) => {
        end(error.message);
        socket.terminate();
      });
    });
    socket.on('message', (data) => this.receive(data));
  }

  /** Opens the connection, with these headers on the handshake (the relay's token is one: never in the URL). */
  static connect(url: string, headers: Record<string, string> = {}, timeoutMs = CONNECT_MS): Promise<Cdp> {
    return new Promise((resolve, reject) => {
      const socket = new WebSocket(url, { headers, handshakeTimeout: timeoutMs, perMessageDeflate: false });
      const fail = (error: Error) => {
        socket.removeAllListeners();
        socket.on('error', () => {});
        socket.terminate();
        reject(error);
      };
      socket.once('open', () => {
        socket.removeAllListeners();
        resolve(new Cdp(socket));
      });
      socket.once('unexpected-response', (_request, response) => {
        const chunks: Buffer[] = [];
        let done = false;
        const finish = () => {
          if (done) return;
          done = true;
          const body = Buffer.concat(chunks).toString('utf8').trim();
          const status = response.statusCode ?? 0;
          fail(new ConnectError(status, response.statusMessage ?? '', body, `HTTP ${status}`));
        };
        response.on('data', (chunk: Buffer) => chunks.push(chunk));
        response.on('end', finish);
        response.on('error', finish);
        response.on('close', finish);
      });
      socket.once('error', (error) =>
        fail(new ConnectError(0, '', '', error.message, (error as NodeJS.ErrnoException).code)),
      );
    });
  }

  /** Whether the connection is still open. */
  get open(): boolean {
    return !this.gone && this.socket.readyState === WebSocket.OPEN;
  }

  /** Sends a command, to the browser or to a session, and gives its answer; rejects with the browser's error, with
   * `CdpClosed` when the connection goes first, or with `CdpTimeout` after `timeoutMs` when it is given. */
  send(
    method: string,
    params: Record<string, unknown> = {},
    sessionId?: string,
    timeoutMs?: number,
  ): Promise<CdpResult> {
    if (!this.open) return Promise.reject(new CdpClosed());
    const id = ++this.lastId;
    return new Promise((resolve, reject) => {
      const timer =
        timeoutMs === undefined
          ? undefined
          : setTimeout(() => {
              this.pending.delete(id);
              reject(
                new CdpTimeout(`${method} got no answer in ${Math.round(timeoutMs / 100) / 10} s`, -32000, method),
              );
            }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer, method });
      this.socket.send(JSON.stringify({ id, method, params, ...(sessionId === undefined ? {} : { sessionId }) }));
    });
  }

  /** Hears every event, of the browser and of each session, until the returned function is called. */
  onEvent(listener: (event: CdpEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** The first event of this method in this session (undefined: the browser's own) for which `match` holds, or
   * undefined after `timeoutMs` or once the connection closes. */
  next(
    method: string,
    sessionId: string | undefined,
    timeoutMs: number,
    match: (params: Record<string, unknown>) => boolean = () => true,
  ): Promise<Record<string, unknown> | undefined> {
    return new Promise((resolve) => {
      let stop = () => {};
      const timer = setTimeout(() => {
        stop();
        resolve(undefined);
      }, timeoutMs);
      stop = this.onEvent((event) => {
        if (event.method !== method || event.sessionId !== sessionId || !match(event.params)) return;
        clearTimeout(timer);
        stop();
        resolve(event.params);
      });
      void this.closed.then(() => {
        clearTimeout(timer);
        stop();
        resolve(undefined);
      });
    });
  }

  close(): void {
    if (this.socket.readyState === WebSocket.OPEN || this.socket.readyState === WebSocket.CONNECTING) {
      this.socket.close();
    }
    setTimeout(() => this.socket.terminate(), 1000).unref();
  }

  private receive(data: RawData): void {
    let message: { id?: unknown; method?: unknown; params?: unknown; sessionId?: unknown; result?: unknown };
    try {
      message = JSON.parse(data.toString()) as typeof message;
    } catch {
      return;
    }
    if (typeof message.id === 'number') {
      const pending = this.pending.get(message.id);
      if (pending === undefined) return;
      this.pending.delete(message.id);
      clearTimeout(pending.timer);
      const error = (message as { error?: { code?: unknown; message?: unknown } }).error;
      if (error !== undefined) {
        const code = typeof error.code === 'number' ? error.code : -32000;
        pending.reject(new CdpError(String(error.message ?? 'error'), code, pending.method));
      } else pending.resolve((message.result ?? {}) as CdpResult);
      return;
    }
    if (typeof message.method !== 'string') return;
    const event: CdpEvent = {
      method: message.method,
      params: (typeof message.params === 'object' && message.params !== null ? message.params : {}) as Record<
        string,
        unknown
      >,
      ...(typeof message.sessionId === 'string' ? { sessionId: message.sessionId } : {}),
    };
    for (const listener of [...this.listeners]) listener(event);
  }
}
