// The message a device gets when an agent waits (0.24.0): Web Push, which this computer sends by itself to the service of
// the device's own browser, sealed for that browser alone (RFC 8291) and signed with a key made for each hub (RFC 8292).
// The words never change, and name no agent and no site.
//
// The address comes from a page a hub serves, and this computer sends to it. So it is one of four companies' push
// services or nothing is kept, let alone sent: the host is compared whole, or by its last labels where a service has one
// for each region, over https, at the usual port, with no name before it, and no redirect is followed. Every line here is
// read again at the send. No error leaves here with the address in it: a status, or the short code of what failed.
import {
  createCipheriv,
  createECDH,
  createPrivateKey,
  ECDH,
  generateKeyPairSync,
  hkdfSync,
  randomBytes,
  sign,
} from 'node:crypto';
import { fromBase64url } from '../../extension/src/bytes.ts';
import { ENDPOINT_MAX, type PushTo, pushToIn } from './device-talk.ts';

/** The key pair the messages of one hub's devices are signed with: a P-256 point (65 bytes) and its secret (32), both in
 * base64url. A browser takes messages for its subscription from the holder of that key alone. */
export interface Vapid {
  key: string;
  secret: string;
}

/** The push services of Apple, Google and Mozilla, whole. */
const HOSTS = ['web.push.apple.com', 'fcm.googleapis.com', 'updates.push.services.mozilla.com'];
/** Those that have a host for each region or server: Apple's, of which it asks senders to allow all, and Microsoft's. */
const UNDER = ['.push.apple.com', '.notify.windows.com'];
const LABELS = /^[a-z0-9-]+(\.[a-z0-9-]+)*$/;

/** How long a push service may take to answer. */
export const PUSH_MS = 10_000;
/** How long a signature holds; a service takes 24 hours at most. */
const SIGNED_S = 12 * 60 * 60;
const CURVE = 'prime256v1';
/** The size of the one sealed record, and what goes in it beside the text: its last byte, and the seal's own 16. */
const RECORD = 4096;
const SEAL = 17;

/** Whether an address is one of the push services', written in its one form. */
export function isPushAddress(endpoint: string): boolean {
  if (endpoint.length > ENDPOINT_MAX || endpoint.includes('#') || !URL.canParse(endpoint)) return false;
  const { protocol, username, password, hostname, port, pathname, href } = new URL(endpoint);
  // its one form: no other case, no port, no name before the host, no `..`, as another reader would see something else
  if (href !== endpoint || protocol !== 'https:' || username !== '' || password !== '' || port !== '') return false;
  if (pathname.length < 2) return false;
  return (
    HOSTS.includes(hostname) ||
    UNDER.some((under) => hostname.endsWith(under) && LABELS.test(hostname.slice(0, -under.length)))
  );
}

/** Where a device's messages go, once all of it holds: its shape, its address, and a key that is a point of the curve, so
 * that a message can be sealed for it. Undefined for anything else. */
export function pushTaken(value: unknown): PushTo | undefined {
  const to = pushToIn(value);
  return to !== undefined && isPushAddress(to.endpoint) && isPoint(to.p256dh) ? to : undefined;
}

function isPoint(key: string): boolean {
  try {
    return ECDH.convertKey(key, CURVE, 'base64url', 'base64url', 'uncompressed') === key;
  } catch {
    return false;
  }
}

// ---- the key of a hub ----------------------------------------------------------------------------------------------

export function newVapid(): Vapid {
  const pair = generateKeyPairSync('ec', { namedCurve: CURVE });
  const { x = '', y = '', d = '' } = pair.privateKey.export({ format: 'jwk' });
  return { key: Buffer.concat([Buffer.of(4), bytesOf(x), bytesOf(y)]).toString('base64url'), secret: d };
}

/** A key pair as it was kept; undefined for one of another shape, or whose halves are not of one pair. */
export function vapidIn(value: unknown): Vapid | undefined {
  const { key, secret } = (typeof value === 'object' && value !== null ? value : {}) as Record<string, unknown>;
  if (typeof key !== 'string' || typeof secret !== 'string') return undefined;
  if (fromBase64url(key)?.length !== 65 || fromBase64url(secret)?.length !== 32) return undefined;
  try {
    return ownKey(secret).getPublicKey('base64url') === key ? { key, secret } : undefined;
  } catch {
    return undefined;
  }
}

const bytesOf = (text: string): Buffer => Buffer.from(text, 'base64url');

function ownKey(secret: string): ECDH {
  const own = createECDH(CURVE);
  own.setPrivateKey(bytesOf(secret));
  return own;
}

/** Says to the push service whose message it is: this computer's, for that hub (`subject`, an address of the hub's), at
 * that service alone. */
export function vapidHeader(
  endpoint: string,
  { key, secret }: Vapid,
  { now, subject }: { now: number; subject: string },
): string {
  const part = (value: unknown): string => Buffer.from(JSON.stringify(value)).toString('base64url');
  const claims = { aud: new URL(endpoint).origin, exp: Math.floor(now / 1000) + SIGNED_S, sub: subject };
  const text = `${part({ typ: 'JWT', alg: 'ES256' })}.${part(claims)}`;
  const point = bytesOf(key);
  const [x, y] = [point.subarray(1, 33), point.subarray(33)].map((half) => half.toString('base64url'));
  const signer = createPrivateKey({
    key: { kty: 'EC', crv: 'P-256', x: x ?? '', y: y ?? '', d: secret },
    format: 'jwk',
  });
  const signature = sign('sha256', Buffer.from(text), { key: signer, dsaEncoding: 'ieee-p1363' });
  return `vapid t=${text}.${signature.toString('base64url')}, k=${key}`;
}

