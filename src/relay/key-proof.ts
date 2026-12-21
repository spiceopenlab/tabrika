// The key proof (0.12.0): each agent and each browser profile holds a key of its own, made on its own computer with no
// organisation behind it, and a remote pairing's first connection proves both before the person's Allow. After the TLS
// handshake with the link's key, the agent offers the ALPN protocol `tabrika-keys/1`; when the relay picks it, three
// frames run on the TLS socket before it reaches the relay's HTTP server, each one line of JSON ending `\n`, at most
// 4 KiB, read within 10 s, the bytes after the last frame handed on as they came:
//
//   agent → relay  keyProof1 {key, sig, commit}         commit = SHA-256(Na), Na a fresh 32-byte nonce
//   relay → agent  keyProof2 {key, sig, nonce, knows}   the browser's key and signature, a fresh Nb, and whether the
//                                                       browser saved the agent's key
//   agent → relay  keyProof3 {nonce, knows}             Na, checked against `commit`, and whether the agent trusts the
//                                                       browser's key
//
// Each `sig` signs `tabrika-keys/1` ‖ the role (`agent` or `browser`) ‖ the value the connection exports (label
// `EXPORTER-tabrika-known-keys`, 32 bytes), ECDSA P-256 with SHA-256 in IEEE P1363 form (r‖s): a signature binds to one
// connection, and the role stops one side's signature passing as the other's. A key travels as SPKI DER, base64url,
// its point uncompressed (the one form taken), and its fingerprint is the SHA-256 of that form, base64url. The code
// the person types at first contact is the first 4 bytes of SHA-256(`tabrika-code/1` ‖ exported value ‖ Na ‖ Nb),
// big-endian, mod 1,000,000: the agent commits to Na before it sees Nb, so a party in the middle that picks its TLS
// share wins once in a million per link. Each later connection of a pairing made with a proof sends one frame,
// `keyProof {key, sig}`, with no nonce.
//
// Both ends are here (the relay's and the agent's), and the card a remote link shows while it waits (`KeyCard`).
import { createHash, createPublicKey, type KeyObject, randomBytes, timingSafeEqual, verify } from 'node:crypto';
import type { Duplex } from 'node:stream';
import type { TLSSocket } from 'node:tls';
import type { KeyVerdict, PairCard, SignedKey } from '../../extension/src/protocol.ts';

/** The ALPN protocol of the key proof; `http/1.1` beside it is what a connection runs without it. */
export const KEYS_ALPN = 'tabrika-keys/1';
export const HTTP_ALPN = 'http/1.1';
/** What the agent offers on a link's first connection and on every connection of a pairing bound to a key. */
export const AGENT_ALPN: readonly string[] = [KEYS_ALPN, HTTP_ALPN];
/** The label of the value each connection exports for the key proof. */
export const EXPORTER = 'EXPORTER-tabrika-known-keys';
/** The exported value's length, and each nonce's. */
export const VALUE_BYTES = 32;
/** The longest frame, its `\n` included. */
export const FRAME_BYTES = 4096;
/** How long a frame may take to come. */
export const FRAME_MS = 10_000;
/** The first extension version that answers the key proof's requests: an older one pairs as before, with the number. */
export const KEYS_SINCE = '0.12.0';
/** How many codes the person may type before the link ends. */
export const CODE_TRIES = 3;

export type Role = 'agent' | 'browser';

const SIGNED = Buffer.from('tabrika-keys/1');
const CODED = Buffer.from('tabrika-code/1');
const B64URL = /^[A-Za-z0-9_-]+$/;

const sha256 = (...parts: Buffer[]): Buffer => {
  const hash = createHash('sha256');
  for (const part of parts) hash.update(part);
  return hash.digest();
};

/** A base64url text's bytes; undefined when it is not one, or not `bytes` long. */
function bytesOf(text: unknown, bytes?: number): Buffer | undefined {
  if (typeof text !== 'string' || text.length > FRAME_BYTES || !B64URL.test(text)) return undefined;
  const value = Buffer.from(text, 'base64url');
  if (value.toString('base64url') !== text) return undefined; // one form only
  return bytes === undefined || value.length === bytes ? value : undefined;
}

