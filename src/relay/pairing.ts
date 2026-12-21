// Pairings: an agent that holds no relay token works in one browser profile, the one where the person opened its link
// and clicked Allow, until a set time or until the person ends it. The relay keeps them here and on disk,
// with every secret as a hash: the link's code, the claim the asking program reads its token with, and the token.
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { VERSION } from '../version/version.ts';
import {
  checkAnswer,
  GrantError,
  keptGrant,
  type PairGrant,
  SITES_REQUIRED,
  type Site,
  skippedSites,
  takeSites,
} from './grant.ts';
import { madeSince, SITE_POWERS_SINCE } from './made-since.ts';
import { isLocalNetworkHost } from './site-names.ts';

/** How long a link can be answered. */
export const CODE_MS = 10 * 60_000;
/** How long an allowed pairing waits for its asker to take the token (`ack`) before it ends. */
export const CLAIM_MS = 10 * 60_000;
/** A pairing's length when an asker that names no sites gives none: 8 hours, as before 0.11.0 (an asker that names
 * sites asks 1 hour, grant.ts `ASK_FOR_MS`). */
export const DEFAULT_FOR_MS = 8 * 60 * 60_000;
/** The longest a pairing may last: 7 days. */
export const MAX_FOR_MS = 7 * 24 * 60 * 60_000;
/** How many pairings may wait for an answer at once. */
export const MAX_WAITING = 5;

/** waiting: the link is out. allowed: the person clicked Allow. The rest are ends. */
export type PairingState = 'waiting' | 'allowed' | 'refused' | 'expired' | 'ended';

/** One pairing as kept on disk: no secret in clear. */
export interface Pairing {
  id: string;
  agent: string;
  /** How long it lasts once allowed. */
  forMs: number;
  created: string;
  /** Until when the link can be answered. */
  codeUntil: string;
  codeHash: string;
  claimHash: string;
  state: PairingState;
  /** The install id of the browser profile that allowed it. */
  install?: string;
  /** That browser's name when it allowed it ("Google Chrome (someone@example.com)"). */
  browser?: string;
  /** The asker's `--expect`: an Allow from a browser whose name does not hold it ends the pairing at once. */
  expect?: string;
  allowedAt?: string;
  /** When it lapses. */
  until?: string;
  tokenHash?: string;
  /** The asker took its token. */
  acked?: boolean;
  /** Why it ended, for the log and the asker. */
  why?: string;
  /** A remote pairing (part 2): it goes through the meeting point, and `acked` means the room is confirmed: by the
   * person's Allow from 0.12.0, by the number they confirmed with an extension older than that. */
  remote?: RemoteKept;
  /** The fingerprint of the key its agent proved before the Allow (0.12.0): every later connection must prove the same
   * key, after a restart too. */
  agentKey?: string;
  /** It was made with the key proof (0.12.0). */
  proof?: boolean;
  /** Its sites (0.11.0), sorted by host: the ones the agent asked while it waits, the ones the person kept once allowed
   * (with `forMs` the length the person picked). None for a pairing that names no sites, as before 0.11.0. */
  sites?: Site[];
  /** Its Write sites whose first change the person allowed in its browser (0.13.0), sorted: the browser keeps the Read
   * rules on the others. The browser's rules hold it; this record is what the agent and the log are told. */
  writeAllowed?: string[];
  /** The device that allowed it (0.22.0), by its passkey's id and its name then; none for one allowed on this computer. */
  device?: { credential: string; name: string };
  /** The name its browser kept its agent's key under as it was allowed (0.22.0). */
  knownAs?: string;
  /** The Tabrika version it was made under (0.16.0): it keeps the rules of that version until it ends, a record with
   * none counting as made before 0.16.0 (cookies.ts `siteDataOpen`). */
  version?: string;
}

/** What the relay keeps of a remote pairing: the meeting point, the browser seat's secret now, and K once the agent
 * connected. In clear, in pairings.json at mode 600, as the agent's token file holds its side. */