// ---- the message ---------------------------------------------------------------------------------------------------

const derive = (key: Buffer, salt: Uint8Array, info: string | Buffer, size: number): Buffer =>
  Buffer.from(hkdfSync('sha256', key, salt, info, size));

/** A text sealed for one browser, as its push service passes it on: one record of `aes128gcm` (RFC 8188), whose key comes
 * from the browser's key and secret and a key pair used once. `sender` and `salt` are a test's. */
export function encrypted(
  payload: string,
  { p256dh, auth }: Pick<PushTo, 'p256dh' | 'auth'>,
  { sender = newVapid(), salt = randomBytes(16) }: { sender?: Vapid; salt?: Uint8Array } = {},
): Buffer<ArrayBuffer> {
  const text = Buffer.from(payload);
  if (text.length > RECORD - SEAL) throw new RangeError('longer than one record');
  const [theirs, ours] = [bytesOf(p256dh), bytesOf(sender.key)];
  const shared = ownKey(sender.secret).computeSecret(theirs);
  const both = Buffer.concat([Buffer.from('WebPush: info\0'), theirs, ours]);
  const key = derive(shared, bytesOf(auth), both, 32);
  const cipher = createCipheriv(
    'aes-128-gcm',
    derive(key, salt, 'Content-Encoding: aes128gcm\0', 16),
    derive(key, salt, 'Content-Encoding: nonce\0', 12),
  );
  // the salt, the size of a record, and the key it was sealed from; then the text and the mark of the last record
  const head = Buffer.alloc(5);
  head.writeUInt32BE(RECORD);
  head.writeUInt8(ours.length, 4);
  const sealed = [cipher.update(text), cipher.update(Buffer.of(2)), cipher.final(), cipher.getAuthTag()];
  return Buffer.concat([salt, head, ours, ...sealed]);
}

/** All a message ever says, in the form of Declarative Web Push: a browser that knows it shows it by itself, and any other
 * hands it to the page's worker, whose words are its own. A click opens the hub's page for devices. */
const words = (host: string): string =>
  JSON.stringify({
    web_push: 8030,
    notification: {
      title: 'Tabrika',
      body: 'An agent is waiting for your answer',
      navigate: `https://${host}/device`,
      tag: 'tabrika-waits',
    },
  });

/** How a message went: `sent`, the service took it; `gone`, that address is over; `failed`, not this time. `why`: the
 * status it answered, or what stopped it, never with the address. */
export interface Sent {
  how: 'sent' | 'gone' | 'failed';
  why: string;
}

export interface SendWith {
  /** The hub's address. */
  host: string;
  /** How long the service keeps it for a device that is off, in seconds. */
  ttl: number;
  now: number;
  fetch: typeof globalThis.fetch;
  /** Aborted as the relay closes. */
  signal: AbortSignal;
  /** A test's. */
  limitMs?: number;
}

/** Sends the message to one device; never rejects. */
export async function sendPush(to: PushTo, vapid: Vapid, by: SendWith): Promise<Sent> {
  if (!isPushAddress(to.endpoint)) return { how: 'failed', why: 'not a push service' };
  const late = AbortSignal.timeout(by.limitMs ?? PUSH_MS);
  try {
    const { status, body } = await by.fetch(to.endpoint, {
      method: 'POST',
      // a service answers itself: one that sends the message elsewhere did not take it
      redirect: 'manual',
      headers: {
        authorization: vapidHeader(to.endpoint, vapid, { now: by.now, subject: `https://${by.host}` }),
        ttl: String(by.ttl),
        urgency: 'high',
        // one that waits at the service is replaced by the next, never shown beside it
        topic: 'tabrika-waits',
        'content-encoding': 'aes128gcm',
        'content-type': 'application/octet-stream',
      },
      body: encrypted(words(by.host), to),
      signal: AbortSignal.any([by.signal, late]),
    });
    // nothing it says is read
    await body?.cancel().catch(() => {});
    if (status >= 200 && status < 300) return { how: 'sent', why: String(status) };
    return {
      how: status === 404 || status === 410 ? 'gone' : 'failed',
      why: status === 0 ? 'redirect' : String(status),
    };
  } catch (error) {
    return { how: 'failed', why: late.aborted ? 'no answer in time' : codeIn(error) };
  }
}

/** The code of an error, its cause's first: its words may hold the address. */
function codeIn(error: unknown): string {
  const { code, cause } = (typeof error === 'object' && error !== null ? error : {}) as Record<string, unknown>;
  const { code: first } = (typeof cause === 'object' && cause !== null ? cause : {}) as Record<string, unknown>;
  return (
    [first, code].find((each): each is string => typeof each === 'string' && /^[A-Z][A-Z0-9_]{1,60}$/.test(each)) ??
    'no answer'
  );
}