/** The value a connection exports for the key proof: 32 bytes, the same at both ends of one TLS connection only. */
export const exportedValue = (socket: TLSSocket): Buffer =>
  socket.exportKeyingMaterial(VALUE_BYTES, EXPORTER, Buffer.alloc(0));

/** What a key signs: `tabrika-keys/1` ‖ its role ‖ the 32-byte exported value, and never anything else. */
export function signedText(role: Role, exported: Buffer): Buffer {
  if (exported.length !== VALUE_BYTES) throw new Error(`tabrika: an exported value is ${VALUE_BYTES} bytes`);
  return Buffer.concat([SIGNED, Buffer.from(role), exported]);
}

/** A key's fingerprint: the SHA-256 of its SPKI DER form, base64url. */
export function fingerprintOf(spki: string | Buffer): string {
  const der = typeof spki === 'string' ? Buffer.from(spki, 'base64url') : spki;
  return sha256(der).toString('base64url');
}

/** The length of a P-256 key's SPKI DER with its point uncompressed, and where that point's 0x04 stands in it. */
const SPKI_BYTES = 91;
const POINT_AT = 26;

/** An ECDSA P-256 public key from its SPKI DER form, base64url; undefined when it is anything else. */
export function publicKeyOf(spki: unknown): KeyObject | undefined {
  const der = bytesOf(spki);
  // the single form: the point uncompressed (0x04), as Node and WebCrypto write a P-256 key, so one key has one
  // fingerprint. Node reads the compressed form of the same key too, and writes it back compressed: never taken.
  if (der === undefined || der.length !== SPKI_BYTES || der[POINT_AT] !== 0x04) return undefined;
  try {
    const key = createPublicKey({ key: der, format: 'der', type: 'spki' });
    if (key.asymmetricKeyType !== 'ec' || key.asymmetricKeyDetails?.namedCurve !== 'prime256v1') return undefined;
    // and byte for byte as Node writes it: no other encoding of the same key and curve
    return key.export({ type: 'spki', format: 'der' }).equals(der) ? key : undefined;
  } catch {
    return undefined;
  }
}

/** Whether `frame` holds a key and its signature, by `role`, over this exported value. */
export function verifyProof(frame: unknown, role: Role, exported: Buffer): boolean {
  if (typeof frame !== 'object' || frame === null || exported.length !== VALUE_BYTES) return false;
  const { key, sig } = frame as Partial<SignedKey>;
  const publicKey = publicKeyOf(key);
  const signature = bytesOf(sig, 64);
  if (publicKey === undefined || signature === undefined) return false;
  try {
    return verify('sha256', signedText(role, exported), { key: publicKey, dsaEncoding: 'ieee-p1363' }, signature);
  } catch {
    return false;
  }
}

/** The code at first contact, six digits: the first 4 bytes of SHA-256(`tabrika-code/1` ‖ exported ‖ Na ‖ Nb), big-endian,
 * mod 1,000,000. */
export function codeFrom(exported: Buffer, na: Buffer, nb: Buffer): string {
  return String(sha256(CODED, exported, na, nb).readUInt32BE(0) % 1_000_000).padStart(6, '0');
}

/** A code as people read it: "123 456". */
export const spacedCode = (code: string): string => `${code.slice(0, 3)} ${code.slice(3)}`;

/** Whether a typed code (spaces dropped) is this code. */
export function sameCode(typed: unknown, code: string | undefined): boolean {
  if (typeof typed !== 'string' || code === undefined) return false;
  const digits = typed.replace(/\s/g, '');
  if (!/^\d{6}$/.test(digits)) return false;
  return timingSafeEqual(Buffer.from(digits), Buffer.from(code));
}

// ---------------------------------------------------------------------------------------------------------------------
// Frames

/** A frame that did not come as one: closed, late, too long, or not JSON. The agent may try a new connection. */
export class FrameError extends Error {}

/** One frame from the socket: a line of JSON, its `\n` within FRAME_BYTES, the bytes after it left in the socket, which
 * is left paused for whatever reads it next. */
