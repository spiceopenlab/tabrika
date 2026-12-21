// How a phone or another browser the person adds proves which invite it came from (0.21.0). The extension that made the
// invite and the page a hub serves share this file: what each side signs under the invite, the code both show, and what
// a passkey's key must be. The invite's secret never reaches the relay, so the relay and the hub can pass these messages
// on and cannot make one. Nothing here is Chrome's or the page's own: WebCrypto alone, so Node runs every rule.
import { type Bytes, fromBase64url, joined, toBase64url, utf8 } from './bytes.ts';

/** How long an invite stands. */
export const INVITE_MS = 5 * 60_000;
/** The codes that match no device: at this many, the invite ends. */
export const WRONG_CODES = 3;
/** The passkeys, and the messages of theirs, one invite takes: one more ends it. */
export const PASSKEYS = 3;
export const KNOCKS = 6;
/** The longest name of a device, in characters. */
export const DEVICE_NAME_MAX = 40;
/** The two kinds of key a passkey may have, by their COSE numbers: ECDSA P-256, and RSA with SHA-256. */
export const ES256 = -7;
export const RS256 = -257;
export type PasskeyAlg = typeof ES256 | typeof RS256;

const SECRET_BYTES = 16;
const SALT_BYTES = 16;
const HASH_BYTES = 32;
const CREDENTIAL_MIN = 16;
const CREDENTIAL_MAX = 1023;
const KEY_MAX = 1024;
/** Base64url of `bytes` bytes is this long. */
const textOf = (bytes: number): number => Math.ceil((bytes * 4) / 3);

