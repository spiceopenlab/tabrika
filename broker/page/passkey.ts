// What the hub's page asks of its browser for a passkey, and what it reads of the answer. One is made as a device is
// added (0.21.0); from then on it answers for the person (0.22.0): which computer it is of, that they are here, and each
// thing they allow. Always with their face, finger or code, which the device checks and the page never sees.
import { type Bytes, fromBase64url, joined, toBase64url } from '../../extension/src/bytes.ts';
import {
  type DeviceFacts,
  ES256,
  goodKey,
  type Invite,
  isCredential,
  RS256,
} from '../../extension/src/device-knock.ts';
import { type Assertion, assertionIn } from '../../extension/src/webauthn.ts';

/** What a browser made as a passkey, as far as this page reads it. */
export interface MadePasskey {
  rawId: ArrayBuffer;
  response: {
    getPublicKey(): ArrayBuffer | null;
    getPublicKeyAlgorithm(): number;
    getAuthenticatorData(): ArrayBuffer;
  };
}

/** What a browser gives as a passkey's answer. `userHandle`: what the passkey was made with, from one the person picked
 * themselves. */
export interface PasskeyAnswer {
  rawId: ArrayBuffer;
  response: {
    clientDataJSON: ArrayBuffer;
    authenticatorData: ArrayBuffer;
    signature: ArrayBuffer;
    userHandle: ArrayBuffer | null;
  };
}

/** What is asked of the browser. `signal` takes the ask back when it means nothing any more. */
export interface NewPasskey {
  publicKey: PublicKeyCredentialCreationOptions;
  signal: AbortSignal;
}
export interface OldPasskey {
  publicKey: PublicKeyCredentialRequestOptions;
  signal: AbortSignal;
}

export type PasskeyFacts = Omit<DeviceFacts, 'name'>;

/** The flags of a passkey's authenticator data (WebAuthn, 6.1): the person was checked; it may be on other devices. */
const FLAGS_AT = 32;
const VERIFIED = 0x04;
const SHARED = 0x08;
/** The 16 random bytes keep a second device of the same person from writing over the first one's passkey. */
const OWN_BYTES = 16;

const day = (now: number): string =>
  new Date(now).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' });

/** A new passkey, which this device keeps and checks its person for, tied to this channel. What it is made with names
 * the computer: `computerIn` reads it back. */
export function passkeyOptions(
  invite: Invite,
  hub: string,
  challenge: Bytes,
  now: number,
): PublicKeyCredentialCreationOptions {
  const [room, key] = [fromBase64url(invite.room), fromBase64url(invite.key)];
  if (room === undefined || key === undefined) throw new Error('not an invite');
  const name = `${hub}, ${day(now)}`;
  return {
    rp: { id: invite.host, name: 'Tabrika' },
    user: { id: joined(room, key, crypto.getRandomValues(new Uint8Array(OWN_BYTES))), name, displayName: name },
    challenge,
    pubKeyCredParams: [
      { type: 'public-key', alg: ES256 },
      { type: 'public-key', alg: RS256 },
    ],
    authenticatorSelection: { residentKey: 'required', requireResidentKey: true, userVerification: 'required' },
    attestation: 'none',
  };
}

/** What the computer needs of a new passkey, or why it is not one this page may use. */
export async function passkeyFacts({
  rawId,
  response,
}: MadePasskey): Promise<PasskeyFacts | 'unverified' | 'other-key'> {
  const flags = new Uint8Array(response.getAuthenticatorData())[FLAGS_AT] ?? 0;
  if ((flags & VERIFIED) === 0) return 'unverified';
  const credential = toBase64url(new Uint8Array(rawId));
  const [alg, der] = [response.getPublicKeyAlgorithm(), response.getPublicKey()];
  const key = der === null ? '' : toBase64url(new Uint8Array(der));
  if (!isCredential(credential) || !(await goodKey(alg, key))) return 'other-key';
  return { credential, alg, key, shared: (flags & SHARED) !== 0 };
}

/** An answer of the passkey `credential`; with none named, of any of this hub's the person picks. */
export function answerOptions(host: string, challenge: Bytes, credential?: string): PublicKeyCredentialRequestOptions {
  const id = credential === undefined ? undefined : fromBase64url(credential, credential.length);
  return {
    rpId: host,
    challenge,
    userVerification: 'required',
    allowCredentials: id === undefined ? [] : [{ type: 'public-key', id }],
  };
}

/** What the computer checks of an answer (extension/src/webauthn.ts); undefined when no passkey of Tabrika's gave it. */
export function answerOf({ response }: PasskeyAnswer): Assertion | undefined {
  const text = (bytes: ArrayBuffer): string => toBase64url(new Uint8Array(bytes));
  return assertionIn({
    client: text(response.clientDataJSON),
    auth: text(response.authenticatorData),
    sig: text(response.signature),
  });
}

const [ROOM_BYTES, KEY_BYTES] = [16, 32];

/** The computer the picked passkey was made for: its room on this hub, and its key there. */
export function computerIn({
  rawId,
  response,
}: PasskeyAnswer): { room: string; key: string; credential: string } | undefined {
  const made = new Uint8Array(response.userHandle ?? new ArrayBuffer(0));
  const credential = toBase64url(new Uint8Array(rawId));
  if (made.length !== ROOM_BYTES + KEY_BYTES + OWN_BYTES || !isCredential(credential)) return undefined;
  return {
    room: toBase64url(made.subarray(0, ROOM_BYTES)),
    key: toBase64url(made.subarray(ROOM_BYTES, ROOM_BYTES + KEY_BYTES)),
    credential,
  };
}
