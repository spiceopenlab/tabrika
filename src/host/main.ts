// The native messaging host. The browser starts it for the Tabrika extension, and only for it (allowed_origins in the
// host manifest), then talks to it on stdin and stdout. It pipes both to the relay's socket, unchanged: the relay
// speaks the native messaging framing itself. It waits while the relay is not running, and exits when the relay leaves
// or the browser closes the pipe; the extension then starts a new one.
//
// On Windows it reaches the relay over loopback TCP instead (src/relay/extension-link.ts), on the port the relay saved,
// and forwards nothing of the browser's until the relay has proved it holds the token. Its stdout is the browser's
// channel, so what it has to say goes to `logs\host.log`.
import { appendFileSync, existsSync, mkdirSync } from 'node:fs';
import { connect } from 'node:net';
import { join } from 'node:path';
import { requireSupported } from '../platform/system.ts';
import { ConfigError, homeOf, loadConfig } from '../relay/config.ts';

const SOCKET = join(homeOf(), 'relay.sock');
const RETRY_MS = 1_000;

function link(): void {
  const socket = connect(SOCKET);
  socket.once('error', () => setTimeout(link, RETRY_MS)); // no relay yet
  socket.once('connect', () => {
    socket.removeAllListeners('error');
    socket.on('error', () => process.exit(0));
    socket.once('close', () => process.exit(0));
    process.stdin.pipe(socket);
    socket.pipe(process.stdout);
  });
}

/** A line for the person in `logs\host.log`, beside the relay's: never on stdout, which the browser reads as a
 * message. Nothing is made where Tabrika's folder is not. */
function say(home: string, line: string): void {
  try {
    if (!existsSync(home)) return;
    const logs = join(home, 'logs');
    mkdirSync(logs, { recursive: true });
    appendFileSync(join(logs, 'host.log'), `${new Date().toISOString()} ${line}\n`);
  } catch {
    // a log that cannot be written stops nothing
  }
}

/** Says the line in the host's log and exits 1: the browser sees the host end, and nothing on its channel. */
function stop(home: string, line: string): never {
  say(home, line);
  process.exit(1);
}

/** The host on Windows: its folder and token checked first, then the TCP link, proved both ways before any byte. */
async function overLoopback(): Promise<void> {
  // Loaded here, so the host on a Mac loads what it always has.
  const { startProblem } = await import('../relay/start.ts');
  const { hostLink } = await import('../relay/extension-link.ts');
  const home = homeOf(process.env, 'win32');
  const problem = startProblem({ system: 'win32', home, elevation: false });
  if (problem !== undefined) stop(home, problem);
  let config: ReturnType<typeof loadConfig>;
  try {
    config = loadConfig(process.env, 'win32');
  } catch (error) {
    if (error instanceof ConfigError) stop(home, error.message);
    throw error;
  }
  process.stdin.once('end', () => process.exit(0));
  const socket = await hostLink(config, { retryMs: RETRY_MS, say: (line) => say(home, line) });
  if (socket === undefined) process.exit(0);
  socket.on('error', () => process.exit(0));
  socket.once('close', () => process.exit(0));
  process.stdin.pipe(socket);
  socket.pipe(process.stdout);
}

const system = requireSupported({ stop: (line) => stop(homeOf(), line) });
if (system === 'win32') await overLoopback();
else {
  process.stdin.once('end', () => process.exit(0));
  link();
}
