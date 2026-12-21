// Known agents (0.12.0): this browser profile's own key, the keys of the agents the person allowed, and the rule that
// keeps a new key from passing for a known agent by its name. No browser call here: the key and the agents are kept
// behind two interfaces (key-store.ts keeps them in the extension, the tests in memory), so Node runs every rule, and
// the consent page loads the built file for the name rule alone (page/pair-page.ts).
import type { KeyVerdict, SignedKey } from './protocol.ts';

/** What every signature of a key proof starts with, then the signer's role, then the 32 bytes its connection exports
 * (label `EXPORTER-tabrika-known-keys`): the UTF-8 bytes of `tabrika-keys/1`, of `agent` or `browser`, then the value,
 * with nothing between them. The extension signs nothing else. */
export const KEYS_LABEL = 'tabrika-keys/1';
/** The length of a connection's exported value. */
export const VALUE_BYTES = 32;
/** The most agents a profile keeps: past it, the one seen longest ago goes, and pairs again as a new agent. */
export const MAX_AGENTS = 100;
/** The longest name the person may give an agent, in characters. */
export const NAME_MAX = 40;

/** Who signs: the agent, or this browser profile. */
export type Role = 'agent' | 'browser';

/** Where this profile's key pair is kept: made once, its private half never exportable. */
export interface KeyStore {
  /** The key pair kept, or undefined before one was made. */
  read(): Promise<CryptoKeyPair | undefined>;
  /** Keeps `pair` unless a pair is kept already, and gives the pair kept: the first one kept wins. */
  keep(pair: CryptoKeyPair): Promise<CryptoKeyPair>;
}

/** An agent whose key the person allowed in this profile, under the name they gave it. `key`: its ECDSA P-256 public
 * key, SPKI DER, base64url; `fingerprint`: the SHA-256 of that form, base64url; `since` and `lastSeen`: ISO 8601; `hub`
 * (0.20.0): the id of the hub its first link came through, for the home page's tabs alone: its key is known whichever
 * hub it comes through. */
export interface KnownAgent {
  fingerprint: string;
  key: string;
  name: string;
  since: string;
  lastSeen: string;
  hub?: string;
}

/** Where the known agents are kept, as a list: what `read` gives is checked here (`knownAgentsIn`). */
export interface AgentStore {
  read(): Promise<unknown>;
  write(agents: KnownAgent[]): Promise<void>;
}

/** This profile's key: the pair, and its public half as the agent sees it, with its fingerprint. */
export interface BrowserKey {
  pair: CryptoKeyPair;
  key: string;
  fingerprint: string;
}

const CURVE = { name: 'ECDSA', namedCurve: 'P-256' } as const;
const SIGNING = { name: 'ECDSA', hash: 'SHA-256' } as const;
/** ECDSA P-256 signatures in IEEE P1363 form (r‖s): 64 bytes. */
const SIG_BYTES = 64;
/** No key, signature or value of a proof is near this long, base64url. */
const TEXT_MAX = 1024;
const FINGERPRINT = /^[A-Za-z0-9_-]{43}$/;
const HUB_ID = /^[A-Za-z0-9_-]{1,64}$/;

// ---- bytes ---------------------------------------------------------------------------------------------------------

/** Bytes as base64url, with no padding. */
export function toBase64url(bytes: Uint8Array): string {
  let text = '';
  for (const byte of bytes) text += String.fromCharCode(byte);
  return btoa(text).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/** The bytes of a base64url text in its one form (no padding, no other alphabet, no stray bits); else undefined. */
export function fromBase64url(text: unknown): Uint8Array<ArrayBuffer> | undefined {
  if (typeof text !== 'string' || text.length > TEXT_MAX || !/^[A-Za-z0-9_-]*$/.test(text) || text.length % 4 === 1) {
    return undefined;
  }
  const binary = atob(text.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (text.length % 4)) % 4));
  const bytes = new Uint8Array(binary.length);
  for (let at = 0; at < binary.length; at += 1) bytes[at] = binary.charCodeAt(at);
  return toBase64url(bytes) === text ? bytes : undefined;
}

