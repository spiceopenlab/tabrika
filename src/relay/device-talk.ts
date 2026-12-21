// What a device's page and this computer's relay say to each other inside their channel (noise.ts, 0.21.0): one JSON
// object a message, each read whole by one of the two functions here. A message neither side knows, or one with a part
// missing or of another shape, is undefined, and whoever read it closes the connection. One module for Node and the
// page: nothing of `node:`.
import { fromBase64url, toBase64url } from '../../extension/src/bytes.ts';
import { isNonce } from '../../extension/src/device-allow.ts';
import { type DeviceFacts, goodName, isCredential } from '../../extension/src/device-knock.ts';
import type { PairGrant, Site } from '../../extension/src/protocol.ts';
import { type Assertion, assertionIn } from '../../extension/src/webauthn.ts';

/** The longest message, in bytes. */
export const TALK_MAX = 32 * 1024;

/** Why an invite is over, as its device hears it: its five minutes passed, too many wrong codes, too many devices, the
 * person stopped it, or another device was added with it. */
export const OVER_WHY = ['late', 'tries', 'devices', 'stopped', 'taken'] as const;
export type OverWhy = (typeof OVER_WHY)[number];

/** A pairing link as the page read it: its id, and what the part after its `#` says (extension/src/pairing.ts,
 * `remoteFragment`), the sites as they stand there. */
export interface TalkLink {
  id: string;
  code: string;
  agent: string;
  forMs: number;
  sites: string;
}

/** What the page says. To be added (0.21.0), `hello`: it holds the invite; `knock`: its passkey is made and it asks to
 * be added. As a device that was (0.22.0), `here`: it will sign; `enter`: its passkey's answer for this channel. Then,
 * of a link: `open` (one it was given, or by its id alone one that waits already), `code` (the agent's code, typed),
 * `fresh` (new numbers for its Allow), `allow` (what the person kept, in which browser, signed: device-allow.ts) and
 * `refuse`; `stop`, a pairing; and `remove`, another device, signed. Of the first change on a site (0.23.0), and only
 * once a `home` told of some: `write`, allowed, signed; `keep`, it stays at Read; `numbers`, new ones for all of them.
 * Of the notifications (0.24.0), and only once a `home` said `push`: `push`, where to send them, or with no `to` that
 * they are off; and `seen`, the person has the last `home` in front of them. */
export type FromDevice =
  | { t: 'hello'; proof: string }
  | ({ t: 'knock'; proof: string } & DeviceFacts)
  | { t: 'here' }
  | { t: 'enter'; credential: string; assertion: Assertion }
  | { t: 'open'; link: TalkLink | { id: string } }
  | { t: 'code'; link: string; typed: string }
  | { t: 'fresh'; link: string }
  | { t: 'allow'; link: string; browser: string; grant: PairGrant; name?: string; assertion: Assertion }
  | { t: 'refuse'; link: string }
  | { t: 'stop'; pairing: string }
  | { t: 'remove'; credential: string; assertion: Assertion }
  | { t: 'write'; pairing: string; site: string; assertion: Assertion }
  | { t: 'keep'; pairing: string; site: string }
  | { t: 'numbers' }
  | { t: 'push'; to?: PushTo }
  | { t: 'seen' };

/** Where a device's browser takes notifications (0.24.0), as its own push service gave it: the address, the browser's
 * public key (P-256, 65 bytes) and its secret (16 bytes), both in base64url. Read here by its shape alone: which
 * addresses are taken is push.ts's. */
export interface PushTo {
  endpoint: string;
  p256dh: string;
  auth: string;
}

/** The longest address of a push service that is read. */
export const ENDPOINT_MAX = 1024;

/** The name of a push address, which says nothing of it: 16 bytes of its SHA-256, as both sides make it. */
export async function pushId(endpoint: string): Promise<string> {
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(endpoint));
  return toBase64url(new Uint8Array(hash).slice(0, 16));
}

/** The notifications of this device, as the computer has them. `key`: the public key (P-256, 65 bytes in base64url) the
 * browser is to subscribe with; `id`: the `pushId` of the address held, none while they are off; `refused`: the address
 * the page just gave is not one of the push services Tabrika sends to. */
export interface TalkPush {
  key: string;
  id?: string;
  refused?: true;
}

/** A browser of this computer that holds the device. `id`: this connection's own name for it. */
export interface TalkBrowser {
  id: string;
  name: string;
  open: boolean;
}

