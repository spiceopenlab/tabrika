// `wait`, in agent-browser 0.45's words (test/driver/golden/r-wait.txt): for a time (`wait 500`), for an element to
// be visible (or `--state hidden|attached|detached`), for text to show on the page (`--text`), for the address
// (`--url`, a part of it or a glob), for the page's load (`--load`), or for a script to be truthy (`--fn`). Each
// waits up to `--timeout` ms, 25 s by default, and then fails with `Wait timed out after <n>ms`. The page is asked
// again every 100 ms; a page that is between documents, or an element not there yet, is asked again.
import { flagValue, has, strange } from './args.ts';
import { CdpError } from './cdp.ts';
import { onElement, type Resolve } from './element-call.ts';
import { STATES } from './inspect.ts';
import { done, Failure, NotYet, PageError, printed, refused, valueText } from './output.ts';
import type { Command, Tab } from './types.ts';

/** How long a wait lasts when it is given no `--timeout`: agent-browser's, or AGENT_BROWSER_DEFAULT_TIMEOUT. */
export const WAIT_MS = 25_000;
/** How often the page is asked again. */
export const POLL_MS = 100;

/** Time, for the waits; a test gives its own. A sleep that is called off ends at once. */
export interface Clock {
  now(): number;
  sleep(ms: number, off?: AbortSignal): Promise<void>;
}

export const REAL_CLOCK: Clock = {
  now: () => Date.now(),
  sleep: (ms, off) =>
    new Promise((resolve) => {
      const timer = setTimeout(resolve, ms);
      off?.addEventListener(
        'abort',
        () => {
          clearTimeout(timer);
          resolve();
        },
        { once: true },
      );
    }),
};

const TIMED_OUT = Symbol('timed out');

/** Asks `check` until it gives something other than undefined, every `everyMs`, and gives that; after `timeoutMs`
 * it fails, even while a check is still waiting on the page. */
export async function poll<T>(
  check: () => Promise<T | undefined>,
  timeoutMs: number,
  clock: Clock = REAL_CLOCK,
  everyMs = POLL_MS,
): Promise<T> {
  const until = clock.now() + timeoutMs;
  const ended = new AbortController();
  const deadline = clock.sleep(timeoutMs, ended.signal).then(() => TIMED_OUT);
  try {
    for (;;) {
      const found = await Promise.race([check(), deadline]);
      if (found === TIMED_OUT) break;
      if (found !== undefined) return found as T;
      const left = until - clock.now();
      if (left <= 0) break;
      if ((await Promise.race([clock.sleep(Math.min(everyMs, left), ended.signal), deadline])) === TIMED_OUT) break;
    }
  } finally {
    ended.abort();
  }
  throw new Failure(`Wait timed out after ${timeoutMs}ms`);
}

/** The wait's length: `--timeout`, else the caller's AGENT_BROWSER_DEFAULT_TIMEOUT, else 25 s. */
export function timeoutOf(given: string | undefined, env: Readonly<Record<string, string | undefined>> = {}): number {
  for (const value of [given, env.AGENT_BROWSER_DEFAULT_TIMEOUT]) {
    if (value !== undefined && /^\d+$/.test(value.trim())) return Number(value.trim());
  }
  return WAIT_MS;
}

/** Whether an address is the one waited for: a glob (`**` any text, `*` any text but `/`) matches the whole address;
 * a pattern without `*` matches any part of it. */
export function urlMatches(url: string, pattern: string): boolean {
  if (!pattern.includes('*')) return url.includes(pattern);
  const literal = (text: string) => text.replace(/[.+?^${}()|[\]\\]/g, '\\$&');
  const source = pattern
    .split('**')
    .map((part) => part.split('*').map(literal).join('[^/]*'))
    .join('.*');
  return new RegExp(`^${source}$`).test(url);
}

/** A check that the page could not answer yet (it is between documents, or its script threw) is asked again; a
 * dialog, a closed connection and the relay's own refusals end the wait. */
async function soft<T>(check: () => Promise<T | undefined>): Promise<T | undefined> {
  try {
    return await check();
  } catch (error) {
    if (error instanceof PageError) return undefined;
    if (error instanceof CdpError && !error.message.startsWith('tabrika: ')) return undefined;
    throw error;
  }
}

