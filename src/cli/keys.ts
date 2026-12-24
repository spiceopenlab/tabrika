// The agent's key (0.12.0), on the agent's own computer: the key a remote pairing proves before the person's Allow
// (src/relay/key-proof.ts), and the browser keys this agent has met. By default `$TABRIKA_HOME/agent.key`, an ECDSA
// P-256 private key in PKCS#8 PEM, made on first use by an exclusive create, the person's alone (mode 600; on Windows an
// access list of the person and SYSTEM), and refused when others can read it, as a token file is. `--key <file>` names
// another such file; `--key-signer <socket>` a program that holds the key and signs for it, reached on a Unix socket of
// mode 600 in a folder of mode 700 that the person owns: one line `{"sign":"<base64url of the 32-byte value>"}` in, one
// line `{"key":"<SPKI base64url>","sig":"<base64url>"}` out, the signature over `tabrika-keys/1` ‖ `agent` ‖ the value,
// checked here. `known-browsers.json`, beside the key file (in $TABRIKA_HOME with a signer), holds the browser keys this
// agent met, `{fingerprint, key, trusted, since}`; a browser key is trusted only on the person's word, by
// `tabrika pair typed` for the pairing just made (src/cli/pair-steps.ts) or `tabrika keys trust <fingerprint>`. No key
// ever leaves this computer, and none is printed: `tabrika key` prints its fingerprint.
import { createPrivateKey, createPublicKey, generateKeyPairSync, type KeyObject, randomBytes, sign } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { connect } from 'node:net';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import type { SignedKey } from '../../extension/src/protocol.ts';
import { type System, systemOf } from '../platform/system.ts';
import { homeOf } from '../relay/config.ts';
import {
  type AgentSigner,
  fingerprintOf,
  publicKeyOf,
  signedText,
  VALUE_BYTES,
  verifyProof,
} from '../relay/key-proof.ts';
import { othersWhoCanRead, writeSecretFile } from './windows.ts';

/** The key file's name in Tabrika's folder, and the browsers' list beside it. */
export const AGENT_KEY = 'agent.key';
export const KNOWN_BROWSERS = 'known-browsers.json';
/** The most browser keys the list keeps: the oldest untrusted go first. */
export const MAX_BROWSERS = 100;
/** How long a key signer may take to answer. */
export const SIGNER_MS = 10_000;

/** A key problem with the exit status the CLI gives it: 2 for a file or socket to fix, 3 for a signer that signed
 * wrong, 4 for one that did not answer. */
export class KeyError extends Error {
  readonly code: number;
  constructor(code: number, message: string) {
    super(message);
    this.code = code;
  }
}

/** Which key a remote pairing was made with, as its token file records it: a key file or a key signer, each by its
 * absolute path. */
export type KeyRef = { file: string } | { signer: string };

/** The agent's key, as the CLI uses it: what signs, where the token file says it is, and the folder of
 * `known-browsers.json`. */
export interface AgentKey extends AgentSigner {
  readonly ref: KeyRef;
  readonly folder: string;
}

/** A key's fingerprint: the SHA-256 of its SPKI DER form, base64url. */
export const fingerprint = (spki: string | Buffer): string => fingerprintOf(spki);

/** Whether a token file's `keyRef` is one: one absolute path, a key file's or a signer's. */
export function isKeyRef(value: unknown): value is KeyRef {
  if (typeof value !== 'object' || value === null) return false;
  const entries = Object.entries(value);
  if (entries.length !== 1) return false;
  const [[kind, path] = ['', undefined]] = entries;
  return (
    (kind === 'file' || kind === 'signer') &&
    typeof path === 'string' &&
    path.length <= 4096 &&
    !path.includes('\0') &&
    isAbsolute(path)
  );
}

/** Why others may read a secret file, or undefined: on macOS and Linux its mode; on Windows its access list. */
function readableBy(path: string, system: System): string | undefined {
  if (system === 'win32') return othersWhoCanRead(path);
  return (statSync(path).mode & 0o077) !== 0 ? 'others' : undefined;
}