export function readFrame(socket: Duplex, ms: number = FRAME_MS): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    let got = Buffer.alloc(0);
    const done = (error: Error | undefined, value?: Record<string, unknown>, rest?: Buffer): void => {
      clearTimeout(timer);
      socket.off('data', onData);
      socket.off('close', onEnd);
      socket.off('end', onEnd);
      socket.off('error', onEnd);
      socket.pause();
      if (rest !== undefined && rest.length > 0) socket.unshift(rest);
      if (error !== undefined) reject(error);
      else resolve(value ?? {});
    };
    const onData = (chunk: Buffer): void => {
      got = Buffer.concat([got, chunk]);
      const at = got.indexOf(10);
      if (at < 0) {
        if (got.length >= FRAME_BYTES) done(new FrameError('a frame longer than 4 KiB'));
        return;
      }
      if (at + 1 > FRAME_BYTES) {
        done(new FrameError('a frame longer than 4 KiB'));
        return;
      }
      let value: unknown;
      try {
        value = JSON.parse(got.subarray(0, at).toString('utf8'));
      } catch {
        done(new FrameError('a frame that is not JSON'));
        return;
      }
      if (typeof value !== 'object' || value === null || Array.isArray(value)) {
        done(new FrameError('a frame that is not an object'));
        return;
      }
      done(undefined, value as Record<string, unknown>, got.subarray(at + 1));
    };
    const onEnd = (): void => done(new FrameError('the connection closed before its frame'));
    const timer = setTimeout(() => done(new FrameError('a frame that came too late')), ms);
    socket.on('data', onData);
    socket.once('close', onEnd);
    socket.once('end', onEnd);
    socket.once('error', onEnd);
    socket.resume();
  });
}

/** Writes one frame. */
export function writeFrame(socket: Duplex, frame: Record<string, unknown>): void {
  socket.write(`${JSON.stringify(frame)}\n`);
}

// ---------------------------------------------------------------------------------------------------------------------
// The agent's end

/** What signs for the agent: its key file, or a key signer (src/cli/keys.ts). It signs `tabrika-keys/1` ‖ `agent` ‖ the
 * value, and gives its key with the signature. */
export interface AgentSigner {
  sign(value: Buffer): Promise<SignedKey>;
}

/** The browser's frame did not check: its signature, its nonce or its form. Nothing pairs. */
export class BrowserProofError extends Error {}

/** What the agent learned from the three frames. */
export interface AgentProof {
  /** The agent's key, as it showed it. */
  agentKey: string;
  /** The browser profile's key, and its fingerprint. */
  browserKey: string;
  browserFingerprint: string;
  /** The browser saved the agent's key (its own word: it can add a code, never remove one). */
  browserKnows: boolean;
  /** The agent said it trusts the browser's key. */
  agentKnows: boolean;
  /** The code, six digits: shown unless both sides know each other. */
  code: string;
}

/** Whether the code is skipped: only when each side knows the other, each by its own store. */
export const knownBothWays = (proof: { agentKnows: boolean; browserKnows: boolean }): boolean =>
  proof.agentKnows && proof.browserKnows;

/** The agent's half of a link's first connection: the three frames, the agent deciding its own `knows` from its own
 * store (`trusts`, asked with the browser key's fingerprint). Throws a FrameError when the connection fails, a
 * BrowserProofError when the browser's frame does not check. */
export async function agentProof(
  socket: TLSSocket,
  signer: AgentSigner,
  trusts: (fingerprint: string) => boolean,
  ms: number = FRAME_MS,
): Promise<AgentProof> {
  const exported = exportedValue(socket);
  const na = randomBytes(VALUE_BYTES);
  const own = await signer.sign(exported);
  writeFrame(socket, { frame: 'keyProof1', key: own.key, sig: own.sig, commit: sha256(na).toString('base64url') });
  const second = await readFrame(socket, ms);
  const nb = bytesOf(second.nonce, VALUE_BYTES);
  if (second.frame !== 'keyProof2' || nb === undefined || typeof second.knows !== 'boolean') {
    throw new BrowserProofError("tabrika: the browser's answer to the key proof is not one; nothing is paired");
  }
  if (!verifyProof(second, 'browser', exported)) {
    throw new BrowserProofError("tabrika: the browser's signature does not verify; nothing is paired");
  }
  const browserKey = String(second.key);
  const browserFingerprint = fingerprintOf(browserKey);
  const agentKnows = trusts(browserFingerprint);
  writeFrame(socket, { frame: 'keyProof3', nonce: na.toString('base64url'), knows: agentKnows });
  return {
    agentKey: own.key,
    browserKey,
    browserFingerprint,
    browserKnows: second.knows,
    agentKnows,
    code: codeFrom(exported, na, nb),
  };
}