/** The page's load, by agent-browser's names; a name it does not know waits for the load, as agent-browser does.
 * The network is idle once the page is loaded and no resource of it ended in the last half second. */
export function loadCheck(state: string): string {
  if (state === 'domcontentloaded') return `document.readyState !== 'loading'`;
  if (state === 'networkidle') {
    return `(() => {
      if (document.readyState !== 'complete') return false;
      const ended = performance.getEntriesByType('resource').map((entry) => entry.responseEnd || entry.startTime);
      return performance.now() - Math.max(0, ...ended) >= 500;
    })()`;
  }
  return `document.readyState === 'complete'`;
}

const SELECTOR_STATES = ['visible', 'hidden', 'attached', 'detached'] as const;
type SelectorState = (typeof SELECTOR_STATES)[number];

/** Whether an element is in the state waited for: found or not (an unknown ref is an element not there yet, as
 * agent-browser takes it), then visible or not. */
async function inState(tab: Tab, resolve: Resolve, target: string, state: SelectorState): Promise<boolean> {
  let element: Awaited<ReturnType<Resolve>> | undefined;
  try {
    element = await resolve(tab, target);
  } catch (error) {
    if (!(error instanceof Failure) && !(error instanceof CdpError && !error.message.startsWith('tabrika: '))) {
      throw error;
    }
  }
  if (element === undefined) return state === 'hidden' || state === 'detached';
  if (state === 'attached') return true;
  if (state === 'detached') return false;
  const visible = (await onElement(tab, element, STATES.visible)) === true;
  return state === 'visible' ? visible : !visible;
}

const FLAGS = {
  '--text': 'value',
  '--url': 'value',
  '--load': 'value',
  '--fn': 'value',
  '--state': 'value',
  '--timeout': 'value',
  '--download': 'switch',
} as const;

/** `wait`, with the elements found by `resolve` and time from `clock`. */
export function waitCommand(resolve: Resolve, clock: Clock = REAL_CLOCK): Command {
  return {
    flags: FLAGS,
    async run(call, session) {
      if (has(call, '--download')) throw new NotYet('wait --download', '0.26.0');
      const timeoutMs = timeoutOf(flagValue(call, '--timeout'), call.env);
      const waited = <T>(check: () => Promise<T | undefined>) => poll(() => soft(check), timeoutMs, clock);
      const [text, url, load, fn] = ['--text', '--url', '--load', '--fn'].map((flag) => flagValue(call, flag));
      const tab = await session.tabs.current();

      if (text !== undefined) {
        const shown = `document.body ? document.body.innerText.includes(${JSON.stringify(text)}) : false`;
        await waited(async () => ((await tab.evaluate(shown)) === true ? true : undefined));
        return printed(text);
      }
      if (url !== undefined) {
        const at = await waited(async () => {
          const href = String(await tab.evaluate('location.href'));
          return urlMatches(href, url) ? href : undefined;
        });
        return printed(at);
      }
      if (load !== undefined) {
        await waited(async () => ((await tab.evaluate(loadCheck(load))) === true ? true : undefined));
        return done();
      }
      if (fn !== undefined) {
        const { value } = await waited(async () => {
          const value = await tab.evaluate(fn);
          return value ? { value } : undefined;
        });
        return printed(valueText(value));
      }

      const [word] = call.words;
      if (word !== undefined && /^\d+$/.test(word)) {
        await clock.sleep(Number(word));
        return done();
      }
      // agent-browser takes a flag it does not know for the selector to wait for
      const target = word ?? strange(call, FLAGS);
      if (target === undefined) {
        return refused(
          'Missing arguments for: wait',
          'Usage: agent-browser wait <selector|ms|--url|--load|--fn|--text>',
        );
      }
      const state = flagValue(call, '--state') ?? 'visible';
      if (!(SELECTOR_STATES as readonly string[]).includes(state)) {
        return refused(
          `--state expects visible, hidden, attached, or detached, got '${state}'. To load a state file, put --state <path> before wait.`,
          `Usage: agent-browser wait <selector> --state <${SELECTOR_STATES.join('|')}>`,
        );
      }
      await waited(async () => ((await inState(tab, resolve, target, state as SelectorState)) ? true : undefined));
      return done();
    },
  };
}