/** Why the answer to a first change did not count: as `FAILED_WHY` says of an Allow. */
export const WRITE_FAILED = ['passkey', 'late', 'changed', 'browser'] as const;
/** How the ask about a first change ended: allowed, kept at Read, or with no answer in time. */
export const WRITE_ENDS = ['allowed', 'kept', 'late'] as const;

/** An agent this device allowed asks before its first change on `site` (0.23.0). `agent`: as its link names it, which is
 * what is signed; `name`: what it is known as here; `until`: when the pairing ends. While it waits, `ends`: when the ask
 * does; then how it ended, `here` when this device answered it. */
export type TalkWrite = {
  pairing: string;
  agent: string;
  name: string;
  browser: string;
  site: string;
  until: string;
} & (
  | { state: 'open'; ends: string; nonce: string; failed?: (typeof WRITE_FAILED)[number] }
  | { state: (typeof WRITE_ENDS)[number]; here: boolean }
);

/** All a device that entered sees of this computer: whole each time. `more`: the sites left out; `from`: the device that
 * allowed it; `own`: this very device. Times are ISO 8601. A page takes no message it does not know, and passes over a
 * part it does not know: what a later relay adds is a part of this one. */
export interface TalkHome {
  device: string;
  browsers: TalkBrowser[];
  waiting: { link: string; agent: string; until: string }[];
  working: {
    pairing: string;
    agent: string;
    until: string;
    browser: string;
    sites: Site[];
    more?: number;
    from?: string;
  }[];
  devices: { credential: string; name: string; added: string; used: string; own: boolean }[];
  /** The first changes that wait for this device, and the last that ended: none from a relay older than 0.23.0. */
  writes?: TalkWrite[];
  /** Notifications on this device: none from a relay older than 0.24.0, nor while it cannot make a key. */
  push?: TalkPush;
}

/** A browser that may take a link's Allow: what it holds of the agent's key (`known`, or nothing for a new agent), and
 * its number for the next Allow. */
export interface TalkTaker {
  browser: string;
  known?: { name: string; since: string };
  nonce: string;
}

/** The code its agent shows: not asked, to type, wrong (with the tries left), or taken. */
export const CODE_STEPS = ['none', 'needed', 'wrong', 'right'] as const;
/** Why an Allow was not recorded: the passkey's answer did not hold, it came too late, the browser no longer takes that
 * agent, the browser did not answer, the name is one it cannot take, or the grant is not one the agent asked. */
export const FAILED_WHY = ['passkey', 'late', 'changed', 'browser', 'name', 'grant'] as const;
/** Why a link is over with nothing allowed: its time, its agent left, or it was never one. */
export const ENDED_WHY = ['late', 'left', 'unknown', 'tries'] as const;

/** A link as its device sees it: whole each time. `agentKey`: the fingerprint of the key its agent proved. `computer`:
 * no browser takes it from a device, so the person opens it there; `strangers` are the browsers that do not know the
 * agent. `answered`: elsewhere, on the computer or (`by`) on another device. */
export type TalkAsk = { link: string } & (
  | { state: 'checking' }
  | {
      state: 'open';
      agent: string;
      agentKey: string;
      until: string;
      sites: Site[];
      forMs: number;
      takers: TalkTaker[];
      code: (typeof CODE_STEPS)[number];
      triesLeft?: number;
      failed?: (typeof FAILED_WHY)[number];
    }
  | { state: 'computer'; agent: string; until: string; strangers: string[] }
  | { state: 'ended'; why: (typeof ENDED_WHY)[number] }
  | { state: 'refused'; by?: string }
  | {
      state: 'allowed' | 'answered';
      agent: string;
      by?: string;
      browser?: string;
      pairing?: string;
      until?: string;
      sites?: Site[];
      writeNow?: string[];
    }
);

/** What the relay says. To a device being added, `ready`: the invite stands until then (ISO 8601), so a passkey may be
 * made; `code`: the salt of the code both screens show; `added`: the person added it; `over`: the invite is over. To one
 * that was, `sign`: its passkey may answer; `no`: it is not one of this computer's devices, or no more; `home` and `ask`. */
export type ToDevice =
  | { t: 'ready'; until: string }
  | { t: 'code'; salt: string }
  | { t: 'added' }
  | { t: 'over'; why: OverWhy }
  | { t: 'sign' }
  | { t: 'no' }
  | ({ t: 'home' } & TalkHome)
  | { t: 'ask'; ask: TalkAsk };

const PROOF_BYTES = 32;
const SALT_BYTES = 16;
/** A P-256 public key as one point, and the secret a browser gives with its push address. */
const POINT_BYTES = 65;
const PUSH_SECRET_BYTES = 16;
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

// ---- the shapes ----------------------------------------------------------------------------------------------------

