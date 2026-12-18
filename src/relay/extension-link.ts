// Where the relay listens for its browsers' hosts, and how a host reaches it over TCP.
//
// On a Mac the link is a socket file in Tabrika's private folder: its 0o600 mode in a 0o700 folder is the lock. On
// Windows a socket file or a named pipe would let other accounts in, so the relay listens on 127.0.0.1, on a port the
// system picks, saved in `link-port`; any program on the computer can connect there, so both ends prove they hold the
// token (link-proof.ts) before a single frame passes. The framing itself (frames.ts, link.ts) is the same on both.
//
// The host's side here never writes to stdout: that is the browser's channel.
import { chmodSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { type AddressInfo, connect, createServer, type Server, type Socket } from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';
import { type Config, linkPortPath, savedLinkPort } from './config.ts';
import { LINK_PROOF_MS, proveAsHost, proveAsRelay } from './link-proof.ts';
import { log } from './log.ts';

/** The relay's listener for its browsers' hosts. */
export interface ExtensionListener {
  /** Where hosts reach it, for the relay's log. */
  readonly where: string;
  close(): Promise<void>;
}

/** Listens on a socket file, or on 127.0.0.1 at `port` (0: one the system picks). A failed try leaves no listener
 * behind, so a relay waiting for its port may try again and again; after a listen the error listener stays, as it
 * always has on the relay's servers. */
export function listenOn(server: Server, at: string | number): Promise<void> {
  return new Promise((resolve, reject) => {
    const failed = (error: Error): void => {
      server.off('listening', resolve);
      reject(error);
    };
    server.once('error', failed).once('listening', resolve);
    if (typeof at === 'string') server.listen(at);
    else server.listen(at, '127.0.0.1');
  });
}

const closed = (server: Server): Promise<void> => new Promise((resolve) => server.close(() => resolve()));

/** Listens for hosts on the config's link; `onSocket` gets each one, on TCP only once it has proved itself. */
export async function listenForExtensions(
  config: Config,
  onSocket: (socket: Socket) => void,
  proofMs: number = LINK_PROOF_MS,
): Promise<ExtensionListener> {
  if (config.link === 'tcp') return listenOnLoopback(config, onSocket, proofMs);
  const server = createServer(onSocket);
  rmSync(config.socketPath, { force: true });
  await listenOn(server, config.socketPath);
  // Only this user reaches the socket, whatever the umask: the folder holding it is private too (relay.ts).
  chmodSync(config.socketPath, 0o600);
  return { where: config.socketPath, close: () => closed(server) };
}

const REFUSALS_LOGGED_EVERY_MS = 60_000;

async function listenOnLoopback(
  config: Config,
  onSocket: (socket: Socket) => void,
  proofMs: number,
): Promise<ExtensionListener> {
  const sockets = new Set<Socket>();
  let closing = false;
  // A program that tries again every second is logged once a minute, with how many tries were closed.
  let refused = 0;
  let saidAt = Number.NEGATIVE_INFINITY;
  const refuse = (): void => {
    refused += 1;
    if (performance.now() - saidAt < REFUSALS_LOGGED_EVERY_MS) return;
    log(`a program on the extension link did not prove it holds the token: closed (${refused} since the last line)`);
    refused = 0;
    saidAt = performance.now();
  };
  const server = createServer((socket) => {
    // An error ends the socket as a close; once it is a browser's link, the link logs its errors (link.ts).
    socket.on('error', () => {});
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
    void proveAsRelay(socket, config.token, proofMs).then((proved) => {
      if (!proved || closing) {
        if (!proved) refuse();
        socket.destroy();
        return;
      }
      onSocket(socket);
      // The proof paused the socket so that no byte after it was lost: the link reads from here.
      socket.resume();
    });
  });
  await listenOn(server, 0);
  const { port } = server.address() as AddressInfo;
  await writeLinkPort(config.home, port);
  return {
    where: `127.0.0.1:${port}`,
    close: () => {
      closing = true;
      // A host still proving itself, or one whose browser never said hello, would hold the close back.
      for (const socket of sockets) socket.destroy();
      return closed(server);
    },
  };
}

/** Saves the link's port whole: written beside the file, then moved into place, so a host reads the old port or the
 * new one, never half of one. */
export async function writeLinkPort(home: string, port: number): Promise<void> {
  const path = linkPortPath(home);
  const next = `${path}.${process.pid}.next`;
  writeFileSync(next, `${port}\n`, { mode: 0o600 });
  for (let tries = 1; ; tries += 1) {
    try {
      renameSync(next, path);
      return;
    } catch (error) {
      // On Windows a file another program holds open for a moment (a host reading it, an antivirus) cannot be
      // replaced until it lets go.
      const code = (error as NodeJS.ErrnoException).code ?? '';
      if (tries >= 40 || !['EPERM', 'EACCES', 'EBUSY'].includes(code)) {
        rmSync(next, { force: true });
        throw error;
      }
      await sleep(50);
    }
  }
}

export interface HostLinkOptions {
  /** How long to wait between tries while no relay answers, or the one there does not prove itself. */
  retryMs?: number;
  proofMs?: number;
  /** Tells the person something, in the host's log: never stdout, which is the browser's. */
  say?: (line: string) => void;
  /** Ends the tries: undefined is then returned. */
  signal?: AbortSignal;
}

/** A connected socket to 127.0.0.1:`port`, or undefined when nothing listens there. */
function connected(port: number): Promise<Socket | undefined> {
  return new Promise((resolve) => {
    const socket = connect(port, '127.0.0.1');
    const failed = (): void => {
      socket.destroy();
      resolve(undefined);
    };
    socket.once('error', failed);
    socket.once('connect', () => {
      socket.off('error', failed);
      // Its errors end it as a close, which the caller watches.
      socket.on('error', () => {});
      resolve(socket);
    });
  });
}

/** The host's side of the TCP link: a socket to the relay once the relay has proved it holds the token, the host
 * having proved it too. It reads the port the relay saved at each try, so a relay that restarted on another port is
 * found, and tries again every `retryMs` while there is none, or the program there does not prove itself (it is told
 * nothing of the browser's). Undefined only once `signal` ends the tries. */
export async function hostLink(config: Config, options: HostLinkOptions = {}): Promise<Socket | undefined> {
  const { retryMs = 1_000, proofMs = LINK_PROOF_MS, say, signal } = options;
  let refused: number | undefined;
  while (signal?.aborted !== true) {
    const port = savedLinkPort(config.home);
    const socket = port === undefined ? undefined : await connected(port);
    if (socket !== undefined) {
      if (await proveAsHost(socket, config.token, proofMs)) return socket;
      socket.destroy();
      // Said once for a port, not at every try.
      if (refused !== port) say?.(`tabrika: the program on 127.0.0.1:${port} did not prove it is Tabrika's relay`);
      refused = port;
    }
    try {
      await sleep(retryMs, undefined, signal === undefined ? {} : { signal });
    } catch {
      return undefined;
    }
  }
  return undefined;
}
