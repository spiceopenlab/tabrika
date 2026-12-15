// How fast agents load the pages of one site. `fast`, the default, loads at once; `polite` spaces the page loads of one
// site, across every agent and browser, so that the site sees a person's pace rather than a burst. Both stop when a site
// answers "too many requests" (429, or 503 with Retry-After): no agent loads its pages until the site's time is up. A
// guard for the person's accounts, never a disguise: the requests stay those of the person's own browser.

export type Pace = 'fast' | 'polite';

/** In polite mode, the least time between two page loads of one site. */
export const POLITE_GAP_MS = 3000;
/** A load is held at most this long; past it, the agent is told when to come back (its command would time out). */
export const LONGEST_WAIT_MS = 20_000;
/** A site that said "too many" with no Retry-After is left alone this long, twice as long each time it says it again. */
const FIRST_BACKOFF_MS = 30_000;
const LONGEST_BACKOFF_MS = 10 * 60_000;

/** The site a page load goes to: the host and port of an http(s) address; none for any other (about:blank, a file). */
export function siteOf(url: string): string | undefined {
  try {
    const { protocol, host } = new URL(url);
    return protocol === 'http:' || protocol === 'https:' ? host : undefined;
  } catch {
    return undefined;
  }
}

/** Retry-After as milliseconds from now: seconds, or an HTTP date. */
export function retryAfterMs(value: string | undefined, now: number): number | undefined {
  if (value === undefined || value.trim() === '') return undefined;
  const seconds = Number(value);
  if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000);
  const date = Date.parse(value);
  return Number.isNaN(date) ? undefined : Math.max(0, date - now);
}

export type Slot = { waitMs: number } | { site: string; until: number };

export class Pacer {
  private readonly now: () => number;
  /** Polite mode: when the next page load of each site may start. */
  private readonly next = new Map<string, number>();
  /** The sites that said "too many", and until when no agent loads their pages. */
  private readonly closedUntil = new Map<string, number>();
  /** How long each site was last left alone, to double it. */
  private readonly lastBackoff = new Map<string, number>();

  constructor(now: () => number = Date.now) {
    this.now = now;
  }

  /** When an agent may load the page: after `waitMs`, or not before `until` (too long to hold the agent's command). */
  slot(url: string, pace: Pace): Slot {
    const site = siteOf(url);
    if (site === undefined) return { waitMs: 0 };
    const now = this.now();
    let at = Math.max(now, this.closedUntil.get(site) ?? 0);
    if (pace === 'polite') at = Math.max(at, this.next.get(site) ?? 0);
    if (at - now > LONGEST_WAIT_MS) return { site, until: at };
    if (pace === 'polite') this.next.set(site, at + POLITE_GAP_MS);
    return { waitMs: at - now };
  }

  /** A site answered a page load: "too many" leaves it alone for its Retry-After (at most 10 minutes), or a doubling
   * time; a good answer starts the doubling over. Returns until when, or undefined for any other answer. */
  answered(url: string, status: number, retryAfter: string | undefined): number | undefined {
    const site = siteOf(url);
    if (site === undefined) return undefined;
    if (status < 400) this.lastBackoff.delete(site);
    if (!(status === 429 || (status === 503 && retryAfter !== undefined))) return undefined;
    const now = this.now();
    const given = retryAfterMs(retryAfter, now);
    const doubled = Math.min((this.lastBackoff.get(site) ?? FIRST_BACKOFF_MS / 2) * 2, LONGEST_BACKOFF_MS);
    const backoff = Math.min(given ?? doubled, LONGEST_BACKOFF_MS);
    this.lastBackoff.set(site, given ?? doubled);
    const until = now + backoff;
    this.closedUntil.set(site, Math.max(this.closedUntil.get(site) ?? 0, until));
    return until;
  }
}