const sameBytes = (a: Uint8Array, b: Uint8Array): boolean =>
  a.length === b.length && a.every((byte, at) => byte === b[at]);

/** What `role` signs for a connection's exported value: `tabrika-keys/1` ‖ role ‖ value. */
export function signedBytes(role: Role, value: Uint8Array): Uint8Array<ArrayBuffer> {
  const label = new TextEncoder().encode(`${KEYS_LABEL}${role}`);
  const bytes = new Uint8Array(label.length + value.length);
  bytes.set(label);
  bytes.set(value, label.length);
  return bytes;
}

async function digest(bytes: Uint8Array<ArrayBuffer>): Promise<string> {
  return toBase64url(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)));
}

/** The fingerprint of a key (SPKI DER, base64url): the SHA-256 of those bytes, base64url; undefined when it is not
 * base64url. */
export async function fingerprintOf(key: string): Promise<string | undefined> {
  const spki = fromBase64url(key);
  return spki === undefined || spki.length === 0 ? undefined : digest(spki);
}

/** An agent's public key, imported for checking: ECDSA P-256 in SPKI DER, in the one form WebCrypto exports it (an
 * uncompressed point); anything else is undefined. */
async function agentKeyOf(spki: Uint8Array<ArrayBuffer>): Promise<CryptoKey | undefined> {
  try {
    const imported = await crypto.subtle.importKey('spki', spki, CURVE, true, ['verify']);
    const again = new Uint8Array(await crypto.subtle.exportKey('spki', imported));
    return sameBytes(again, spki) ? imported : undefined;
  } catch {
    return undefined;
  }
}

// ---- this profile's key --------------------------------------------------------------------------------------------

/** Whether a kept pair is this profile's kind of key: ECDSA P-256, its private half for signing and not exportable. */
function ownKind(pair: CryptoKeyPair): boolean {
  const { privateKey, publicKey } = pair;
  const curve = (key: CryptoKey): unknown => (key.algorithm as { namedCurve?: unknown }).namedCurve;
  return (
    privateKey.type === 'private' &&
    publicKey.type === 'public' &&
    !privateKey.extractable &&
    privateKey.algorithm.name === 'ECDSA' &&
    curve(privateKey) === 'P-256' &&
    curve(publicKey) === 'P-256' &&
    privateKey.usages.includes('sign')
  );
}

/** This profile's key, made on first need: ECDSA P-256 whose private half WebCrypto never exports (`extractable`
 * false), kept by `keys`. Two first needs at once keep one pair: the first kept. A kept pair of another kind, or whose
 * private half could be exported, is refused, never used. */
export async function browserKey(keys: KeyStore): Promise<BrowserKey> {
  let pair = await keys.read();
  if (pair === undefined) {
    const made = await crypto.subtle.generateKey(CURVE, false, ['sign', 'verify']);
    pair = await keys.keep(made);
  }
  if (!ownKind(pair)) throw new Error("tabrika: this profile's key is not one Tabrika made");
  const spki = new Uint8Array(await crypto.subtle.exportKey('spki', pair.publicKey));
  return { pair, key: toBase64url(spki), fingerprint: await digest(spki) };
}

/** This profile's key and its signature over `tabrika-keys/1` ‖ `browser` ‖ `value`, the value a connection exports:
 * exactly 32 bytes, else it refuses before it reads the key, and signs nothing. */
export async function signExporter(keys: KeyStore, value: Uint8Array): Promise<SignedKey> {
  if (!(value instanceof Uint8Array) || value.length !== VALUE_BYTES) {
    throw new Error(`tabrika: a connection's exported value is ${VALUE_BYTES} bytes`);
  }
  const own = await browserKey(keys);
  const sig = await crypto.subtle.sign(SIGNING, own.pair.privateKey, signedBytes('browser', value));
  return { key: own.key, sig: toBase64url(new Uint8Array(sig)) };
}

/** Whether `sig` is the agent's signature, with `key` (SPKI DER, base64url), over `tabrika-keys/1` ‖ `agent` ‖ `value`
 * (32 bytes): a signature made as the browser, over another value or with another key does not verify. */