/** The key signer gave another key than the one a pairing was made with. */
export const SIGNER_OTHER_KEY = "tabrika: the key signer gave another key than this pairing's";

/** The signer's key is not the pairing's: nothing is sent. */
export class OtherKeyError extends Error {}

/** A later connection's one frame, signed by the agent's key; with `expected`, a key of another fingerprint is refused
 * before anything is sent. */
export async function sendLaterProof(socket: TLSSocket, signer: AgentSigner, expected?: string): Promise<void> {
  const own = await signer.sign(exportedValue(socket));
  if (expected !== undefined && fingerprintOf(own.key) !== expected) throw new OtherKeyError(SIGNER_OTHER_KEY);
  writeFrame(socket, { frame: 'keyProof', key: own.key, sig: own.sig });
}

// ---------------------------------------------------------------------------------------------------------------------
// The relay's end

/** What the browser profile answers the relay's `signExporter`. */
export type BrowserAnswer = SignedKey & { verdict: KeyVerdict };

/** How the relay's half of a first connection ended: `proved`; `bad` (a signature, the frame's form or Na against its
 * commit did not check: the pairing ends, `signature-bad`); `lost` (the connection failed or was late: the agent may
 * connect again); `unanswered` (the browser did not sign, or signed wrong). */
export type RelayProof =
  | {
      kind: 'proved';
      agentKey: string;
      agentFingerprint: string;
      verdict: KeyVerdict;
      agentKnows: boolean;
      code: string;
    }
  | { kind: 'bad' | 'lost' | 'unanswered'; why: string };

function validVerdict(verdict: unknown): verdict is KeyVerdict {
  if (typeof verdict !== 'object' || verdict === null) return false;
  const { kind, name, since } = verdict as Record<string, unknown>;
  if (kind === 'unsaved') return true;
  if (kind === 'clash') return typeof name === 'string' && name !== '';
  return kind === 'saved' && typeof name === 'string' && name !== '' && typeof since === 'string';
}

/** Whether a browser profile's answer holds: its own signature over this exported value, and a verdict of the right
 * form. */
export const answerHolds = (answer: unknown, exported: Buffer): answer is BrowserAnswer =>
  verifyProof(answer, 'browser', exported) && validVerdict((answer as Partial<BrowserAnswer>).verdict);

/** The relay's half of a link's first connection: reads `keyProof1`, asks the browser profile to sign the same value
 * (`ask`, the extension's `signExporter`), sends `keyProof2`, then checks `keyProof3`'s Na against its commit. */
