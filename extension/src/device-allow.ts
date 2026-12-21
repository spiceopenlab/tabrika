// What a device's passkey signs (0.22.0): one text for each thing the person confirms on it, which the page, the relay
// and the browser that takes an Allow each build for themselves. What is recorded is what this text says, whatever the
// page showed. WebCrypto alone, so Node runs every rule.
import { type Bytes, fromBase64url, joined, toBase64url, utf8 } from './bytes.ts';
import type { PairGrant } from './protocol.ts';

/** How long a browser's number for one Allow is good, once: a page in sight asks a new one well before. */
export const NONCE_MS = 2 * 60_000;
export const NONCE_AGAIN_MS = 90_000;
const NONCE_BYTES = 16;
const HASH_BYTES = 32;

export const newNonce = (): string => toBase64url(crypto.getRandomValues(new Uint8Array(NONCE_BYTES)));
export const isNonce = (nonce: unknown): nonce is string => fromBase64url(nonce)?.length === NONCE_BYTES;

/** The channel a device signs in: the hub's host, this computer's room and key there, the hash of the channel's
 * handshake, and the passkey's id. */
export interface Signing {
  host: string;
  room: string;
  key: string;
  h: string;
  credential: string;
}

/** An Allow as a device signs it. `agent`: the name its link gives; `agentKey`: the fingerprint of the key it proved;
 * `nonce`: the browser's own number, which also names that browser; `name`: what a new agent is kept under. */
export interface DeviceAllow {
  link: string;
  agent: string;
  agentKey: string;
  nonce: string;
  grant: PairGrant;
  name?: string;
}

/** The first change on a Change site of a pairing that device allowed, as it signs it (0.23.0). `agent`: the name its
 * link gave; `nonce`: the browser's own number, which also names that browser. */
export interface DeviceWrite {
  pairing: string;
  agent: string;
  site: string;
  nonce: string;
}

const sha256 = async (bytes: Bytes): Promise<Bytes> => new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));

/** The lines as one text. None may hold a break, or two lists of lines would read the same. */
function text(lines: readonly string[]): string {
  if (lines.some((line) => /[\p{Cc}\p{Zl}\p{Zp}]/u.test(line))) throw new Error('not a line of a statement');
  return lines.join('\n');
}

const lines = (label: string, { host, room, key, h, credential }: Signing): string[] => [
  label,
  host,
  room,
  key,
  h,
  credential,
];

/** The sites as the text holds them, in host order: `crm.example.com=change+skip,docs.example.com=read`. */
function sitesText({ sites, writeNow = [] }: PairGrant): string {
  const order = [...sites].sort((a, b) => (a.host < b.host ? -1 : a.host > b.host ? 1 : 0));
  return order
    .map(({ host, write }) => {
      if (/[=,+\s]/.test(host)) throw new Error('not a site of a statement');
      return `${host}=${write ? (writeNow.includes(host) ? 'change+skip' : 'change') : 'read'}`;
    })
    .join(',');
}

/** What the text of an Allow says. */
export const allowText = (signing: Signing, { link, agent, agentKey, nonce, grant, name = '' }: DeviceAllow): string =>
  text([
    ...lines('tabrika-device-allow/1', signing),
    link,
    agent,
    agentKey,
    nonce,
    sitesText(grant),
    String(grant.forMs),
    name,
  ]);

/** What a passkey signs to allow an agent, and to take another device of the person's off this computer's list. */
export const allowChallenge = async (signing: Signing, allow: DeviceAllow): Promise<Bytes> =>
  sha256(utf8(allowText(signing, allow)));
export const removeChallenge = async (signing: Signing, other: string): Promise<Bytes> =>
  sha256(utf8(text([...lines('tabrika-device-remove/1', signing), other])));

/** What the text of a first change says, and what a passkey signs to allow it. */
export const writeText = (signing: Signing, { pairing, agent, site, nonce }: DeviceWrite): string =>
  text([...lines('tabrika-device-write/1', signing), pairing, agent, site, nonce]);
export const writeChallenge = async (signing: Signing, write: DeviceWrite): Promise<Bytes> =>
  sha256(utf8(writeText(signing, write)));

/** What a passkey signs to enter the page: it ties the person to the channel the page opened. */
export async function enterChallenge(h: string): Promise<Bytes> {
  const hash = fromBase64url(h);
  if (hash?.length !== HASH_BYTES) throw new Error('not a channel');
  return sha256(joined(utf8('tabrika-device-enter/1'), hash));
}