export async function verifyAgent(key: string, sig: string, value: Uint8Array): Promise<boolean> {
  if (!(value instanceof Uint8Array) || value.length !== VALUE_BYTES) return false;
  const spki = fromBase64url(key);
  const signature = fromBase64url(sig);
  if (spki === undefined || signature?.length !== SIG_BYTES) return false;
  const checking = await agentKeyOf(spki);
  if (checking === undefined) return false;
  return crypto.subtle.verify(SIGNING, checking, signature, signedBytes('agent', value)).catch(() => false);
}

// ---- names ---------------------------------------------------------------------------------------------------------

/** Letters that look like Latin ones, each as the Latin letter it passes for: Cyrillic and Greek, upper case and lower
 * case apart (Greek `ν` looks like `v`, its capital `Ν` like `N`), and a few Latin letters NFKD leaves whole. */
const LOOK_ALIKE: Readonly<Record<string, string>> = {
  // Cyrillic capitals
  А: 'A',
  В: 'B',
  Е: 'E',
  К: 'K',
  М: 'M',
  Н: 'H',
  О: 'O',
  Р: 'P',
  С: 'C',
  Т: 'T',
  У: 'Y',
  Х: 'X',
  Ѕ: 'S',
  І: 'I',
  Ј: 'J',
  Ԛ: 'Q',
  Ԝ: 'W',
  // Cyrillic small letters
  а: 'a',
  в: 'b',
  г: 'r',
  е: 'e',
  к: 'k',
  м: 'm',
  н: 'h',
  о: 'o',
  п: 'n',
  р: 'p',
  с: 'c',
  т: 't',
  у: 'y',
  х: 'x',
  ь: 'b',
  ѕ: 's',
  і: 'i',
  ј: 'j',
  ԁ: 'd',
  һ: 'h',
  ӏ: 'l',
  ԛ: 'q',
  ԝ: 'w',
  // Greek capitals
  Α: 'A',
  Β: 'B',
  Ε: 'E',
  Ζ: 'Z',
  Η: 'H',
  Ι: 'I',
  Κ: 'K',
  Μ: 'M',
  Ν: 'N',
  Ο: 'O',
  Ρ: 'P',
  Τ: 'T',
  Υ: 'Y',
  Χ: 'X',
  // Greek small letters
  α: 'a',
  β: 'b',
  γ: 'y',
  ε: 'e',
  η: 'n',
  ι: 'i',
  κ: 'k',
  μ: 'u',
  ν: 'v',
  ο: 'o',
  ρ: 'p',
  ς: 'c',
  σ: 'o',
  τ: 't',
  υ: 'u',
  χ: 'x',
  ω: 'w',
  // Latin letters NFKD keeps whole
  ı: 'i',
  ł: 'l',
  ø: 'o',
  đ: 'd',
};

/** After case folding: the digits and signs that pass for letters. */
const LOOKS_LETTER: Readonly<Record<string, string>> = { '0': 'o', '1': 'l', '|': 'l', i: 'l', '5': 's' };

/** After those: the pairs of letters that pass for one, side by side (`rn` for `m`, `vv` for `w`, `cl` for `d`). */
const LOOKS_ONE = /rn|vv|cl/g;
const ONE_OF: Readonly<Record<string, string>> = { rn: 'm', vv: 'w', cl: 'd' };

/** What a name looks like, to compare it with another: NFKD with its marks dropped, each look-alike letter as the Latin
 * one it passes for, case folded, `0` as `o`, `1`, `|` and `i` as `l`, `5` as `s`, then `rn` as `m`, `vv` as `w` and
 * `cl` as `d`, then letters and digits alone. `Halo`, `HALO`, `ha1o`, `halo_` and a Cyrillic `Наlo` all give `halo`;
 * `Mom` and `morn` both give `mom`. */
export function skeleton(name: string): string {
  let shown = '';
  for (const char of name.normalize('NFKD').replace(/\p{M}/gu, '')) shown += LOOK_ALIKE[char] ?? char;
  let folded = '';
  for (const char of shown.toLowerCase()) folded += LOOKS_LETTER[char] ?? char;
  return folded.replace(LOOKS_ONE, (pair) => ONE_OF[pair] ?? pair).replace(/[^\p{L}\p{N}]/gu, '');
}

