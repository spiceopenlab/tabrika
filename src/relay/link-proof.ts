// The handshake on the extension's link when it runs over loopback TCP (Windows): both ends prove they hold the token
// before a single message passes. On a Mac the link is a socket file only this user can open; on Windows any account
// on the computer can connect to 127.0.0.1, or take the port while the relay is down, so neither end trusts the other
// until it has proved itself.
//
//   relay → host   TBK1 ‖ relayNonce(32)
//   host  → relay  TBK1 ‖ hostNonce(32) ‖ HMAC(token, "tabrika link: host" ‖ 0 ‖ relayNonce ‖ hostNonce ‖ ends)
//   relay → host   HMAC(token, "tabrika link: relay" ‖ 0 ‖ relayNonce ‖ hostNonce ‖ ends)
//
// The relay checks the host's proof before it sends its own, so a stranger who connects learns nothing it could use;
// the host forwards nothing of the browser's until the relay's proof checks, so a stranger who took the port gets
// nothing either. Each proof carries a label of its own and both fresh nonces: neither can be replayed, reflected, or
// taken from the relay's `/proof` answer, which signs the nonce under a label of its own (`tabrika proof: <nonce>`).
//
// `ends` is the connection itself: the host's port and the relay's, each on 127.0.0.1, as each side sees them (the
// host its own port and the one it connected to, the relay the one that connected and its own). A stranger that took
// a stale link port and passed the bytes on to the relay would hold two connections, one to each side, and the two
// would sign different ends: neither proof would check, and no frame would pass through it.
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type { Socket } from 'node:net';

export const LINK_MAGIC = Buffer.from('TBK1');
const NONCE_BYTES = 32;
const PROOF_BYTES = 32;
/** How long either end waits for the other's part of the handshake. */
export const LINK_PROOF_MS = 5_000;

export type LinkSide = 'host' | 'relay';

/** One link's connection: the host's port and the relay's, both on 127.0.0.1. */
export interface LinkEnds {
  host: number;
  relay: number;
}

const LOOPBACK = '127.0.0.1';

/** The ends of `socket`'s connection as `side` sees them; undefined when either is not on 127.0.0.1, or it is closed. */
export function endsOf(socket: Socket, side: LinkSide): LinkEnds | undefined {
  const { localAddress, localPort, remoteAddress, remotePort } = socket;
  if (localAddress !== LOOPBACK || remoteAddress !== LOOPBACK) return undefined;
  if (localPort === undefined || remotePort === undefined) return undefined;
  return side === 'host' ? { host: localPort, relay: remotePort } : { host: remotePort, relay: localPort };
}

/** The proof `side` gives for these two nonces, on this connection. */
export function linkProof(
  token: Buffer,
  side: LinkSide,
  relayNonce: Buffer,
  hostNonce: Buffer,
  ends: LinkEnds,
): Buffer {
  const ports = Buffer.alloc(4);
  ports.writeUInt16BE(ends.host, 0);
  ports.writeUInt16BE(ends.relay, 2);
  return createHmac('sha256', token)
    .update(`tabrika link: ${side}`)
    .update(Buffer.from([0]))
    .update(relayNonce)
    .update(hostNonce)
    .update(ports)
    .digest();
}

const same = (a: Buffer, b: Buffer): boolean => a.length === b.length && timingSafeEqual(a, b);

/** Exactly `bytes` bytes from the socket, the rest left in it; undefined when it closes or `ms` passes first. */
export function readExactly(socket: Socket, bytes: number, ms: number = LINK_PROOF_MS): Promise<Buffer | undefined> {
  return new Promise((resolve) => {
    let got = Buffer.alloc(0);
    const done = (value: Buffer | undefined): void => {
      clearTimeout(timer);
      socket.off('data', onData);
      socket.off('close', onEnd);
      socket.off('end', onEnd);
      socket.off('error', onEnd);
      socket.pause();
      resolve(value);
    };
    const onData = (chunk: Buffer): void => {
      got = Buffer.concat([got, chunk]);
      if (got.length < bytes) return;
      const rest = got.subarray(bytes);
      done(got.subarray(0, bytes));
      if (rest.length > 0) socket.unshift(rest);
    };
    const onEnd = (): void => done(undefined);
    const timer = setTimeout(onEnd, ms);
    socket.on('data', onData);
    socket.once('close', onEnd);
    socket.once('end', onEnd);
    socket.once('error', onEnd);
    socket.resume();
  });
}

/** The relay's half: true once the host has proved itself and the relay has answered; the caller closes on false. */
export async function proveAsRelay(socket: Socket, token: Buffer, ms: number = LINK_PROOF_MS): Promise<boolean> {
  const ends = endsOf(socket, 'relay');
  if (ends === undefined) return false;
  const relayNonce = randomBytes(NONCE_BYTES);
  socket.write(Buffer.concat([LINK_MAGIC, relayNonce]));
  const answer = await readExactly(socket, LINK_MAGIC.length + NONCE_BYTES + PROOF_BYTES, ms);
  if (answer === undefined || !same(answer.subarray(0, LINK_MAGIC.length), LINK_MAGIC)) return false;
  const hostNonce = answer.subarray(LINK_MAGIC.length, LINK_MAGIC.length + NONCE_BYTES);
  const proof = answer.subarray(LINK_MAGIC.length + NONCE_BYTES);
  if (!same(proof, linkProof(token, 'host', relayNonce, hostNonce, ends))) return false;
  socket.write(linkProof(token, 'relay', relayNonce, hostNonce, ends));
  return true;
}

/** The host's half: true once the relay has proved itself; the caller forwards nothing before, and exits on false. */
export async function proveAsHost(socket: Socket, token: Buffer, ms: number = LINK_PROOF_MS): Promise<boolean> {
  const ends = endsOf(socket, 'host');
  if (ends === undefined) return false;
  const hello = await readExactly(socket, LINK_MAGIC.length + NONCE_BYTES, ms);
  if (hello === undefined || !same(hello.subarray(0, LINK_MAGIC.length), LINK_MAGIC)) return false;
  const relayNonce = hello.subarray(LINK_MAGIC.length);
  const hostNonce = randomBytes(NONCE_BYTES);
  socket.write(Buffer.concat([LINK_MAGIC, hostNonce, linkProof(token, 'host', relayNonce, hostNonce, ends)]));
  const proof = await readExactly(socket, PROOF_BYTES, ms);
  return proof !== undefined && same(proof, linkProof(token, 'relay', relayNonce, hostNonce, ends));
}
