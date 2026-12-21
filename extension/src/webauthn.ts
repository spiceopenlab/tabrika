// A passkey's answer (0.22.0), checked by whoever holds its public key: the relay as a device's page enters and before
// it passes an Allow on, and the extension of the browser that takes the Allow, again and by itself. An answer counts
// for one challenge, on one hub's page, with the person's face, finger or code just checked by the device. WebCrypto
// alone, so Node runs every rule.
import { type Bytes, fromBase64url, joined, utf8 } from './bytes.ts';
import { ES256, RS256 } from './device-knock.ts';

/** What a page sends of a passkey's answer, base64url: `client`, what the browser says of the page that asked; `auth`,
 * what the device says of the person; `sig`, the key's signature over both. */
export interface Assertion {
  client: string;
  auth: string;
  sig: string;
}

/** The passkey that must have answered: its key as its device was added with, and the last count seen of it. */
export interface Passkey {
  alg: number;
  key: string;
  count: number;
}

const HASH_BYTES = 32;
/** What `auth` starts with: the address's hash, one byte of flags, a count of four. */
const AUTH_BYTES = HASH_BYTES + 5;
const [PRESENT, VERIFIED, HAS_KEY, HAS_MORE] = [0x01, 0x04, 0x40, 0x80];
/** The longest of each, as text. */
const CLIENT_MAX = 2732;
const PART_MAX = 1366;

const sha256 = async (bytes: Bytes): Promise<Bytes> => new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
const same = (a: Uint8Array, b: Uint8Array): boolean => a.length === b.length && a.every((byte, at) => byte === b[at]);

/** An answer as it was sent, built of the parts named here alone; undefined for anything of another shape. */
export function assertionIn(value: unknown): Assertion | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const { client, auth, sig } = value as Record<string, unknown>;
  if (typeof client !== 'string' || typeof auth !== 'string' || typeof sig !== 'string') return undefined;
  if (!fromBase64url(client, CLIENT_MAX)?.length || !fromBase64url(sig, PART_MAX)?.length) return undefined;
  return (fromBase64url(auth, PART_MAX)?.length ?? 0) >= AUTH_BYTES ? { client, auth, sig } : undefined;
}

/** Whether the browser says a page of this very hub asked, for this challenge, with no other site around it. */
function askedHere(client: Bytes, host: string, challenge: Bytes): boolean {
  let said: unknown;
  try {
    said = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(client));
  } catch {
    return false;
  }
  if (typeof said !== 'object' || said === null) return false;
  const { type, challenge: signed, origin, crossOrigin, topOrigin } = said as Record<string, unknown>;
  const answered = fromBase64url(signed);
  return (
    type === 'webauthn.get' &&
    answered !== undefined &&
    same(answered, challenge) &&
    origin === `https://${host}` &&
    (crossOrigin === undefined || crossOrigin === false) &&
    topOrigin === undefined
  );
}

/** An ECDSA P-256 signature as a passkey writes it (DER: two whole numbers), as WebCrypto reads it: 32 bytes each.
 * Undefined for any other form of the same two numbers. */
function plainSignature(der: Bytes): Bytes | undefined {
  const whole = new Uint8Array(64);
  if (der[0] !== 0x30 || der[1] !== der.length - 2) return undefined;
  let at = 2;
  for (const end of [32, 64]) {
    const size = der[at + 1] ?? 0;
    const number = der.subarray(at + 2, at + 2 + size);
    if (der[at] !== 0x02 || size === 0 || number.length !== size) return undefined;
    // the shortest form of a number that is not below zero: one zero byte before a high bit, and never else
    const [first = 0, second = 0] = number;
    if (first >= 0x80 || (first === 0 && second < 0x80)) return undefined;
    const value = first === 0 ? number.subarray(1) : number;
    if (value.length > 32) return undefined;
    whole.set(value, end - value.length);
    at += 2 + size;
  }
  return at === der.length ? whole : undefined;
}

async function signed({ alg, key }: Passkey, sig: Bytes, what: Bytes): Promise<boolean> {
  const spki = fromBase64url(key, PART_MAX);
  if (spki === undefined) return false;
  if (alg === ES256) {
    const plain = plainSignature(sig);
    const read = await crypto.subtle.importKey('spki', spki, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify']);
    return plain !== undefined && crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, read, plain, what);
  }
  if (alg !== RS256) return false;
  const kind = { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' };
  return crypto.subtle.verify(
    kind.name,
    await crypto.subtle.importKey('spki', spki, kind, false, ['verify']),
    sig,
    what,
  );
}

/** The count to keep once this passkey answered this challenge on the hub's own page, with the person checked; undefined
 * when any of it does not hold. A passkey kept on several devices counts nothing (0): only the challenge, used once,
 * stops its answer from being sent twice. */
export async function assertionHolds(
  passkey: Passkey,
  host: string,
  challenge: Bytes,
  { client, auth, sig }: Assertion,
): Promise<{ count: number } | undefined> {
  const [said, told, signature] = [
    fromBase64url(client, CLIENT_MAX),
    fromBase64url(auth, PART_MAX),
    fromBase64url(sig, PART_MAX),
  ];
  if (said === undefined || told === undefined || signature === undefined) return undefined;
  if (challenge.length !== HASH_BYTES || !askedHere(said, host, challenge) || told.length < AUTH_BYTES)
    return undefined;
  if (!same(told.subarray(0, HASH_BYTES), await sha256(utf8(host)))) return undefined;
  const flags = told[HASH_BYTES] ?? 0;
  if ((flags & PRESENT) === 0 || (flags & VERIFIED) === 0 || (flags & HAS_KEY) !== 0) return undefined;
  if ((flags & HAS_MORE) === 0 && told.length !== AUTH_BYTES) return undefined;
  const count = new DataView(told.buffer, told.byteOffset).getUint32(HASH_BYTES + 1);
  if ((count !== 0 || passkey.count !== 0) && count <= passkey.count) return undefined;
  try {
    return (await signed(passkey, signature, joined(told, await sha256(said)))) ? { count } : undefined;
  } catch {
    return undefined; // a key or a signature WebCrypto cannot read
  }
}