/** Whether two skeletons are the same but for one letter added, dropped or changed. */
function oneEdit(a: string, b: string): boolean {
  const x = Array.from(a);
  const y = Array.from(b);
  if (Math.abs(x.length - y.length) > 1) return false;
  let i = 0;
  let j = 0;
  let edits = 0;
  while (i < x.length && j < y.length) {
    if (x[i] === y[j]) {
      i += 1;
      j += 1;
      continue;
    }
    edits += 1;
    if (edits > 1) return false;
    if (x.length > y.length) i += 1;
    else if (y.length > x.length) j += 1;
    else {
      i += 1;
      j += 1;
    }
  }
  return edits + (x.length - i) + (y.length - j) <= 1;
}

/** Whether two names' skeletons are equal or one edit apart. */
const near = (a: string, b: string): boolean => a !== '' && b !== '' && (a === b || oneEdit(a, b));

/** Whether a link's name (`linkName`) looks like a saved agent's name (`savedName`): their skeletons are equal or one
 * edit apart, or the link's starts with the saved one when that has 3 characters or more. So a new key under
 * `halo-L1ktugbp`, `HALO`, `halo_x` or `ha1o` never passes for `Halo`. */
export function looksLike(linkName: string, savedName: string): boolean {
  const link = skeleton(linkName);
  const saved = skeleton(savedName);
  return near(link, saved) || (Array.from(saved).length >= 3 && link.startsWith(saved));
}

/** A name as kept: NFC, each run of spaces one space, no space at either end. */
const cleanName = (name: string): string => name.normalize('NFC').replace(/\s+/gu, ' ').trim();

/** A name the person typed for an agent, as kept; or why it cannot be. */
export type NameCheck = { ok: true; name: string } | { ok: false; why: string };

/** Whether the person may keep `name` for a new agent beside the saved `agents`: a name of 1 to 40 characters with a
 * letter or digit, none hidden, whose skeleton is neither equal to nor one edit from a saved name's (`Halo x` and
 * `Ha1o` are refused beside `Halo`, `Halo work` is not). */
export function nameFree(name: string, agents: readonly { name: string }[]): NameCheck {
  const kept = cleanName(typeof name === 'string' ? name : '');
  if (kept === '') return { ok: false, why: 'Give this agent a name.' };
  if (/\p{C}/u.test(kept)) return { ok: false, why: 'Take the hidden characters out of this name.' };
  if (Array.from(kept).length > NAME_MAX) return { ok: false, why: `Use at most ${NAME_MAX} characters.` };
  const own = skeleton(kept);
  if (own === '') return { ok: false, why: 'Use at least one letter or digit.' };
  const like = agents.find((agent) => near(skeleton(agent.name), own));
  return like === undefined
    ? { ok: true, name: kept }
    : { ok: false, why: `You already have an agent called ${like.name}. Pick another name.` };
}

/** The saved agent, by name order, whose name a link's name looks like; undefined when none does. */
export function lookAlike(agents: readonly { name: string }[], calls: string): string | undefined {
  return [...agents]
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    .find(({ name }) => looksLike(calls, name))?.name;
}

// ---- the store -----------------------------------------------------------------------------------------------------

const isTime = (value: unknown): value is string => typeof value === 'string' && !Number.isNaN(Date.parse(value));

/** The known agents as kept, each field checked; anything else, and a second entry of one fingerprint, is dropped. */
export function knownAgentsIn(stored: unknown): KnownAgent[] {
  if (!Array.isArray(stored)) return [];
  const kept: KnownAgent[] = [];
  for (const entry of stored as unknown[]) {
    if (typeof entry !== 'object' || entry === null) continue;
    const { fingerprint, key, name, since, lastSeen, hub } = entry as Record<string, unknown>;
    if (typeof fingerprint !== 'string' || !FINGERPRINT.test(fingerprint)) continue;
    if (fromBase64url(key) === undefined || typeof key !== 'string' || key === '') continue;
    if (typeof name !== 'string' || !nameFree(name, []).ok || cleanName(name) !== name) continue;
    if (!isTime(since) || !isTime(lastSeen)) continue;
    if (kept.some((each) => each.fingerprint === fingerprint)) continue;
    const through = typeof hub === 'string' && HUB_ID.test(hub) ? { hub } : {};
    kept.push({ fingerprint, key, name, since, lastSeen, ...through });
  }
  return kept;
}