export interface RemoteKept {
  host: string;
  seat: string;
  key?: string;
}

/** Why a stored pairing that names no sites ended when the relay loaded, once sites are required. */
export const UNSCOPED = 'it was made before Tabrika 0.11.0 and names no sites';
/** Why a live pairing made before 0.18.0 that names a local address ended as the relay read it. */
export const LOCAL_BEFORE =
  'it was made before Tabrika 0.18.0, when no local address opened, and names one: ask the person for a new pairing';
/** Why a remote link ended (0.12.0): its agent never connected in 60 seconds; a sixth link waited for an answer with
 * its agent connected; a signature or the code's commitment did not check; three wrong codes; the person forgot the
 * agent's key. */
export const NEVER_CONNECTED = 'its agent never connected';
export const TOO_MANY = 'too many links waited for an answer at once';
export const SIGNATURE_BAD = "its agent's key proof did not check";
export const CODE_LOCKED = 'three wrong codes were typed';
export const FORGOTTEN = "the person forgot its agent's key";
/** Why a pairing or a link made through a hub ended once that hub was not saved any more (0.20.0): the person removed
 * it, now or while the relay was stopped, or the list of hubs was damaged and set aside. */
export const HUB_REMOVED = 'the hub it came through is not saved on this computer any more';
/** Why a remote link that waited for the person ended when the relay loaded: its card, its code and its end of the room
 * lived in the relay's memory alone, so nothing could allow it any more. Its page says `restarted`. */
export const RESTARTED = 'the relay restarted while its link waited for the person';

/** What a link's page shows: `state` is `ask` while it can be answered. `answer-refused`: the relay did not take the
 * page's answer (the pairing still waits); `no-sites`: a remote link that names no sites. From 0.12.0 a remote link's
 * card proves its agent's key before Allow (extension/src/protocol.ts, `PairPrompt`): `waiting-agent` (and
 * `meeting-point-down` while the relay cannot reach the meeting point), `known`, `known-code`, `new`, `older`,
 * `name-clash` and `code-wrong` while it waits, and the ends `code-locked`, `signature-bad` and `stopped` (its agent
 * never connected, or too many links waited); `restarted`, a remote link that waited when the relay restarted
 * (`RESTARTED`), which the page already shows when it loses its link. The number check before it is gone. */
export type PromptState =
  | 'answer-refused'
  | 'no-sites'
  | 'ask'
  | 'allowed'
  | 'refused'
  | 'used'
  | 'expired'
  | 'unknown'
  | 'meeting-point-down'
  | 'stopped'
  | 'restarted'
  | 'waiting-agent'
  | 'known'
  | 'known-code'
  | 'new'
  | 'older'
  | 'name-clash'
  | 'code-wrong'
  | 'code-locked'
  | 'signature-bad';

/** What the asker reads with its claim. The token comes with every read once allowed, until the asker's `ack`. */
export interface ClaimView {
  state: PairingState;
  browser?: string;
  until?: string;
  token?: string;
  why?: string;
  /** The sites the agent asked while it waits, the ones the person kept once allowed (0.11.0). */
  sites?: Site[];
}

/** The person's answer as `Pairings.answer` took it; `why` with `answer-refused`, and `asked`, the ask as the link made it
 * (the first connection's key binds it), with an Allow. */
export interface Answered {
  state: PromptState;
  pairing?: Pairing;
  why?: string;
  asked?: { forMs: number; sites?: Site[] };
}

/** A stored pairing the relay ended at load, with its room at the meeting point, which the relay ends too. */
export interface EndedAtLoad {
  pairing: Pairing;
  room?: RemoteKept;
}

/** How a relay's pairings are kept. */
export interface PairingsOptions {
  /** Pairings that name no sites are ended at load (grant.ts `SITES_REQUIRED` by default). */
  sitesRequired?: boolean;
  /** The hosts of the hubs saved now (0.20.0): a remote pairing made through another is ended at load. None given: which
   * ones are saved is not known, and none is ended for it. */
  hubs?: ReadonlySet<string>;
}