type Parts = Record<string, unknown>;
const partsOf = (value: unknown): Parts =>
  typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Parts) : {};

const ID = /^[A-Za-z0-9_-]{22}$/;
const LINK_CODE = /^[A-Za-z0-9_-]{43}$/;
const AGENT = /^[A-Za-z0-9_-]{1,64}$/;
const LINK_SITES = /^[A-Za-z0-9.:,_[\]-]{1,2100}$/;
const HOST = /^[a-z0-9._:[\]-]{1,255}$/;
const MINUTE = 60_000;
const WEEK = 7 * 24 * 60 * MINUTE;
/** The most sites a link asks, the most browsers, devices, links and pairings one message names. */
const SITES_MAX = 20;
const LIST_MAX = 100;
const NAME_MAX = 200;

const isId = (value: unknown): value is string => typeof value === 'string' && ID.test(value);
const isTime = (value: unknown): value is string => typeof value === 'string' && ISO.test(value);
const isText = (value: unknown): value is string =>
  typeof value === 'string' && value !== '' && value.length <= NAME_MAX && !/[\p{C}\p{Zl}\p{Zp}]/u.test(value);
const isLength = (ms: unknown): ms is number =>
  typeof ms === 'number' && Number.isInteger(ms) && ms >= MINUTE && ms <= WEEK;
const isCount = (value: unknown): value is number => typeof value === 'number' && Number.isInteger(value) && value >= 0;
const oneOf = <T extends string>(all: readonly T[], value: unknown): T | undefined =>
  all.find((each) => each === value);

/** Every entry of a list read by `read`; undefined when it is no list, is too long, or one entry is not read. */
function listOf<T>(value: unknown, read: (each: Parts) => T | undefined, max = LIST_MAX): T[] | undefined {
  if (!Array.isArray(value) || value.length > max) return undefined;
  const all = value.map((each) => read(partsOf(each)));
  return all.every((each) => each !== undefined) ? (all as T[]) : undefined;
}

const isHost = (value: unknown): value is string => typeof value === 'string' && HOST.test(value);
const siteIn = ({ host, write }: Parts): Site | undefined =>
  isHost(host) && typeof write === 'boolean' ? { host, write } : undefined;
const hostsIn = (value: unknown): string[] | undefined =>
  Array.isArray(value) && value.length <= SITES_MAX && value.every(isHost) ? (value as string[]) : undefined;
/** Sites, each host once. */
function sitesIn(value: unknown): Site[] | undefined {
  const sites = listOf(value, siteIn, SITES_MAX);
  return sites !== undefined && new Set(sites.map(({ host }) => host)).size === sites.length ? sites : undefined;
}

function grantIn(value: unknown): PairGrant | undefined {
  const { sites: asked, forMs, writeNow: ticked } = partsOf(value);
  const sites = sitesIn(asked);
  if (sites === undefined || sites.length === 0 || !isLength(forMs)) return undefined;
  if (ticked === undefined) return { sites, forMs };
  const writeNow = hostsIn(ticked);
  return writeNow === undefined ? undefined : { sites, forMs, writeNow };
}

function linkIn(value: unknown): TalkLink | { id: string } | undefined {
  const { id, code, agent, forMs, sites } = partsOf(value);
  if (!isId(id)) return undefined;
  if (code === undefined && agent === undefined && forMs === undefined && sites === undefined) return { id };
  if (typeof code !== 'string' || !LINK_CODE.test(code) || typeof agent !== 'string' || !AGENT.test(agent)) {
    return undefined;
  }
  return isLength(forMs) && typeof sites === 'string' && LINK_SITES.test(sites)
    ? { id, code, agent, forMs, sites }
    : undefined;
}

// ---- what each side reads ------------------------------------------------------------------------------------------