/** The known agents `agents` keeps. */
export async function listAgents(agents: AgentStore): Promise<KnownAgent[]> {
  return knownAgentsIn(await agents.read());
}

/** Each store's changes, one at a time, so a Forget and a save never cross. */
const turns = new WeakMap<AgentStore, Promise<unknown>>();

function inTurn<T>(agents: AgentStore, change: () => Promise<T>): Promise<T> {
  const next = (turns.get(agents) ?? Promise.resolve()).then(change);
  turns.set(
    agents,
    next.catch(() => {}),
  );
  return next;
}

/** What this profile holds of an agent's key, and its fingerprint. */
export interface Lookup {
  fingerprint: string;
  verdict: KeyVerdict;
}

/** What this profile holds of the key an agent proved (`key`, SPKI DER, base64url) under its link's name (`calls`):
 * `saved` with the name the person gave it and since when; else `clash` with the saved agent whose name `calls` looks
 * like; else `unsaved`. */
export async function lookup(agents: AgentStore, key: string, calls: string): Promise<Lookup> {
  const fingerprint = await fingerprintOf(key);
  if (fingerprint === undefined) throw new Error("tabrika: an agent's key is SPKI DER, base64url");
  const list = await listAgents(agents);
  const saved = list.find((agent) => agent.fingerprint === fingerprint);
  if (saved !== undefined) return { fingerprint, verdict: { kind: 'saved', name: saved.name, since: saved.since } };
  const like = lookAlike(list, calls);
  return { fingerprint, verdict: like === undefined ? { kind: 'unsaved' } : { kind: 'clash', name: like } };
}

/** Whether the key whose fingerprint is `fingerprint` is still saved: asked again as the relay records an Allow. */
export async function isSaved(agents: AgentStore, fingerprint: string): Promise<boolean> {
  return (await listAgents(agents)).some((agent) => agent.fingerprint === fingerprint);
}

/** Saves an agent's key (SPKI DER, base64url, ECDSA P-256) the person allowed, under `name`, since `now`; a key saved
 * already keeps its name, date and hub, and is seen now. `hub`: the id of the hub its link came through, kept when none
 * was. Refuses a name `nameFree` refuses beside the other saved agents. Past `MAX_AGENTS` the agent seen longest ago
 * goes. */
export function save(agents: AgentStore, key: string, name: string, now: Date, hub?: string): Promise<KnownAgent> {
  return inTurn(agents, async () => {
    const spki = fromBase64url(key);
    if (spki === undefined || (await agentKeyOf(spki)) === undefined) {
      throw new Error('tabrika: only an ECDSA P-256 key, SPKI DER, base64url, is saved');
    }
    const fingerprint = await digest(spki);
    const list = await listAgents(agents);
    const at = now.toISOString();
    const through = hub === undefined ? {} : { hub };
    const known = list.find((agent) => agent.fingerprint === fingerprint);
    if (known !== undefined) {
      const seen: KnownAgent = { ...through, ...known, lastSeen: at };
      await agents.write(list.map((agent) => (agent.fingerprint === fingerprint ? seen : agent)));
      return seen;
    }
    const check = nameFree(name, list);
    if (!check.ok) throw new Error(`tabrika: ${check.why}`);
    const made: KnownAgent = { fingerprint, key, name: check.name, since: at, lastSeen: at, ...through };
    const others = [...list].sort((a, b) => Date.parse(b.lastSeen) - Date.parse(a.lastSeen)).slice(0, MAX_AGENTS - 1);
    await agents.write([...list.filter((agent) => others.includes(agent)), made]);
    return made;
  });
}

/** Forgets the agent whose key has this fingerprint, and gives it; undefined when none is saved. */
export function forget(agents: AgentStore, fingerprint: string): Promise<KnownAgent | undefined> {
  return inTurn(agents, async () => {
    const list = await listAgents(agents);
    const gone = list.find((agent) => agent.fingerprint === fingerprint);
    if (gone !== undefined) await agents.write(list.filter((agent) => agent !== gone));
    return gone;
  });
}