export class PairingError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

const ID = /^[A-Za-z0-9_-]{22}$/;
const SECRET = /^[A-Za-z0-9_-]{43}$/;

export const isPairingId = (id: string): boolean => ID.test(id);

const hash = (secret: string): string => createHash('sha256').update(secret).digest('base64url');

function sameHash(secret: string, stored: string | undefined): boolean {
  if (stored === undefined) return false;
  const given = Buffer.from(hash(secret));
  const kept = Buffer.from(stored);
  return given.length === kept.length && timingSafeEqual(given, kept);
}

const random = (bytes: number): string => randomBytes(bytes).toString('base64url');

/** What every proof of the relay's signs, a label and the nonce (0.11.0): never a bare nonce, so no other HMAC with the
 * same key can be taken from a `/proof` answer. */
export const proofText = (nonce: string): string => `tabrika proof: ${nonce}`;

/** The proof a relay gives for a pairing: it holds the pairing's token hash, without sending anything of it. The CLI
 * computes the same from its token, so a program that took the relay's port gets nothing. */
export function pairingProof(token: string, nonce: string): string {
  return createHmac('sha256', hash(token)).update(proofText(nonce)).digest('hex');
}

/** A duration such as `8h`, `90m`, `2d` or `45s`, in milliseconds; undefined when it is not one. */
export function parseDuration(text: string): number | undefined {
  const match = /^(\d{1,6})(s|m|h|d)$/.exec(text.trim());
  if (!match) return undefined;
  const unit = { s: 1_000, m: 60_000, h: 3_600_000, d: 86_400_000 }[match[2] as 's' | 'm' | 'h' | 'd'];
  return Number(match[1]) * unit;
}

export class Pairings {
  private readonly file: string | undefined;
  private readonly now: () => number;
  private readonly all = new Map<string, Pairing>();
  /** Tokens of allowed pairings whose asker has not taken them yet: in memory only, never on disk. */
  private readonly unclaimed = new Map<string, string>();
  /** Remote links whose agent has not connected yet (0.12.0): they count toward MAX_WAITING and hold their agent name
   * only once it did (`connected`). In memory only. */
  private readonly unconnected = new Set<string>();

  /** Told of each pairing that ends by its time, whichever read noticed it first. */
  private readonly onEnded: (pairing: Pairing) => void;
  private readonly sitesRequired: boolean;
  private readonly hubs: ReadonlySet<string> | undefined;
  /** The stored pairings ended at load (they named no sites, or a remote link waited), until the relay takes them. */
  private endedAtLoad: EndedAtLoad[] = [];

  constructor(
    file?: string,
    now: () => number = Date.now,
    onEnded: (pairing: Pairing) => void = () => {},
    options: PairingsOptions = {},
  ) {
    this.file = file;
    this.now = now;
    this.onEnded = onEnded;
    this.sitesRequired = options.sitesRequired ?? SITES_REQUIRED;
    this.hubs = options.hubs;
    this.load();
  }

  /** The pairings ended at load, each once: those that name no sites (`sitesRequired`) and those made before 0.18.0 that
   * name a local address (`LOCAL_BEFORE`) or came through a hub that is not saved any more (`HUB_REMOVED`), whose tabs
   * the relay closes and whose person it tells, and the remote links that waited for the person (`RESTARTED`); the relay
   * ends the room of each. */
  takeEndedAtLoad(): EndedAtLoad[] {
    const ended = this.endedAtLoad;
    this.endedAtLoad = [];
    return ended;
  }

