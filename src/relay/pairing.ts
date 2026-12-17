// Pairings: an agent that holds no relay token works in one browser profile, the one where the person opened its link
// and clicked Allow, until a set time or until the person ends it (ws#14736). The relay keeps them here and on disk,
// with every secret as a hash: the link's code, the claim the asking program reads its token with, and the token.
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { readFileSync, renameSync, writeFileSync } from 'node:fs';

/** How long a link can be answered. */
export const CODE_MS = 10 * 60_000;
/** How long an allowed pairing waits for its asker to take the token (`ack`) before it ends. */
export const CLAIM_MS = 10 * 60_000;
/** A pairing's length when the asker names none: 8 hours. */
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
}

/** What a link's page shows: `state` is `ask` while it can be answered. */
export type PromptState = 'ask' | 'allowed' | 'refused' | 'used' | 'expired' | 'unknown';

/** What the asker reads with its claim. The token comes with every read once allowed, until the asker's `ack`. */
export interface ClaimView {
  state: PairingState;
  browser?: string;
  until?: string;
  token?: string;
  why?: string;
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

/** The proof a relay gives for a pairing: it holds the pairing's token hash, without sending anything of it. The CLI
 * computes the same from its token, so a program that took the relay's port gets nothing. */
export function pairingProof(token: string, nonce: string): string {
  return createHmac('sha256', hash(token)).update(nonce).digest('hex');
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

  /** Told of each pairing that ends by its time, whichever read noticed it first. */
  private readonly onEnded: (pairing: Pairing) => void;

  constructor(file?: string, now: () => number = Date.now, onEnded: (pairing: Pairing) => void = () => {}) {
    this.file = file;
    this.now = now;
    this.onEnded = onEnded;
    this.load();
  }

  /** A new pairing for `agent`, waiting for the person: its id, the link's code and the asker's claim, each once. */
  ask(agent: string, forMs = DEFAULT_FOR_MS, expect?: string): { pairing: Pairing; code: string; claim: string } {
    if (!Number.isInteger(forMs) || forMs < 60_000 || forMs > MAX_FOR_MS) {
      throw new PairingError(400, 'tabrika: a pairing lasts from 1 minute to 7 days');
    }
    if (expect !== undefined && (expect.trim() === '' || expect.length > 200)) {
      throw new PairingError(400, 'tabrika: --expect names a browser, e.g. "Chrome (someone@example.com)"');
    }
    this.sweep();
    if (this.holding(agent) !== undefined) {
      throw new PairingError(409, `tabrika: ${agent} already has a pairing; end it first (tabrika unpair ${agent})`);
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
      ...(expect === undefined ? {} : { expect: expect.trim() }),
    };
    this.all.set(pairing.id, pairing);
    this.save();
    return { pairing, code, claim };
  }

  /** The waiting or live pairing that holds this agent name, if any. */
  holding(agent: string): Pairing | undefined {
    return [...this.all.values()].find(
      (pairing) => pairing.agent === agent && (pairing.state === 'waiting' || pairing.state === 'allowed'),
    );
  }

  /** What the link's page shows for this id and code. */
  prompt(id: string, code: string): { state: PromptState; pairing?: Pairing } {
    this.sweep();
    const pairing = this.all.get(id);
    if (pairing === undefined || !SECRET.test(code) || !sameHash(code, pairing.codeHash)) return { state: 'unknown' };
    if (pairing.state === 'waiting') return { state: 'ask', pairing };
    if (pairing.state === 'expired') return { state: 'expired', pairing };
    return { state: 'used', pairing };
  }

  /** The person's answer, from the extension of the browser profile `install` named `browser`. The first answer wins. */
  answer(
    id: string,
    code: string,
    allow: boolean,
    install: string,
    browser: string,
  ): { state: PromptState; pairing?: Pairing } {
    const shown = this.prompt(id, code);
    if (shown.state !== 'ask' || shown.pairing === undefined) return shown;
    const pairing = shown.pairing;
    if (!allow) {
      this.finish(pairing, 'refused', 'the person refused it');
      return { state: 'refused', pairing };
    }
    if (pairing.expect !== undefined && !browser.toLowerCase().includes(pairing.expect.toLowerCase())) {
      pairing.browser = browser;
      this.finish(pairing, 'ended', `allowed in ${browser}, not in the expected ${pairing.expect}`);
      return { state: 'refused', pairing };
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
    });
    this.unclaimed.set(pairing.id, token);
    this.save();
    return { state: 'allowed', pairing };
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

  /** The proof for a live pairing, keyed by its token's hash; undefined when there is none. */
  proof(id: string, nonce: string): string | undefined {
    const pairing = this.live(id);
    if (pairing?.tokenHash === undefined) return undefined;
    return createHmac('sha256', pairing.tokenHash).update(nonce).digest('hex');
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

  /** The pairings still waiting for an answer. */
  waiting(): Pairing[] {
    return [...this.all.values()].filter((pairing) => pairing.state === 'waiting');
  }

  /** Ends what is past its time: a link nobody answered, a pairing past its lapse, and one whose asker never took its
   * token; each goes to `onEnded`, whichever read noticed it. Returns the pairings that ended now. Ends are kept a day,
   * so a late answer still shows what happened. */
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
    this.unclaimed.delete(pairing.id);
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
      // A token the asker had not taken was in memory only: that pairing can no longer be used.
      if (pairing.state === 'allowed' && !pairing.acked)
        Object.assign(pairing, { state: 'ended', why: 'the relay restarted before its asker took its token' });
      this.all.set(pairing.id, pairing);
    }
  }

  private save(): void {
    if (this.file === undefined) return;
    const next = `${this.file}.${process.pid}.tmp`;
    writeFileSync(next, `${JSON.stringify({ v: 1, pairings: [...this.all.values()] }, null, 2)}\n`, { mode: 0o600 });
    renameSync(next, this.file);
  }
}