/** Makes a new key file, the person's alone, by an exclusive create: a file already there is never replaced. */
function makeKey(path: string, system: System): void {
  // on Windows Tabrika's folder is made the person's alone by the write itself (windows.ts)
  if (system !== 'win32') mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  try {
    writeSecretFile(path, privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(), { system });
  } catch (error) {
    // another tabrika made it meanwhile: that one is the key
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  }
}

/** The agent's key file: `$TABRIKA_HOME/agent.key` (`home`), made on first use, or the file at `path`, which must be
 * there. Refused when others can read it, or when it is not an ECDSA P-256 key in PKCS#8 PEM. */
export function loadKey(home: string, path?: string, system: System = systemOf()): AgentKey {
  const file = resolve(path ?? join(home, AGENT_KEY));
  if (lstatSync(file, { throwIfNoEntry: false }) === undefined) {
    if (path !== undefined) throw new KeyError(2, `tabrika: there is no key at ${file}`);
    try {
      makeKey(file, system);
    } catch (error) {
      throw new KeyError(2, `tabrika: cannot make ${file}: ${(error as Error).message}`);
    }
  }
  const others = readableBy(file, system);
  if (others !== undefined) {
    throw new KeyError(
      2,
      system === 'win32'
        ? `tabrika: ${file} can be read by others (${others}): remove their access`
        : `tabrika: ${file} can be read by others: chmod 600 it`,
    );
  }
  let privateKey: KeyObject;
  try {
    privateKey = createPrivateKey({ key: readFileSync(file, 'utf8'), format: 'pem' });
  } catch {
    throw new KeyError(2, `tabrika: ${file} is not a private key in PKCS#8 PEM`);
  }
  if (privateKey.asymmetricKeyType !== 'ec' || privateKey.asymmetricKeyDetails?.namedCurve !== 'prime256v1') {
    throw new KeyError(2, `tabrika: ${file} is not an ECDSA P-256 key`);
  }
  const key = createPublicKey(privateKey).export({ type: 'spki', format: 'der' }).toString('base64url');
  return {
    ref: { file },
    folder: dirname(file),
    sign: async (value: Buffer): Promise<SignedKey> => ({
      key,
      sig: sign('sha256', signedText('agent', value), { key: privateKey, dsaEncoding: 'ieee-p1363' }).toString(
        'base64url',
      ),
    }),
  };
}

/** A key signer on a Unix socket: refused unless the socket is mode 600, in a folder of mode 700, both the person's.
 * Its answers are checked as they come: a signature that does not verify, or a reply that is not one, fails the
 * pairing. `home` holds `known-browsers.json`. */
export function signerKey(socket: string, home: string = homeOf(), system: System = systemOf()): AgentKey {
  if (system === 'win32') {
    throw new KeyError(2, 'tabrika: --key-signer is for macOS and Linux: on Windows use --key <file>');
  }
  const path = resolve(socket);
  const reachable = `tabrika: ${path} can be reached by others`;
  const own = process.getuid?.();
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (stat === undefined || !stat.isSocket()) throw new KeyError(2, `tabrika: ${path} is not a socket`);
  if ((stat.mode & 0o077) !== 0 || (own !== undefined && stat.uid !== own)) throw new KeyError(2, reachable);
  const folder = statSync(dirname(path));
  if ((folder.mode & 0o077) !== 0 || (own !== undefined && folder.uid !== own)) throw new KeyError(2, reachable);
  return {
    ref: { signer: path },
    folder: home,
    sign: (value: Buffer) => askSigner(path, value),
  };
}