  /** A new pairing for `agent`, waiting for the person: its id, the link's code and the asker's claim, each once. With
   * `sites` (cleaned and sorted, grant.ts) the person keeps the same or fewer of them on the page. */
  ask(
    agent: string,
    forMs = DEFAULT_FOR_MS,
    expect?: string,
    sites?: Site[],
  ): { pairing: Pairing; code: string; claim: string } {
    if (!Number.isInteger(forMs) || forMs < 60_000 || forMs > MAX_FOR_MS) {
      throw new PairingError(400, 'tabrika: a pairing lasts from 1 minute to 7 days');
    }
    if (expect !== undefined && (expect.trim() === '' || expect.length > 200)) {
      throw new PairingError(400, 'tabrika: --expect names a browser, e.g. "Chrome (someone@example.com)"');
    }
    this.sweep();
    if (this.holding(agent) !== undefined) {
      throw new PairingError(
        409,
        `tabrika: ${agent} already has a pairing: ask the person to end it (right-click the Tabrika icon, End), then ask again`,
      );
    }
    if (this.waiting().length >= MAX_WAITING) {
      throw new PairingError(409, `tabrika: ${MAX_WAITING} pairings already wait for an answer; try again later`);
    }
    const [code, claim] = [random(32), random(32)];
    const now = this.now();
    const pairing: Pairing = {
      id: random(16),
      agent,
      forMs,
      created: new Date(now).toISOString(),
      codeUntil: new Date(now + CODE_MS).toISOString(),
      codeHash: hash(code),
      claimHash: hash(claim),
      state: 'waiting',
      version: VERSION,
      ...(expect === undefined ? {} : { expect: expect.trim() }),
      ...(sites === undefined ? {} : { sites }),
    };
    this.all.set(pairing.id, pairing);
    this.save();
    return { pairing, code, claim };
  }

  /** A remote link the relay had not seen, opened in a browser: a pairing waiting for the person, like `ask`'s, but its
   * id, code, agent and length come from the link the agent made, and it has no claim (the agent's end takes K through
   * the meeting point instead of a token). `unconnected` (0.12.0): it counts toward MAX_WAITING and holds its agent
   * name only once its agent connected (`connected`). */
  remoteAsk(
    id: string,
    code: string,
    agent: string,
    forMs: number,
    remote: RemoteKept,
    sites?: Site[],
    unconnected = false,
  ): Pairing {
    if (!ID.test(id) || !SECRET.test(code) || this.all.has(id)) {
      throw new PairingError(400, 'tabrika: not a new remote link');
    }
    if (!Number.isInteger(forMs) || forMs < 60_000 || forMs > MAX_FOR_MS) {
      throw new PairingError(400, 'tabrika: a pairing lasts from 1 minute to 7 days');
    }
    this.sweep();
    if (this.holding(agent) !== undefined) throw new PairingError(409, `tabrika: ${agent} already has a pairing`);
    if (!unconnected && this.waiting().length >= MAX_WAITING) {
      throw new PairingError(409, `tabrika: ${MAX_WAITING} pairings already wait for an answer`);
    }
    if (unconnected) this.unconnected.add(id);
    const now = this.now();
    const pairing: Pairing = {
      id,
      agent,
      forMs,
      created: new Date(now).toISOString(),
      codeUntil: new Date(now + CODE_MS).toISOString(),
      codeHash: hash(code),
      claimHash: '',
      state: 'waiting',
      version: VERSION,
      remote,
      ...(sites === undefined ? {} : { sites }),
    };
    this.all.set(id, pairing);
    this.save();
    return pairing;
  }

  /** Whether the relay holds a pairing with this id, in any state. */
  has(id: string): boolean {
    return this.all.has(id);
  }

  /** The waiting pairing with this id, if any. */
  waitingOne(id: string): Pairing | undefined {
    this.sweep();
    const pairing = this.all.get(id);
    return pairing?.state === 'waiting' ? pairing : undefined;
  }

  /** A remote link's agent connected (0.12.0): from now it counts toward MAX_WAITING and holds its name. `full` when
   * MAX_WAITING others already wait, `held` when another pairing holds its name: it does not wait then. */
  connected(id: string): 'ok' | 'full' | 'held' {
    if (!this.unconnected.has(id)) return 'ok';
    const pairing = this.all.get(id);
    if (pairing === undefined) return 'ok';
    if (this.holding(pairing.agent) !== undefined) return 'held';
    if (this.waiting().length >= MAX_WAITING) return 'full';
    this.unconnected.delete(id);
    return 'ok';
  }