export async function relayProof(
  socket: TLSSocket,
  ask: (agent: SignedKey, value: string) => Promise<BrowserAnswer>,
  ms: number = FRAME_MS,
): Promise<RelayProof> {
  const exported = exportedValue(socket);
  let first: Record<string, unknown>;
  try {
    first = await readFrame(socket, ms);
  } catch (error) {
    return { kind: 'lost', why: (error as Error).message };
  }
  const commit = bytesOf(first.commit, 32);
  if (first.frame !== 'keyProof1' || commit === undefined) return { kind: 'bad', why: 'not a keyProof1 frame' };
  if (!verifyProof(first, 'agent', exported)) return { kind: 'bad', why: "the agent's signature does not verify" };
  const agent = { key: String(first.key), sig: String(first.sig) };
  let browser: BrowserAnswer;
  try {
    browser = await ask(agent, exported.toString('base64url'));
  } catch (error) {
    return { kind: 'unanswered', why: (error as Error).message };
  }
  if (!answerHolds(browser, exported)) {
    return { kind: 'unanswered', why: "the browser's signature does not verify" };
  }
  const nb = randomBytes(VALUE_BYTES);
  writeFrame(socket, {
    frame: 'keyProof2',
    key: browser.key,
    sig: browser.sig,
    nonce: nb.toString('base64url'),
    knows: browser.verdict.kind === 'saved',
  });
  let third: Record<string, unknown>;
  try {
    third = await readFrame(socket, ms);
  } catch (error) {
    return { kind: 'lost', why: (error as Error).message };
  }
  const na = bytesOf(third.nonce, VALUE_BYTES);
  if (third.frame !== 'keyProof3' || na === undefined || typeof third.knows !== 'boolean') {
    return { kind: 'bad', why: 'not a keyProof3 frame' };
  }
  if (!timingSafeEqual(sha256(na), commit)) return { kind: 'bad', why: 'Na is not the one the agent committed to' };
  return {
    kind: 'proved',
    agentKey: agent.key,
    agentFingerprint: fingerprintOf(agent.key),
    verdict: browser.verdict,
    agentKnows: third.knows,
    code: codeFrom(exported, na, nb),
  };
}

/** Why the relay refuses a later connection of a pairing bound to a key. */
export const NO_KEY_PROOF =
  'tabrika: this pairing is bound to the key it was made with, and this connection did not prove it';

/** The relay's check of a later connection of a pairing made with a proof: undefined once its one frame shows the
 * pairing's key (`fingerprint`) signing this connection, else why it is refused. */
export async function checkLaterProof(
  socket: TLSSocket,
  fingerprint: string,
  ms: number = FRAME_MS,
): Promise<string | undefined> {
  if (socket.alpnProtocol !== KEYS_ALPN) return NO_KEY_PROOF;
  let frame: Record<string, unknown>;
  try {
    frame = await readFrame(socket, ms);
  } catch {
    return NO_KEY_PROOF;
  }
  if (frame.frame !== 'keyProof' || !verifyProof(frame, 'agent', exportedValue(socket))) return NO_KEY_PROOF;
  return fingerprintOf(String(frame.key)) === fingerprint ? undefined : NO_KEY_PROOF;
}

// ---------------------------------------------------------------------------------------------------------------------
// The card

/** What a remote link's card shows while it waits, and its ends (protocol.ts, `PairPrompt`). */
export type CardState =
  | 'waiting-agent'
  | 'known'
  | 'known-code'
  | 'new'
  | 'older'
  | 'name-clash'
  | 'code-wrong'
  | 'code-locked'
  | 'signature-bad'
  | 'stopped';

/** The person's answer as the card takes it: `ok` (the relay may record it), `refused` (it records nothing and the card
 * waits on), or `locked` (a third wrong code: the link ends). */
export type CardAnswer = 'ok' | 'refused' | 'locked';

/** The code of one remote link and the tries left for it: one for all its cards, and for the devices it is open on
 * (0.22.0). The code itself is never sent to a page. */
export class LinkCode {
  private code: string | undefined;
  left = CODE_TRIES;

  /** The code its agent shows. */
  is(code: string): void {
    this.code = code;
  }

  same(typed: unknown): boolean {
    return sameCode(typed, this.code);
  }

  /** Someone typed a code: `matched`, `wrong` (with a try fewer), or `locked` after the third wrong one. */
  typed(text: unknown): 'matched' | 'wrong' | 'locked' {
    if (this.same(text)) return 'matched';
    this.left -= 1;
    return this.left <= 0 ? 'locked' : 'wrong';
  }
}

/** The card of one remote link in one browser, as the relay holds it: what the key proof found and what the person did
 * there. The relay, not only the page, allows only what this card offers. */
export class KeyCard {
  readonly calls: string;
  state: CardState = 'waiting-agent';
  /** The agent key's fingerprint, once it proved it. */
  agentKey: string | undefined;
  /** The name the person saved that key under, and since when; the saved agent a lookalike name clashes with. */
  name: string | undefined;
  since: string | undefined;
  clashWith: string | undefined;
  /** The agent showed no key. */
  noKey = false;
  /** The person typed the right code. */
  matched = false;
  /** Its key was forgotten while the card was open: an Allow pairs nothing. */
  forgotten = false;
  /** The state a code card goes back to after a wrong code. */
  private base: 'known-code' | 'new' | 'older' | undefined;
  private readonly code: LinkCode;