/** The signature a key signer gives for one value, checked. */
function askSigner(path: string, value: Buffer, ms: number = SIGNER_MS): Promise<SignedKey> {
  if (value.length !== VALUE_BYTES) return Promise.reject(new Error(`tabrika: a signer signs ${VALUE_BYTES} bytes`));
  return new Promise((resolveSigned, reject) => {
    const socket = connect(path);
    let got = Buffer.alloc(0);
    let settled = false;
    const finish = (error: Error | undefined, signed?: SignedKey): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      if (error !== undefined) reject(error);
      else if (signed !== undefined) resolveSigned(signed);
    };
    const silent = (why: string) => new KeyError(4, `tabrika: the key signer at ${path} did not answer: ${why}`);
    const timer = setTimeout(() => finish(silent('it took too long')), ms);
    socket.on('error', (error) => finish(silent(error.message)));
    socket.on('close', () => finish(silent('it closed the socket')));
    socket.on('data', (chunk: Buffer) => {
      got = Buffer.concat([got, chunk]);
      const at = got.indexOf(10);
      if (at < 0) {
        if (got.length > 4096) finish(new KeyError(3, "tabrika: the key signer's answer is not one"));
        return;
      }
      let answer: unknown;
      try {
        answer = JSON.parse(got.subarray(0, at).toString('utf8'));
      } catch {
        return finish(new KeyError(3, "tabrika: the key signer's answer is not one"));
      }
      if (!verifyProof(answer, 'agent', value)) {
        return finish(new KeyError(3, "tabrika: the key signer's signature does not verify"));
      }
      const { key, sig } = answer as SignedKey;
      finish(undefined, { key, sig });
    });
    socket.write(`${JSON.stringify({ sign: value.toString('base64url') })}\n`);
  });
}

/** The key a token file's `keyRef` names, as it is now: a key file must still be there (never made again), and a
 * signer's socket is checked as when it paired. */
export function keyOf(ref: KeyRef, home: string = homeOf(), system: System = systemOf()): AgentKey {
  if ('file' in ref) return loadKey(dirname(ref.file), ref.file, system);
  return signerKey(ref.signer, home, system);
}

/** The key's fingerprint, read by having it sign one random value: a signer shows its key only with a signature. */
export async function keyFingerprint(key: AgentKey): Promise<string> {
  return fingerprint((await key.sign(randomBytes(VALUE_BYTES))).key);
}

// ---------------------------------------------------------------------------------------------------------------------
// The browsers this agent met

/** A browser key this agent met: trusted only once the person said they typed its code. */
export interface KnownBrowser {
  fingerprint: string;
  key: string;
  trusted: boolean;
  since: string;
}

const knownPath = (folder: string): string => join(folder, KNOWN_BROWSERS);

/** The browser keys this agent met, from `known-browsers.json` in `folder`; none when there is no such file. An entry
 * whose key is not in its one form (P-256 SPKI DER, its point uncompressed: key-proof.ts `publicKeyOf`), or whose
 * fingerprint is not its key's, is left out. */
export function knownBrowsers(folder: string): KnownBrowser[] {
  let kept: unknown;
  try {
    kept = JSON.parse(readFileSync(knownPath(folder), 'utf8'));
  } catch {
    return [];
  }
  const list = (kept as { browsers?: unknown })?.browsers;
  if (!Array.isArray(list)) return [];
  return list.filter(
    (entry): entry is KnownBrowser =>
      typeof entry === 'object' &&
      entry !== null &&
      typeof entry.key === 'string' &&
      publicKeyOf(entry.key) !== undefined &&
      entry.fingerprint === fingerprint(entry.key) &&
      typeof entry.trusted === 'boolean' &&
      typeof entry.since === 'string',
  );
}

/** Whether this agent trusts the browser key with this fingerprint. */
export const trusts = (folder: string, browser: string): boolean =>
  knownBrowsers(folder).some((entry) => entry.fingerprint === browser && entry.trusted);

/** Writes the list whole: a new file, the person's alone, renamed over the old one. */
function writeKnown(folder: string, list: KnownBrowser[], system: System): void {
  const path = knownPath(folder);
  const text = `${JSON.stringify({ v: 1, browsers: list }, null, 2)}\n`;
  if (system === 'win32') {
    writeSecretFile(path, text, { system, replace: existsSync(path) });
    return;
  }
  const tmp = `${path}.${process.pid}.tmp`;
  try {
    rmSync(tmp, { force: true });
    writeFileSync(tmp, text, { mode: 0o600, flag: 'wx' });
    renameSync(tmp, path);
  } finally {
    rmSync(tmp, { force: true });
  }
}

/** Keeps a browser key this agent has not met, untrusted: at most MAX_BROWSERS entries, the oldest untrusted dropped
 * first. A key already there is left as it is. */