  /** A link opened on a device that no browser takes from there (0.22.0): as if it was never opened, so that the person
   * may open it on the computer. */
  letGo({ id, state }: Pairing): void {
    if (state !== 'waiting') return;
    this.all.delete(id);
    this.unconnected.delete(id);
    this.save();
  }

  /** Keeps a change the relay made to a pairing's `remote`. */
  changed(): void {
    this.save();
  }

  /** The waiting or live pairing that holds this agent name, if any: a remote link whose agent has not connected holds
   * none. */
  holding(agent: string): Pairing | undefined {
    return [...this.all.values()].find(
      (pairing) =>
        pairing.agent === agent &&
        (pairing.state === 'waiting' || pairing.state === 'allowed') &&
        !this.unconnected.has(pairing.id),
    );
  }

  /** What the link's page shows for this id and code: a remote link that waited when the relay restarted says so, with
   * nothing to allow. */
  prompt(id: string, code: string): { state: PromptState; pairing?: Pairing } {
    this.sweep();
    const pairing = this.all.get(id);
    if (pairing === undefined || !SECRET.test(code) || !sameHash(code, pairing.codeHash)) return { state: 'unknown' };
    if (pairing.state === 'waiting') return { state: 'ask', pairing };
    if (pairing.state === 'expired') return { state: 'expired', pairing };
    if (pairing.state === 'ended' && pairing.why === RESTARTED) return { state: 'restarted', pairing };
    return { state: 'used', pairing };
  }

  /** The person's answer, from the extension of the browser profile `install` named `browser`. The first answer wins.
   * An Allow of a pairing that names its sites carries what the person kept (`grant`): the relay takes it only when it
   * keeps the same or fewer sites, the same or less access, and a length of the menu; else `answer-refused`, with why,
   * and the pairing still waits. A Write site whose second question the answer skips (0.19.0) is recorded with the
   * Allow, in one save, as its first change allowed. A remote link's Allow comes from its card (0.12.0), and confirms
   * its room at once
   * (`acked`); `keyed` binds it to the agent key it proved (`agentKey`), if any, with the name its browser knows it by
   * and the device that allowed it (0.22.0). */
  answer(
    id: string,
    code: string,
    allow: boolean,
    install: string,
    browser: string,
    grant?: unknown,
    keyed?: Pick<Pairing, 'agentKey' | 'knownAs' | 'device'>,
  ): Answered {
    const shown = this.prompt(id, code);
    if (shown.state !== 'ask' || shown.pairing === undefined) return shown;
    return this.answerTo(shown.pairing, allow, install, browser, grant, keyed);
  }

  /** The same for a link whose code was checked as it was opened (0.22.0). The first answer wins here too. */
  answerTo(
    pairing: Pairing,
    allow: boolean,
    install: string,
    browser: string,
    grant?: unknown,
    keyed?: Pick<Pairing, 'agentKey' | 'knownAs' | 'device'>,
  ): Answered {
    if (this.waitingOne(pairing.id) !== pairing) return { state: 'used', pairing };
    const asked = { forMs: pairing.forMs, ...(pairing.sites === undefined ? {} : { sites: pairing.sites }) };
    const why =
      allow && pairing.sites !== undefined
        ? checkAnswer({ sites: pairing.sites, forMs: pairing.forMs }, grant)
        : undefined;
    if (why !== undefined) return { state: 'answer-refused', pairing, why };
    if (!allow) {
      this.finish(pairing, 'refused', 'the person refused it');
      return { state: 'refused', pairing };
    }
    if (pairing.expect !== undefined && !browser.toLowerCase().includes(pairing.expect.toLowerCase())) {
      pairing.browser = browser;
      this.finish(pairing, 'ended', `allowed in ${browser}, not in the expected ${pairing.expect}`);
      return { state: 'refused', pairing };
    }
    if (pairing.sites !== undefined) {
      const kept = grant as PairGrant;
      const skipped = skippedSites(kept);
      Object.assign(pairing, keptGrant(kept), skipped.length === 0 ? {} : { writeAllowed: skipped });
    }
    const now = this.now();
    const token = random(32);
    Object.assign(pairing, {
      state: 'allowed',
      install,
      browser,
      allowedAt: new Date(now).toISOString(),
      until: new Date(now + pairing.forMs).toISOString(),
      tokenHash: hash(token),
      ...(pairing.remote === undefined ? {} : { acked: true }),
      ...(keyed?.agentKey === undefined ? {} : { agentKey: keyed.agentKey, proof: true }),
      ...(keyed?.knownAs === undefined ? {} : { knownAs: keyed.knownAs }),
      ...(keyed?.device === undefined ? {} : { device: keyed.device }),
    });
    if (pairing.remote === undefined) this.unclaimed.set(pairing.id, token);
    this.save();
    return { state: 'allowed', pairing, asked };
  }