/** What a page said, built of the parts named here alone. */
export function fromDevice(message: Uint8Array): FromDevice | undefined {
  const said = parsed(message) ?? {};
  const { t, proof, link, pairing } = said;
  switch (t) {
    case 'hello':
      return isBytes(proof, PROOF_BYTES) ? { t, proof } : undefined;
    case 'knock':
      return isBytes(proof, PROOF_BYTES) ? knockIn(said, proof) : undefined;
    case 'here':
      return { t };
    case 'enter':
    case 'remove': {
      const assertion = assertionIn(said.assertion);
      return isCredential(said.credential) && assertion !== undefined
        ? { t, credential: said.credential, assertion }
        : undefined;
    }
    case 'open': {
      const read = linkIn(link);
      return read === undefined ? undefined : { t, link: read };
    }
    case 'code':
      return isId(link) && typeof said.typed === 'string' && /^\d{6}$/.test(said.typed)
        ? { t, link, typed: said.typed }
        : undefined;
    case 'fresh':
    case 'refuse':
      return isId(link) ? { t, link } : undefined;
    case 'stop':
      return isId(pairing) ? { t, pairing } : undefined;
    case 'allow':
      return allowIn(said);
    case 'write': {
      const assertion = assertionIn(said.assertion);
      return isId(pairing) && isHost(said.site) && assertion !== undefined
        ? { t, pairing, site: said.site, assertion }
        : undefined;
    }
    case 'keep':
      return isId(pairing) && isHost(said.site) ? { t, pairing, site: said.site } : undefined;
    case 'numbers':
    case 'seen':
      return { t };
    case 'push': {
      if (said.to === undefined) return { t };
      const to = pushToIn(said.to);
      return to === undefined ? undefined : { t, to };
    }
    default:
      return undefined;
  }
}

/** Where notifications go, by its shape: an address of a bounded length, and keys of the right size. */
export function pushToIn(value: unknown): PushTo | undefined {
  const { endpoint, p256dh, auth } = partsOf(value);
  if (typeof endpoint !== 'string' || endpoint === '' || endpoint.length > ENDPOINT_MAX) return undefined;
  return isBytes(p256dh, POINT_BYTES) && isBytes(auth, PUSH_SECRET_BYTES) ? { endpoint, p256dh, auth } : undefined;
}

function pushIn(value: unknown): TalkPush | undefined {
  const { key, id, refused } = partsOf(value);
  if (!isBytes(key, POINT_BYTES) || (id !== undefined && !isId(id))) return undefined;
  if (refused !== undefined && refused !== true) return undefined;
  return { key, ...(id === undefined ? {} : { id }), ...(refused === undefined ? {} : { refused }) };
}

function knockIn({ name, credential, alg, key, shared }: Parts, proof: string): FromDevice | undefined {
  if (!goodName(name) || !isCredential(credential) || typeof shared !== 'boolean') return undefined;
  if (typeof alg !== 'number' || !Number.isInteger(alg)) return undefined;
  if (typeof key !== 'string' || key === '' || fromBase64url(key, KEY_TEXT_MAX) === undefined) return undefined;
  return { t: 'knock', proof, name, credential, alg, key, shared };
}

function allowIn({ link, browser, grant: kept, name, assertion: answer }: Parts): FromDevice | undefined {
  const [grant, assertion] = [grantIn(kept), assertionIn(answer)];
  if (!isId(link) || !isId(browser) || grant === undefined || assertion === undefined) return undefined;
  if (name === undefined) return { t: 'allow', link, browser, grant, assertion };
  return isText(name) ? { t: 'allow', link, browser, grant, name, assertion } : undefined;
}

/** What the relay said, built of the parts named here alone. */
export function toDevice(message: Uint8Array): ToDevice | undefined {
  const said = parsed(message) ?? {};
  const { t, until, salt } = said;
  switch (t) {
    case 'ready':
      return isTime(until) ? { t, until } : undefined;
    case 'code':
      return isBytes(salt, SALT_BYTES) ? { t, salt } : undefined;
    case 'added':
    case 'sign':
    case 'no':
      return { t };
    case 'over': {
      const why = oneOf(OVER_WHY, said.why);
      return why === undefined ? undefined : { t, why };
    }
    case 'home': {
      const home = homeIn(said);
      return home === undefined ? undefined : { t, ...home };
    }
    case 'ask': {
      const ask = askIn(partsOf(said.ask));
      return ask === undefined ? undefined : { t, ask };
    }
    default:
      return undefined;
  }
}

function homeIn({ device, ...lists }: Parts): TalkHome | undefined {
  const browsers = listOf(lists.browsers, ({ id, name, open }) =>
    isId(id) && isText(name) && typeof open === 'boolean' ? { id, name, open } : undefined,
  );
  const waiting = listOf(lists.waiting, ({ link, agent, until }) =>
    isId(link) && isText(agent) && isTime(until) ? { link, agent, until } : undefined,
  );
  const working = listOf(lists.working, ({ pairing, agent, until, browser, sites: held, more, from }) => {
    const sites = sitesIn(held);
    if (!isId(pairing) || !isText(agent) || !isTime(until) || !isId(browser) || sites === undefined) return undefined;
    if ((more !== undefined && !isCount(more)) || (from !== undefined && !isText(from))) return undefined;
    return {
      ...{ pairing, agent, until, browser, sites },
      ...(more === undefined ? {} : { more }),
      ...(from === undefined ? {} : { from }),
    };
  });
  const devices = listOf(lists.devices, ({ credential, name, added, used, own }) =>
    isCredential(credential) && goodName(name) && isTime(added) && isTime(used) && typeof own === 'boolean'
      ? { credential, name, added, used, own }
      : undefined,
  );
  if (!goodName(device) || browsers === undefined || waiting === undefined) return undefined;
  if (working === undefined || devices === undefined) return undefined;
  const [writes, push] = [
    lists.writes === undefined ? undefined : listOf(lists.writes, writeIn),
    lists.push === undefined ? undefined : pushIn(lists.push),
  ];
  if ((lists.writes !== undefined && writes === undefined) || (lists.push !== undefined && push === undefined))
    return undefined;
  return {
    ...{ device, browsers, waiting, working, devices },
    ...(writes === undefined ? {} : { writes }),
    ...(push === undefined ? {} : { push }),
  };
}