  constructor(calls: string, code = new LinkCode()) {
    this.calls = calls;
    this.code = code;
  }

  /** The key proof checked: the card the browser's verdict and the agent's `knows` give. Neither side's word removes
   * the code from the other's: two clicks need the key saved here and the agent trusting this browser. */
  proved(proof: { agentFingerprint: string; verdict: KeyVerdict; agentKnows: boolean; code: string }): void {
    this.agentKey = proof.agentFingerprint;
    this.code.is(proof.code);
    const { verdict } = proof;
    if (verdict.kind === 'saved') {
      this.name = verdict.name;
      this.since = verdict.since;
      if (proof.agentKnows) this.state = 'known';
      else this.state = this.base = 'known-code';
    } else if (verdict.kind === 'clash') {
      this.clashWith = verdict.name;
      this.state = 'name-clash';
    } else this.state = this.base = 'new';
  }

  /** An agent with no key proof: the code is the number an older Tabrika shows; a name like a saved agent's gets the
   * red card with Refuse alone. */
  older(code: string, looksLike?: string): void {
    this.noKey = true;
    this.code.is(code);
    if (looksLike !== undefined) {
      this.clashWith = looksLike;
      this.state = 'name-clash';
    } else this.state = this.base = 'older';
  }

  /** Whether the card waits for the code. */
  get needsCode(): boolean {
    return this.base !== undefined && (this.state === this.base || this.state === 'code-wrong');
  }

  /** Whether the card still waits for the person (not ended). */
  get open(): boolean {
    return this.state !== 'code-locked' && this.state !== 'signature-bad' && this.state !== 'stopped';
  }

  /** The person typed a code: `matched`, `wrong` (with a try fewer), `locked` after the third wrong one; undefined when
   * the card asks no code. */
  typed(text: unknown): 'matched' | 'wrong' | 'locked' | undefined {
    if (!this.needsCode || this.base === undefined) return undefined;
    const result = this.code.typed(text);
    this.matched = result === 'matched';
    this.state = this.matched ? this.base : result === 'locked' ? 'code-locked' : 'code-wrong';
    return result;
  }

  /** "This is a different agent" on the red card of an agent that showed its key: the `new` card, with the typed code
   * and an empty name field. Not offered to an agent that showed no key. */
  different(): boolean {
    if (this.state !== 'name-clash' || this.noKey || this.agentKey === undefined) return false;
    this.state = this.base = 'new';
    return true;
  }

  /** Whether an Allow carrying `typed` may be recorded: a known card, or a code card whose code matched (now, or with
   * the code it carries). Anything else is refused, and a wrong code carried counts as a try. */
  allow(typed?: unknown): CardAnswer {
    if (this.forgotten || !this.open) return 'refused';
    if (this.state === 'known') return 'ok';
    if (!this.needsCode) return 'refused';
    if (typed !== undefined && !(this.matched && this.code.same(typed))) {
      const result = this.typed(typed);
      if (result === 'locked') return 'locked';
      if (result !== 'matched') return 'refused';
    }
    return this.matched ? 'ok' : 'refused';
  }

  /** Ends the card. */
  end(state: 'code-locked' | 'signature-bad' | 'stopped'): void {
    this.state = state;
  }

  /** What the page shows: the state, and what the card says of its agent (never the code). */
  shown(): { state: CardState; card: PairCard } {
    return {
      state: this.state,
      card: {
        calls: this.calls,
        ...(this.name === undefined ? {} : { name: this.name }),
        ...(this.since === undefined ? {} : { since: this.since }),
        ...(this.clashWith === undefined ? {} : { clashWith: this.clashWith }),
        ...(this.noKey ? { noKey: true } : {}),
        ...(this.state === 'code-wrong' ? { triesLeft: this.code.left } : {}),
        ...(this.matched && this.needsCode ? { matched: true } : {}),
      },
    };
  }
}