export function rememberBrowser(folder: string, key: string, now: Date = new Date(), system = systemOf()): void {
  const list = knownBrowsers(folder);
  const id = fingerprint(key);
  if (list.some((entry) => entry.fingerprint === id)) return;
  list.push({ fingerprint: id, key, trusted: false, since: now.toISOString() });
  while (list.length > MAX_BROWSERS) {
    const untrusted = list.filter((entry) => !entry.trusted);
    const pool = untrusted.length > 0 ? untrusted : list;
    const oldest = pool.reduce((a, b) => (Date.parse(b.since) < Date.parse(a.since) ? b : a));
    list.splice(list.indexOf(oldest), 1);
  }
  writeKnown(folder, list, system);
}

/** Marks the browser key with this fingerprint trusted, on the person's word: false when this agent never met it. */
export function trust(folder: string, browser: string, system: System = systemOf()): boolean {
  const list = knownBrowsers(folder);
  const entry = list.find((each) => each.fingerprint === browser);
  if (entry === undefined) return false;
  entry.trusted = true;
  writeKnown(folder, list, system);
  return true;
}

// ---------------------------------------------------------------------------------------------------------------------
// tabrika key, tabrika keys trust

export interface KeysIo {
  home: string;
  out: (line: string) => void;
  err: (line: string) => void;
  system?: System;
}

export const KEY_USAGE = 'usage: tabrika key [--key <file> | --key-signer <socket>]';
export const KEYS_USAGE = 'usage: tabrika keys trust <fingerprint> [--key <file>]';

/** `--key <file>` and `--key-signer <socket>` among `args`, and what is left; a string says what is wrong. */
function keyArgs(args: readonly string[]): { key?: string; signer?: string; rest: string[] } | string {
  const rest: string[] = [];
  const found: { key?: string; signer?: string } = {};
  for (let at = 0; at < args.length; at++) {
    const arg = args[at] ?? '';
    if (arg === '--key' || arg === '--key-signer') {
      const value = args[at + 1];
      if (value === undefined || value.startsWith('--')) return `tabrika: ${arg} needs a value`;
      if (arg === '--key') found.key = value;
      else found.signer = value;
      at++;
    } else rest.push(arg);
  }
  if (found.key !== undefined && found.signer !== undefined) return 'tabrika: --key or --key-signer, not both';
  return { ...found, rest };
}

/** The key the options name: `--key`, `--key-signer`, or the default one in `home`. */
export function chosenKey(
  options: { key?: string; signer?: string },
  home: string,
  system: System = systemOf(),
): AgentKey {
  if (options.signer !== undefined) return signerKey(options.signer, home, system);
  return loadKey(home, options.key, system);
}

/** `tabrika key`: prints the agent key's fingerprint (never the key), making the default key on first use. */
export async function keyCommand(args: readonly string[], io: KeysIo): Promise<number> {
  const parsed = keyArgs(args);
  if (typeof parsed === 'string' || parsed.rest.length > 0) {
    io.err(typeof parsed === 'string' ? `${parsed}. ${KEY_USAGE}` : KEY_USAGE);
    return 2;
  }
  try {
    io.out(await keyFingerprint(chosenKey(parsed, io.home, io.system)));
    return 0;
  } catch (error) {
    io.err((error as Error).message);
    return error instanceof KeyError ? error.code : 4;
  }
}

/** `tabrika keys trust <fingerprint>`: trusts a browser key this agent met, once the person said they typed its code. */
export function keysCommand(args: readonly string[], io: KeysIo): number {
  const parsed = keyArgs(args);
  if (typeof parsed === 'string' || parsed.signer !== undefined) {
    io.err(typeof parsed === 'string' ? `${parsed}. ${KEYS_USAGE}` : KEYS_USAGE);
    return 2;
  }
  const [verb, browser, ...more] = parsed.rest;
  if (verb !== 'trust' || browser === undefined || more.length > 0 || !/^[A-Za-z0-9_-]{43}$/.test(browser)) {
    io.err(KEYS_USAGE);
    return 2;
  }
  const folder = parsed.key === undefined ? io.home : dirname(resolve(parsed.key));
  try {
    if (!trust(folder, browser, io.system)) {
      io.err(`tabrika: this agent has not paired with a browser of that fingerprint (${knownPath(folder)})`);
      return 1;
    }
  } catch (error) {
    io.err(`tabrika: cannot keep ${knownPath(folder)}: ${(error as Error).message}`);
    return 2;
  }
  io.out('tabrika: this agent trusts that browser now');
  return 0;
}