  /** What the asker reads with its claim; undefined for a wrong id or claim. */
  claimView(id: string, claim: string): ClaimView | undefined {
    this.sweep();
    const pairing = this.all.get(id);
    if (pairing === undefined || !SECRET.test(claim) || !sameHash(claim, pairing.claimHash)) return undefined;
    const token = pairing.state === 'allowed' && !pairing.acked ? this.unclaimed.get(id) : undefined;
    return {
      state: pairing.state,
      ...(pairing.browser === undefined ? {} : { browser: pairing.browser }),
      ...(pairing.until === undefined ? {} : { until: pairing.until }),
      ...(token === undefined ? {} : { token }),
      ...(pairing.why === undefined ? {} : { why: pairing.why }),
      ...(pairing.sites === undefined ? {} : { sites: pairing.sites }),
    };
  }

  /** The asker took its token: it is no longer given. */
  ack(id: string, claim: string): boolean {
    const pairing = this.all.get(id);
    if (pairing === undefined || pairing.state !== 'allowed' || !sameHash(claim, pairing.claimHash)) return false;
    pairing.acked = true;
    this.unclaimed.delete(id);
    this.save();
    return true;
  }

  /** The live pairing this token opens, if any. */
  byToken(token: string): Pairing | undefined {
    if (!SECRET.test(token)) return undefined;
    this.sweep();
    return [...this.all.values()].find((pairing) => pairing.state === 'allowed' && sameHash(token, pairing.tokenHash));
  }

  /** The live pairing with this id, if any. */
  live(id: string): Pairing | undefined {
    this.sweep();
    const pairing = this.all.get(id);
    return pairing?.state === 'allowed' ? pairing : undefined;
  }

  /** The person allowed the first change on `site` of a live pairing in its browser (0.13.0): kept with it, here and on
   * disk. Whether it was kept now: false, and nothing kept, unless `site` is one of the pairing's Write sites, and false
   * for a site kept already, which stays. The relay tells the agent only when it is kept now, so once per site. */
  allowWrite(id: string, site: string): boolean {
    const pairing = this.live(id);
    if (pairing?.sites?.some((each) => each.host === site && each.write) !== true) return false;
    const allowed = pairing.writeAllowed ?? [];
    if (allowed.includes(site)) return false;
    pairing.writeAllowed = [...allowed, site].sort();
    this.save();
    return true;
  }

  /** The browser that holds a live pairing holds `site` at Read (it said which sites it lifted, or it asks the person
   * before the first change there), whatever is kept here: an Allow kept for it goes, here and on disk, so that the
   * agent gets no sign-in cookie of it, and the person's answer counts. */
  heldAtRead(id: string, site: string): void {
    const pairing = this.live(id);
    if (pairing?.writeAllowed?.includes(site) !== true) return;
    const left = pairing.writeAllowed.filter((each) => each !== site);
    if (left.length > 0) pairing.writeAllowed = left;
    else delete pairing.writeAllowed;
    this.save();
  }