// ---- Forget --------------------------------------------------------------------------------------------------------

/** A live pairing of this profile, with the fingerprint of the key its agent proved and its open tabs. */
export interface ForgetPairing {
  id: string;
  fingerprint?: string | undefined;
  tabIds: readonly number[];
}

/** A card open in this profile: its tab, its link, and the fingerprint of the key its agent proved, if any. */
export interface OpenCard {
  tabId: number;
  link: string;
  fingerprint?: string | undefined;
}

/** A step of Forget, in order: the key goes from the store; each of its live pairings ends and its tabs close; each card
 * open for it closes; the relay hears `forgetAgent`; the person is told. */
export type ForgetStep =
  | { remove: string }
  | { end: string }
  | { closeTabs: { pairing: string; tabIds: number[] } }
  | { closeCard: { tabId: number; link: string } }
  | { send: { event: 'forgetAgent'; fingerprint: string } }
  | { notify: string };

/** What Forget does for the known agent `agent` (its fingerprint and the name it was saved under), given this profile's
 * live pairings and open cards: only the pairings and cards of that key. */
export function forgetPlan(
  agent: Pick<KnownAgent, 'fingerprint' | 'name'>,
  pairings: readonly ForgetPairing[],
  cards: readonly OpenCard[],
): ForgetStep[] {
  const { fingerprint, name } = agent;
  return [
    { remove: fingerprint },
    ...pairings
      .filter((pairing) => pairing.fingerprint === fingerprint)
      .flatMap((pairing): ForgetStep[] => [
        { end: pairing.id },
        { closeTabs: { pairing: pairing.id, tabIds: [...pairing.tabIds] } },
      ]),
    ...cards
      .filter((card) => card.fingerprint === fingerprint)
      .map((card): ForgetStep => ({ closeCard: { tabId: card.tabId, link: card.link } })),
    { send: { event: 'forgetAgent', fingerprint } },
    { notify: `Tabrika forgot ${name}. It can pair again only as a new agent.` },
  ];
}

// ---- Forgets the relay may not have heard --------------------------------------------------------------------------

/** chrome.storage.local key: the fingerprints of the agents Forget removed whose word the relay may not have had (the
 * port to it was down, or closed before it read them). */
export const OWED_FORGETS_KEY = 'owedForgets';

/** What a Forget tells the relay, as `forgetPlan` gives it. */
export type OwedMessage = { event: 'pairEnd'; id: string } | { event: 'forgetAgent'; fingerprint: string };

/** The Forgets owed as kept: fingerprints, each once; anything else is dropped. */
export function owedForgetsIn(stored: unknown): string[] {
  if (!Array.isArray(stored)) return [];
  const owed: string[] = [];
  for (const each of stored as unknown[])
    if (typeof each === 'string' && FINGERPRINT.test(each) && !owed.includes(each)) owed.push(each);
  return owed;
}

/** What the relay hears again of the Forgets owed (`owed`), given the live pairings it lists (`list`; each connection
 * starts with one): with a connection's first list, for each owed key, `pairEnd` for each of its pairings that list
 * still carries, then `forgetAgent`, as Forget sends them. A key the list no longer carries goes from `keep`: the relay
 * holds no pairing of it any more. A later list of the same connection sends nothing again. */
export function owedForgetsPlan(
  owed: readonly string[],
  list: readonly { id: string; fingerprint?: string | undefined }[],
  firstOfConnection: boolean,
): { send: OwedMessage[]; keep: string[] } {
  const keep = owed.filter((fingerprint) => list.some((pairing) => pairing.fingerprint === fingerprint));
  if (!firstOfConnection) return { send: [], keep };
  const send = owed.flatMap((fingerprint): OwedMessage[] => [
    ...list
      .filter((pairing) => pairing.fingerprint === fingerprint)
      .map((pairing): OwedMessage => ({ event: 'pairEnd', id: pairing.id })),
    { event: 'forgetAgent', fingerprint },
  ]);
  return { send, keep };
}