function writeIn({ pairing, agent, name, browser, site, until, state, ...more }: Parts): TalkWrite | undefined {
  if (!isId(pairing) || !isText(agent) || !isText(name) || !isId(browser) || !isHost(site) || !isTime(until)) {
    return undefined;
  }
  const what = { pairing, agent, name, browser, site, until };
  const ended = oneOf(WRITE_ENDS, state);
  if (ended !== undefined)
    return typeof more.here === 'boolean' ? { ...what, state: ended, here: more.here } : undefined;
  const failed = oneOf(WRITE_FAILED, more.failed);
  if (state !== 'open' || !isTime(more.ends) || !isNonce(more.nonce)) return undefined;
  if (more.failed !== undefined && failed === undefined) return undefined;
  const { ends, nonce } = more;
  return { ...what, state, ends, nonce, ...(failed === undefined ? {} : { failed }) };
}

const takerIn = ({ browser, known, nonce }: Parts): TalkTaker | undefined => {
  if (!isId(browser) || !isNonce(nonce)) return undefined;
  if (known === undefined) return { browser, nonce };
  const { name, since } = partsOf(known);
  return isText(name) && isTime(since) ? { browser, known: { name, since }, nonce } : undefined;
};

function askIn(ask: Parts): TalkAsk | undefined {
  const { link, state, agent, until, by } = ask;
  if (!isId(link) || (by !== undefined && !isText(by))) return undefined;
  const where = by === undefined ? {} : { by };
  switch (state) {
    case 'checking':
      return { link, state };
    case 'refused':
      return { link, state, ...where };
    case 'ended': {
      const why = oneOf(ENDED_WHY, ask.why);
      return why === undefined ? undefined : { link, state, why };
    }
    case 'computer': {
      const { strangers } = ask;
      if (!isText(agent) || !isTime(until) || !Array.isArray(strangers) || strangers.length > LIST_MAX)
        return undefined;
      return strangers.every(isText) ? { link, state, agent, until, strangers } : undefined;
    }
    case 'open':
      return openIn(ask, link);
    case 'allowed':
    case 'answered': {
      const { browser, pairing } = ask;
      const [sites, writeNow] = [sitesIn(ask.sites), hostsIn(ask.writeNow)];
      if (!isText(agent)) return undefined;
      return {
        ...{ link, state, agent, ...where },
        ...(isText(browser) ? { browser } : {}),
        ...(isId(pairing) ? { pairing } : {}),
        ...(isTime(until) ? { until } : {}),
        ...(sites === undefined ? {} : { sites }),
        ...(writeNow === undefined ? {} : { writeNow }),
      };
    }
    default:
      return undefined;
  }
}

function openIn(ask: Parts, link: string): TalkAsk | undefined {
  const { agent, agentKey, until, forMs, triesLeft } = ask;
  const [sites, takers] = [sitesIn(ask.sites), listOf(ask.takers, takerIn)];
  const [code, failed] = [oneOf(CODE_STEPS, ask.code), oneOf(FAILED_WHY, ask.failed)];
  if (!isText(agent) || !isBytes(agentKey, PROOF_BYTES) || !isTime(until) || !isLength(forMs)) return undefined;
  if (sites === undefined || sites.length === 0 || takers === undefined || takers.length === 0) return undefined;
  if (code === undefined || (triesLeft !== undefined && !isCount(triesLeft))) return undefined;
  if (ask.failed !== undefined && failed === undefined) return undefined;
  return {
    ...{ link, state: 'open', agent, agentKey, until, sites, forMs, takers, code },
    ...(triesLeft === undefined ? {} : { triesLeft }),
    ...(failed === undefined ? {} : { failed }),
  };
}
