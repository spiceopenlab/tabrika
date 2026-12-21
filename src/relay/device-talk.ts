// What a device's page and this computer's relay say to each other inside their channel (noise.ts, 0.21.0): one JSON
// object a message, each read whole by one of the two functions here. A message neither side knows, or one with a part
// missing or of another shape, is undefined, and whoever read it closes the connection. One module for Node and the
// page: nothing of `node:`.
import { fromBase64url } from '../../extension/src/bytes.ts';
import { type DeviceFacts, goodName, isCredential } from '../../extension/src/device-knock.ts';

/** The longest message, in bytes. */
export const TALK_MAX = 32 * 1024;

/** Why an invite is over, as its device hears it: its five minutes passed, too many wrong codes, too many devices, the
 * person stopped it, or another device was added with it. */
export const OVER_WHY = ['late', 'tries', 'devices', 'stopped', 'taken'] as const;
export type OverWhy = (typeof OVER_WHY)[number];

/** What the page says. `hello`: it holds the invite; `knock`: its passkey is made and it asks to be added. */
export type FromDevice = { t: 'hello'; proof: string } | ({ t: 'knock'; proof: string } & DeviceFacts);

/** What the relay says. `ready`: the invite stands until then (ISO 8601), so a passkey may be made; `code`: the salt of
 * the code both screens show; `added`: the person added it; `over`: the invite is over. */
export type ToDevice =
  { t: 'ready'; until: string } | { t: 'code'; salt: string } | { t: 'added' } | { t: 'over'; why: OverWhy };

const PROOF_BYTES = 32;
const SALT_BYTES = 16;
/** The longest public key, SPKI DER in base64url: device-knock.ts reads it whole. */
const KEY_TEXT_MAX = 1366;
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/;

const isBytes = (text: unknown, size: number): text is string => fromBase64url(text)?.length === size;

function parsed(message: Uint8Array): Record<string, unknown> | undefined {
  if (message.length > TALK_MAX) return undefined;
  try {
    const value: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(message));
    return typeof value === 'object' && value !== null && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

/** A message as it goes into the channel. */
export const said = (message: FromDevice | ToDevice): Uint8Array<ArrayBuffer> =>
  new TextEncoder().encode(JSON.stringify(message));

/** What a page said, built of the parts named here alone. */
export function fromDevice(message: Uint8Array): FromDevice | undefined {
  const { t, proof, name, credential, alg, key, shared } = parsed(message) ?? {};
  if (!isBytes(proof, PROOF_BYTES)) return undefined;
  if (t === 'hello') return { t, proof };
  if (t !== 'knock' || !goodName(name) || !isCredential(credential) || typeof shared !== 'boolean') return undefined;
  if (typeof alg !== 'number' || !Number.isInteger(alg)) return undefined;
  if (typeof key !== 'string' || key === '' || fromBase64url(key, KEY_TEXT_MAX) === undefined) return undefined;
  return { t, proof, name, credential, alg, key, shared };
}

/** What the relay said, built of the parts named here alone. */
export function toDevice(message: Uint8Array): ToDevice | undefined {
  const { t, until, salt, why } = parsed(message) ?? {};
  if (t === 'ready' && typeof until === 'string' && ISO.test(until)) return { t, until };
  if (t === 'code' && isBytes(salt, SALT_BYTES)) return { t, salt };
  if (t === 'added') return { t };
  const known = OVER_WHY.find((each) => each === why);
  return t === 'over' && known !== undefined ? { t, why: known } : undefined;
}