const HMAC = { name: 'HMAC', hash: 'SHA-256' } as const;
const EC = { name: 'ECDSA', namedCurve: 'P-256' } as const;
const RSA = { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' } as const;
/** RSA keys: 2048 to 4096 bits, and the exponent 65537 alone. */
const RSA_MIN = 2048;
const RSA_MAX = 4096;
const RSA_EXPONENT = '1,0,1';

/** An invite, as the extension that made it and the device that opened its link hold it. `room` and `key` are the
 * relay's, 22 and 43 characters; `secret`, 16 bytes, is the extension's own. */
export interface Invite {
  host: string;
  room: string;
  key: string;
  secret: Bytes;
}

/** What a device says of itself as it asks to be added. `credential`: its passkey's id; `key`: the passkey's public key,
 * SPKI DER; both base64url. `shared`: the passkey may be on the person's other devices too. */
export interface DeviceFacts {
  name: string;
  credential: string;
  alg: number;
  key: string;
  shared: boolean;
}

// ---- the invite's link ---------------------------------------------------------------------------------------------

/** A new invite's secret, or a new code's salt: 16 random bytes. */
export const newSecret = (): Bytes => crypto.getRandomValues(new Uint8Array(SECRET_BYTES));
export const newSalt = (): Bytes => crypto.getRandomValues(new Uint8Array(SALT_BYTES));

const ROOM = /^[A-Za-z0-9_-]{22}$/;
const RELAY_KEY = /^[A-Za-z0-9_-]{43}$/;
/** The longest link the page shows as a code a phone's camera reads easily. */
const LINK_MAX = 300;

/** The link of an invite. `name` is the hub's name as this person saved it, left out of a link it would make too long. */
export function inviteLink({ host, room, key, secret }: Invite, name?: string): string {
  const link = `https://${host}/add#${room}.${key}.${toBase64url(secret)}`;
  const named = name === undefined || name === '' ? link : `${link}.${toBase64url(utf8(name))}`;
  return named.length <= LINK_MAX ? named : link;
}

/** What the part of a link after its `#` says, on the hub `host`; undefined when it is no invite. The name is a hint for
 * the page alone: nothing signs it. */
export function readInvite(host: string, part: string): { invite: Invite; name?: string } | undefined {
  if (part.length > LINK_MAX) return undefined;
  const [room = '', key = '', secretText = '', nameText, ...more] = part.split('.');
  const secret = fromBase64url(secretText);
  const held = fromBase64url(key);
  if (!ROOM.test(room) || fromBase64url(room) === undefined || !RELAY_KEY.test(key) || held === undefined) {
    return undefined;
  }
  if (secret?.length !== SECRET_BYTES || more.length > 0) return undefined;
  const invite: Invite = { host, room, key, secret };
  if (nameText === undefined) return { invite };
  const bytes = fromBase64url(nameText);
  const name = bytes === undefined ? undefined : new TextDecoder().decode(bytes);
  return name !== undefined && plainText(name) ? { invite, name } : { invite };
}

// ---- the proofs ----------------------------------------------------------------------------------------------------

const secretKey = (secret: Bytes) => crypto.subtle.importKey('raw', secret, HMAC, false, ['sign', 'verify']);

/** What a proof covers: its lines, joined by a line feed. No line may hold one, or two lists of lines would read the
 * same: every value here is base64url, a number, a word, a host or a name `goodName` took. */
const covers = (label: string, { host, room, key }: Invite, h: string, lines: readonly string[] = []): Bytes =>
  utf8([label, host, room, key, h, ...lines].join('\n'));

const helloCovers = (invite: Invite, h: string): Bytes => covers('tabrika-device-hello/1', invite, h);
const knockCovers = (invite: Invite, h: string, { credential, alg, key, shared, name }: DeviceFacts): Bytes =>
  covers('tabrika-device/1', invite, h, [credential, String(alg), key, shared ? 'shared' : 'own', name]);

async function prove(secret: Bytes, what: Bytes): Promise<string> {
  return toBase64url(new Uint8Array(await crypto.subtle.sign('HMAC', await secretKey(secret), what)));
}

/** Whether `proof` is the one of `what` under `secret`, in a time that says nothing of where it differs. */
async function proves(secret: Bytes, what: Bytes, proof: unknown): Promise<boolean> {
  const bytes = fromBase64url(proof);
  if (bytes?.length !== HASH_BYTES) return false;
  return crypto.subtle.verify('HMAC', await secretKey(secret), bytes, what);
}

/** `h`, the hash of a channel's handshake, as it is written: base64url of 32 bytes. */
const isHash = (h: unknown): h is string => fromBase64url(h)?.length === HASH_BYTES;

/** The device's first word in its channel: it holds the invite, so a passkey may be made. `h` ties it to that channel. */
export const helloProof = (invite: Invite, h: string): Promise<string> => prove(invite.secret, helloCovers(invite, h));
export const helloHolds = async (invite: Invite, h: unknown, proof: unknown): Promise<boolean> =>
  isHash(h) && proves(invite.secret, helloCovers(invite, h), proof);

/** The device's ask to be added, with all it says of itself. */
export const knockProof = (invite: Invite, h: string, facts: DeviceFacts): Promise<string> =>
  prove(invite.secret, knockCovers(invite, h, facts));

/** Whether a device's ask comes from the invite's own link and its key is one a passkey may have. Every rule but whether
 * the device is known already: true means its facts are what the holder of the invite wrote. */
export async function knockHolds(invite: Invite, h: unknown, facts: DeviceFacts, proof: unknown): Promise<boolean> {
  const { name, credential, alg, key, shared } = facts;
  if (!isHash(h) || !goodName(name) || !isCredential(credential) || typeof shared !== 'boolean') return false;
  if (typeof key !== 'string' || !(await proves(invite.secret, knockCovers(invite, h, facts), proof))) return false;
  return goodKey(alg, key);
}

// ---- what a device may be ------------------------------------------------------------------------------------------

/** Text with no control, format, private or unassigned character and no line or paragraph break. */
const plainText = (text: string): boolean => text !== '' && !/[\p{C}\p{Zl}\p{Zp}]/u.test(text);

/** A device's name, as the person reads it: refused, never repaired, since the proof covers it as it was sent. */
export const goodName = (name: unknown): name is string =>
  typeof name === 'string' && plainText(name) && name.trim() === name && [...name].length <= DEVICE_NAME_MAX;

export function isCredential(credential: unknown): credential is string {
  const size = fromBase64url(credential, textOf(CREDENTIAL_MAX))?.length ?? 0;
  return size >= CREDENTIAL_MIN && size <= CREDENTIAL_MAX;
}

/** Whether `key` is a public key a passkey may have, of the kind `alg` says and in its one form: what the extension
 * holds is what it will check every answer of that device with. */
export async function goodKey(alg: unknown, key: unknown): Promise<boolean> {
  const der = fromBase64url(key, textOf(KEY_MAX));
  if (der === undefined || (alg !== ES256 && alg !== RS256)) return false;
  try {
    const read = await crypto.subtle.importKey('spki', der, alg === ES256 ? EC : RSA, true, ['verify']);
    if (alg === RS256) {
      const { modulusLength, publicExponent } = read.algorithm as unknown as {
        modulusLength: number;
        publicExponent: Uint8Array;
      };
      if (!(modulusLength >= RSA_MIN && modulusLength <= RSA_MAX)) return false;
      if (publicExponent.join(',') !== RSA_EXPONENT) return false;
    }
    return toBase64url(new Uint8Array(await crypto.subtle.exportKey('spki', read))) === key;
  } catch {
    return false; // no key at all, or one of another kind
  }
}

// ---- the code ------------------------------------------------------------------------------------------------------

const DIGITS = 6;

/** The code a device's channel and a salt give, six digits. The extension draws the salt after the device asked, so
 * nobody can try channels until one gives the code they want. */
export async function deviceCode(h: string, salt: string): Promise<string> {
  const [hash, drawn] = [fromBase64url(h), fromBase64url(salt)];
  if (hash?.length !== HASH_BYTES || drawn?.length !== SALT_BYTES) throw new Error('not a channel and a salt');
  const digest = await crypto.subtle.digest('SHA-256', joined(utf8('tabrika-device-code/1'), hash, drawn));
  return String(new DataView(digest).getUint32(0) % 10 ** DIGITS).padStart(DIGITS, '0');
}

/** A code as both screens write it: `482 915`. */
export const shownCode = (code: string): string => `${code.slice(0, DIGITS / 2)} ${code.slice(DIGITS / 2)}`;

/** What a passkey is asked to sign as it is made: it ties the passkey to the channel its page opened. */
export async function passkeyChallenge(h: string): Promise<Bytes> {
  const hash = fromBase64url(h);
  if (hash?.length !== HASH_BYTES) throw new Error('not a channel');
  return new Uint8Array(await crypto.subtle.digest('SHA-256', joined(utf8('tabrika-device-passkey/1'), hash)));
}
