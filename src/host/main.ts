// The native messaging host. The browser starts it for the Tabrika extension, and only for it (allowed_origins in the
// host manifest), then talks to it on stdin and stdout. It pipes both to the relay's socket, unchanged: the relay
// speaks the native messaging framing itself. It waits while the relay is not running, and exits when the relay leaves
// or the browser closes the pipe; the extension then starts a new one.
import { connect } from 'node:net';
import { join } from 'node:path';
import { homeOf } from '../relay/config.ts';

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

process.stdin.once('end', () => process.exit(0));
link();
