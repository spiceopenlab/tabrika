// What a page's own machinery answers: `pushstate <url>` moves an app that routes by itself, with no load, and `vitals
// [url]` gives how fast the page came (the Core Web Vitals), in agent-browser 0.45's words. The browser keeps a page's
// timings, so `vitals` reads those of the page as it is: agent-browser loads the page again for them, which would lose
// what a person had typed in it. They are read apart from the page's scripts (apart.ts), which could answer otherwise.
// agent-browser's line on React's hydration is left out, as nothing here measures it.
import { apartFrom } from './apart.ts';
import { type BasicSession, pageAt } from './basics.ts';
import { Failure, oneLine, PageError, printed, refused } from './output.ts';
import type { Command } from './types.ts';
import { poll } from './waits.ts';

/** Runs in the page: goes to an address of its own origin without a load, through Next.js's router when the page has
 * one, else as the History API does it, telling the page's router as Back would. Gives the address it is at, and
 * whether a router was asked to leave it. */
function push(url: string): { at: string; routed: boolean } {
  const before = location.href;
  const wanted = new URL(url, before).href;
  if (wanted === before) return { at: before, routed: false };
  const router = (window as { next?: { router?: { push?: (to: string) => unknown } } }).next?.router;
  if (typeof router?.push === 'function') {
    router.push(url);
    return { at: location.href, routed: location.href === before };
  }
  history.pushState(null, '', wanted);
  dispatchEvent(new PopStateEvent('popstate', { state: null }));
  return { at: location.href, routed: false };
}

/** How long a page's router may take to change the address. The wait is the driver's: a page's own timers run slowly
 * in a background tab. */
const ROUTED_MS = 1000;

const PUSHSTATE: Command = {
  usage: 'pushstate <url>',
  async run(call, session) {
    const [url] = call.words;
    if (!url) return refused('Missing arguments for: pushstate', 'Usage: agent-browser pushstate <url>');
    const tab = await session.tabs.current();
    try {
      const asked = `(${push.toString()})(${JSON.stringify(url)})`;
      const { at, routed } = (await tab.evaluate(asked)) as ReturnType<typeof push>;
      // agent-browser says the address at once, which is still the old one while the router works
      const until = Date.now() + ROUTED_MS;
      const moved = async () => {
        const here = String(await tab.evaluate('location.href'));
        return here === at && Date.now() < until ? undefined : here;
      };
      const now = routed ? await poll(moved, 2 * ROUTED_MS) : at;
      return { ...printed(oneLine(now)), data: { url: now } };
    } catch (error) {
      if (!(error instanceof PageError)) throw error;
      throw new Failure(`Evaluation error: ${oneLine(error.message.split('\n')[0] ?? '')}`);
    }
  },
};

/** The page's timings, in milliseconds; null for one the page does not have (yet). */
export interface Vitals {
  url: string;
  ttfb: number | null;
  fcp: number | null;
  lcp: { startTime: number; size: number; element: string | null; url: string | null } | null;
  cls: { score: number; entries: { value: number; startTime: number }[] };
  inp: number | null;
}

/** How long a page may still be drawing its main part, from its start: agent-browser waits as long. */
const SETTLE_MS = 3000;

/** Runs in the page: its timings, once it had `settleMs` since it began to load. */
async function timings(settleMs: number): Promise<Vitals> {
  const left = settleMs - performance.now();
  if (left > 0) await new Promise((next) => setTimeout(next, left));
  /** The entries of a kind the browser kept since the page began. */
  const kept = <T extends PerformanceEntry>(type: string, more: Record<string, unknown> = {}): Promise<T[]> =>
    new Promise((resolve) => {
      if (!PerformanceObserver.supportedEntryTypes.includes(type)) {
        resolve([]);
        return;
      }
      const all: T[] = [];
      const observer = new PerformanceObserver((list) => {
        all.push(...(list.getEntries() as T[]));
      });
      observer.observe({ type, buffered: true, ...more } as PerformanceObserverInit);
      setTimeout(() => {
        all.push(...(observer.takeRecords() as T[]));
        observer.disconnect();
        resolve(all);
      }, 50);
    });
  type Lcp = PerformanceEntry & { size: number; element?: Element | null; url?: string };
  type Shift = PerformanceEntry & { value: number; hadRecentInput: boolean };
  type Event = PerformanceEntry & { interactionId?: number };
  const [paints, largest, shifts, events] = await Promise.all([
    kept('paint'),
    kept<Lcp>('largest-contentful-paint'),
    kept<Shift>('layout-shift'),
    kept<Event>('event', { durationThreshold: 16 }),
  ]);
  const [navigation] = performance.getEntriesByType('navigation') as PerformanceNavigationTiming[];
  const lcp = largest.at(-1);
  // the worst burst of shifts: each within a second of the one before, five seconds at most
  let [score, burst, first, last] = [0, 0, 0, 0];
  const counted = shifts.filter((shift) => !shift.hadRecentInput);
  for (const { value, startTime } of counted) {
    if (startTime - last > 1000 || startTime - first > 5000) [burst, first] = [0, startTime];
    burst += value;
    last = startTime;
    score = Math.max(score, burst);
  }
  const answers = events.filter((event) => (event.interactionId ?? 0) > 0).map(({ duration }) => duration);
  return {
    url: location.href,
    ttfb: navigation === undefined ? null : navigation.responseStart,
    fcp: paints.find(({ name }) => name === 'first-contentful-paint')?.startTime ?? null,
    lcp:
      lcp === undefined
        ? null
        : {
            startTime: lcp.startTime,
            size: lcp.size,
            element: lcp.element?.tagName.toLowerCase() ?? null,
            url: lcp.url || null,
          },
    cls: { score, entries: counted.map(({ value, startTime }) => ({ value, startTime })) },
    inp: answers.length === 0 ? null : Math.max(...answers),
  };
}

const milliseconds = (value: number | null | undefined): string =>
  value === null || value === undefined ? '-' : `${Number(value.toFixed(1))}ms`;

/** The timings as they are printed. */
export function vitalsLines({ url, ttfb, fcp, lcp, cls, inp }: Vitals): string[] {
  const largest = [
    ...(lcp?.element ? [`element: ${oneLine(lcp.element)}`] : []),
    ...(lcp?.url ? [`url: ${oneLine(lcp.url)}`] : []),
  ];
  return [
    `url: ${oneLine(url)}`,
    `ttfb: ${milliseconds(ttfb)}  fcp: ${milliseconds(fcp)}  lcp: ${milliseconds(lcp?.startTime)}  cls: ${Number(cls.score.toFixed(4))}  inp: ${milliseconds(inp)}`,
    ...(largest.length === 0 ? [] : [`lcp: ${largest.join('  ')}`]),
  ];
}

const VITALS: Command = {
  usage: 'vitals [url] [--json]',
  async run(call, session) {
    const [url] = call.words;
    const tab = url === undefined ? await session.tabs.current() : await pageAt(session as BasicSession, url);
    const apart = await apartFrom(tab);
    const found = (await apart(`(${timings.toString()})(${SETTLE_MS})`)) as Vitals;
    return { ...printed(...vitalsLines(found)), data: found };
  },
};

export const PAGE_CALLS: Readonly<Record<string, Command>> = { pushstate: PUSHSTATE, vitals: VITALS };