  /** The proof for a live pairing, keyed by its token's hash; undefined when there is none. */
  proof(id: string, nonce: string): string | undefined {
    const pairing = this.live(id);
    if (pairing?.tokenHash === undefined) return undefined;
    return createHmac('sha256', pairing.tokenHash).update(proofText(nonce)).digest('hex');
  }

  /** Ends a waiting or live pairing. */
  end(pairing: Pairing, why: string): void {
    if (pairing.state === 'waiting' || pairing.state === 'allowed') this.finish(pairing, 'ended', why);
  }

  /** The live pairings, those of one browser profile when `install` is given. */
  allowed(install?: string): Pairing[] {
    this.sweep();
    return [...this.all.values()].filter(
      (pairing) => pairing.state === 'allowed' && (install === undefined || pairing.install === install),
    );
  }

  /** Every pairing that has not ended: the live ones and each link that can still be answered, a remote link whose agent
   * has not connected included. */
  open(): Pairing[] {
    return [...this.all.values()].filter(({ state }) => state === 'waiting' || state === 'allowed');
  }

  /** The pairings still waiting for an answer: a remote link whose agent has not connected is not one yet. */
  waiting(): Pairing[] {
    return [...this.all.values()].filter((pairing) => pairing.state === 'waiting' && !this.unconnected.has(pairing.id));
  }

  /** Ends what is past its time: a link nobody answered, a pairing past its lapse, and one on this computer whose asker
   * never took its token (a remote pairing is `acked` at its Allow, its room confirmed then); each goes to `onEnded`,
   * whichever read noticed it. Returns the pairings that ended now. Ends are kept a day, so a late answer still shows
   * what happened. */
  sweep(): Pairing[] {
    const now = this.now();
    const ended: Pairing[] = [];
    for (const pairing of this.all.values()) {
      if (pairing.state === 'waiting' && Date.parse(pairing.codeUntil) <= now) {
        this.finish(pairing, 'expired', 'nobody answered its link in 10 minutes', false);
        ended.push(pairing);
      } else if (pairing.state === 'allowed' && pairing.until !== undefined && Date.parse(pairing.until) <= now) {
        this.finish(pairing, 'ended', 'its time ran out', false);
        ended.push(pairing);
      } else if (
        pairing.state === 'allowed' &&
        pairing.remote === undefined &&
        !pairing.acked &&
        pairing.allowedAt !== undefined &&
        Date.parse(pairing.allowedAt) + CLAIM_MS <= now
      ) {
        this.finish(pairing, 'ended', 'its asker never took its token', false);
        ended.push(pairing);
      } else if (
        pairing.state !== 'waiting' &&
        pairing.state !== 'allowed' &&
        Date.parse(pairing.created) + 86_400_000 <= now
      ) {
        this.all.delete(pairing.id);
      }
    }
    if (ended.length > 0) this.save();
    for (const pairing of ended) this.onEnded(pairing);
    return ended;
  }

  private finish(pairing: Pairing, state: PairingState, why: string, save = true): void {
    pairing.state = state;
    pairing.why = why;
    // An ended remote pairing keeps no key: the day its record stays is for its page and the log, not for K.
    if (pairing.remote !== undefined) {
      delete pairing.remote.key;
      pairing.remote.seat = '';
    }
    this.unclaimed.delete(pairing.id);
    this.unconnected.delete(pairing.id);
    if (save) this.save();
  }

