// Bytes as text, and text as bytes: base64url in its one form. Shared by the extension, the relay and the page a hub
// serves, so nothing here is Chrome's, Node's or the page's own.

/** Bytes whose memory is their own: what WebCrypto takes. */
export type Bytes = Uint8Array<ArrayBuffer>;

/** The longest text read, unless the caller names another: no key, signature or value of a proof is near this long. */
const TEXT_MAX = 1024;

/** Bytes as base64url, with no padding. */
export function toBase64url(bytes: Uint8Array): string {
  let text = '';
  for (const byte of bytes) text += String.fromCharCode(byte);
  return btoa(text).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/** The bytes of a base64url text in its one form (no padding, no other alphabet, no stray bits); else undefined. */
export function fromBase64url(text: unknown, max: number = TEXT_MAX): Bytes | undefined {
  if (typeof text !== 'string' || text.length > max || !/^[A-Za-z0-9_-]*$/.test(text) || text.length % 4 === 1) {
    return undefined;
  }
  const binary = atob(text.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (text.length % 4)) % 4));
  const bytes = new Uint8Array(binary.length);
  for (let at = 0; at < binary.length; at += 1) bytes[at] = binary.charCodeAt(at);
  return toBase64url(bytes) === text ? bytes : undefined;
}

/** Whole lists of bytes, one after the other. */
export function joined(...parts: readonly Uint8Array[]): Bytes {
  const all = new Uint8Array(parts.reduce((size, part) => size + part.length, 0));
  let at = 0;
  for (const part of parts) {
    all.set(part, at);
    at += part.length;
  }
  return all;
}

export const utf8 = (text: string): Bytes => new TextEncoder().encode(text);