  private load(): void {
    if (this.file === undefined) return;
    let kept: { pairings?: Pairing[] };
    try {
      kept = JSON.parse(readFileSync(this.file, 'utf8')) as { pairings?: Pairing[] };
    } catch {
      return; // none yet, or unreadable: start empty
    }
    for (const pairing of kept.pairings ?? []) {
      if (typeof pairing?.id !== 'string' || !ID.test(pairing.id)) continue;
      // A token the asker had not taken was in memory only: that pairing can no longer be used. A remote pairing is
      // `acked` at its Allow from 0.12.0; one that is not was allowed by a relay older than that, whose person had not
      // confirmed the number yet when it stopped.
      if (pairing.state === 'allowed' && !pairing.acked) {
        const why =
          pairing.remote === undefined
            ? 'the relay restarted before its asker took its token'
            : 'the relay restarted before the person confirmed the number of a link older than 0.12.0';
        Object.assign(pairing, { state: 'ended', why });
        if (pairing.remote !== undefined) {
          delete pairing.remote.key;
          pairing.remote.seat = '';
        }
      }
      // A remote link that waited for the person: its card, its code and its end of the room were in memory only, so
      // nothing can allow it now. It ends, freeing its agent name and its waiting slot, and the relay ends its room.
      if (pairing.state === 'waiting' && pairing.remote !== undefined) {
        const room = { ...pairing.remote };
        this.finish(pairing, 'ended', RESTARTED, false);
        this.endedAtLoad.push({ pairing, room });
      }
      // Once sites are required, a live pairing that names none (made before 0.11.0), or whose sites cannot be read,
      // ends now: an every-site pairing never outlives the release that holds pairings to their sites.
      if (this.sitesRequired && (pairing.state === 'waiting' || pairing.state === 'allowed') && !readable(pairing)) {
        const room = pairing.remote === undefined ? undefined : { ...pairing.remote };
        this.finish(pairing, 'ended', UNSCOPED, false);
        this.endedAtLoad.push({ pairing, ...(room === undefined ? {} : { room }) });
      }
      // A site such as `nas.lan` could be kept before 0.18.0 and never opened: the person allowed that. It would open
      // now, so the pairing ends.
      if ((pairing.state === 'waiting' || pairing.state === 'allowed') && keptLocalBefore(pairing)) {
        const room = pairing.remote === undefined ? undefined : { ...pairing.remote };
        this.finish(pairing, 'ended', LOCAL_BEFORE, false);
        this.endedAtLoad.push({ pairing, ...(room === undefined ? {} : { room }) });
      }
      // The person removed the hub it came through while the relay was stopped.
      if (
        pairing.state === 'allowed' &&
        pairing.remote !== undefined &&
        this.hubs?.has(pairing.remote.host) === false
      ) {
        const room = { ...pairing.remote };
        this.finish(pairing, 'ended', HUB_REMOVED, false);
        this.endedAtLoad.push({ pairing, room });
      }
      // The Write sites allowed (0.13.0) count only as Write sites of the pairing.
      if (pairing.writeAllowed !== undefined) {
        const writes = new Set((pairing.sites ?? []).filter(({ write }) => write).map(({ host }) => host));
        const kept = Array.isArray(pairing.writeAllowed)
          ? [...new Set(pairing.writeAllowed.filter((host) => typeof host === 'string' && writes.has(host)))].sort()
          : [];
        if (kept.length > 0) pairing.writeAllowed = kept;
        else delete pairing.writeAllowed;
      }
      this.all.set(pairing.id, pairing);
    }
    if (this.endedAtLoad.length > 0) this.save();
  }

  private save(): void {
    if (this.file === undefined) return;
    const next = `${this.file}.${process.pid}.tmp`;
    writeFileSync(next, `${JSON.stringify({ v: 1, pairings: [...this.all.values()] }, null, 2)}\n`, { mode: 0o600 });
    renameSync(next, this.file);
  }
}

/** Whether a stored pairing names a local address and was made before one could open (0.18.0). */
const keptLocalBefore = (pairing: Pairing): boolean =>
  !madeSince(pairing.version, SITE_POWERS_SINCE) &&
  readable(pairing) &&
  (pairing.sites ?? []).some(({ host }) => isLocalNetworkHost(host));

/** Whether a stored pairing's sites can be read as an ask's (grant.ts `takeSites`). */
function readable(pairing: Pairing): boolean {
  try {
    takeSites(pairing.sites);
    return true;
  } catch (error) {
    if (error instanceof GrantError) return false;
    throw error;
  }
}
