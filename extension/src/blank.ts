// Blank pages in the tabs agents drive. Chrome gives a blank page the origin of whoever sent the tab there, and for a
// command of the extension's debugger that is the extension itself. No page an agent works in may have that origin, so:
// - the debugger never sends a tab to a blank page. It sends it to `about:srcdoc`, which Chrome opens in no tab: it
//   answers with its own error page, with an opaque origin and nothing asked of the network. That page then goes to the
//   blank one, which gets its opaque origin: the same as a new blank tab's.
// - a tab is moved off such a page as the debugger attaches to it, before any command runs: one an earlier version left.
//   A tab of the person's own is never moved: the debugger leaves it.
// - before every command, the browser says the page's real origin; at the extension's own, or unread, nothing runs.
// - a script set for every page to come ends at once in one at the extension's own origin: no command goes before it.
// Nothing here is remembered of a page: what counts is what the browser answers now.
import { isBlank } from './blank-address.js';
import { SCRIPT_LIMIT_MS, within } from './limit.js';

/** The address of the step on the way to a blank page, and what a tab shows there. */
export const STEP = 'about:srcdoc';
const STEP_PAGE = 'chrome-error://chromewebdata/';
/** What the browser says of a navigation to STEP; any other error is the navigation's own (a page that kept its tab). */
const STEP_ERROR = 'net::ERR_INVALID_URL';
const POLL_MS = 10;

type Params = Record<string, unknown>;
/** `chrome.debugger.sendCommand`. */
export type SendCommand = (
  session: { tabId: number; sessionId?: string },
  method: string,
  params?: Params,
) => Promise<unknown>;

interface Frame {
  id: string;
  loaderId: string;
  url: string;
  securityOrigin: string;
}

/** A tab the debugger is on, from one attach to the end of it. */
interface Debugged {
  /** The id of its main frame. */
  main: string | undefined;
  /** The frame each frame's or worker's session of the tab works in, by the session's id. */
  readonly frames: Map<string, string | undefined>;
  /** Its way to a blank page, while it is on it. */
  way?: Way;
}

interface Way {
  /** The load of the step's page and that page's own requests, as events name them. */
  readonly ids: Set<unknown>;
  /** The tab started for the page after the step: its events are the agent's again. */
  past: boolean;
}

/** What still runs in a tab whose page nothing else may run in: what leaves the page, and reads nothing of it. */
const LEAVES: ReadonlySet<string> = new Set(['Page.navigate', 'Page.handleJavaScriptDialog']);

/** The events of a page load, which agents wait for. */
const OF_A_LOAD =
  /^Page\.(frame(StartedNavigating|StartedLoading|StoppedLoading|Navigated|(Cleared)?ScheduledNavigation|RequestedNavigation)|lifecycleEvent|domContentEventFired|loadEventFired)$/;

/** The blank address a navigation names, as the browser reads it, or undefined when it names no `about:` page. Throws
 * for any other `about:` page: Chrome has none an extension may open, and some end the whole browser. */
export function blankAddress(url: unknown): string | undefined {
  if (typeof url !== 'string') return undefined;
  let address: URL;
  try {
    address = new URL(url);
  } catch {
    return undefined; // the browser says so itself
  }
  if (address.protocol !== 'about:') return undefined;
  if (!isBlank(url)) throw new Error('tabrika: of the about: pages, agents open about:blank only');
  return address.href;
}

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));
const sleep = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms));

export class BlankPages {
  readonly #send: SendCommand;
  /** The extension's own origin, with its last slash. */
  readonly #own: string;
  readonly #limitMs: number;
  readonly #tabs = new Map<number, Debugged>();

  constructor(send: SendCommand, own: string, limitMs = SCRIPT_LIMIT_MS) {
    this.#send = send;
    this.#own = own;
    this.#limitMs = limitMs;
  }

  /** The debugger is on the tab, whose main frame is `main` when known: a blank page at the extension's origin is left
   * for a powerless one in an agent's tab (`agents`), never in one of the person's. Throws when the page's origin cannot
   * be read, or the page stays one of the extension's own. Each step has its limit: the tab's attaches wait for it. */
  async attached(tabId: number, main: string | undefined, url: string | undefined, agents: boolean): Promise<void> {
    this.#tabs.set(tabId, { main, frames: new Map() });
    if (!(await this.#atOwnOrigin(tabId))) return;
    const ownPage = new Error("tabrika: agents never work in Tabrika's own pages; open a new tab instead");
    if (!agents || !isBlank(url)) throw ownPage;
    await within(this.#toBlank(tabId, 'about:blank'), this.#limitMs, 'leaving the page');
    if (await this.#atOwnOrigin(tabId)) throw ownPage;
  }

  detached(tabId: number): void {
    this.#tabs.delete(tabId);
  }

  /** Runs an agent's command: refused at the extension's own origin, whatever brought the page there, and when the
   * browser does not say the origin within the limit. Every command reads it, one that leaves the page too, so that they
   * all still run in the order they came. */
  async command(tabId: number, sessionId: string | undefined, method: string, params: Params = {}): Promise<unknown> {
    const tab = this.#tabs.get(tabId);
    let refused: string | undefined;
    try {
      if (await this.#atOwnOrigin(tabId, sessionId)) refused = "a page with Tabrika's own origin";
    } catch (error) {
      refused = `a page whose origin the browser did not say (${messageOf(error)})`;
    }
    this.#stillOn(tabId, tab);
    if (refused !== undefined && !LEAVES.has(method)) {
      throw new Error(`tabrika: ${method} did not run: the tab holds ${refused}; go to a site, or open a new tab`);
    }
    if (method === 'Page.navigate') {
      const blank = blankAddress(params.url);
      if (blank !== undefined) {
        const { frameId } = params;
        if (sessionId !== undefined || (frameId !== undefined && frameId !== tab?.main)) {
          throw new Error('tabrika: a frame goes to a blank page from its own page (its src), not by Page.navigate');
        }
        return this.#toBlank(tabId, blank);
      }
    } else if (method === 'Page.addScriptToEvaluateOnNewDocument' && typeof params.source === 'string') {
      params = { ...params, source: this.#notInOwnPages(params.source) };
    }
    return this.#send(sessionId === undefined ? { tabId } : { tabId, sessionId }, method, params);
  }

  /** An event of the debugger's in a tab, before the relay hears of it. False for one of the step on the way to a blank
   * page: to an agent, the tab goes there at once, as in Chrome. */
  heard(tabId: number, sessionId: string | undefined, method: string, params: Params = {}): boolean {
    const tab = this.#tabs.get(tabId);
    if (tab === undefined) return true;
    if (method === 'Target.attachedToTarget') {
      const { type, targetId } = (params.targetInfo ?? {}) as { type?: unknown; targetId?: unknown };
      const parent = sessionId === undefined ? tab.main : tab.frames.get(sessionId);
      // a frame's target has the frame's id; a worker works for the page it was attached through
      tab.frames.set(String(params.sessionId), type === 'iframe' ? String(targetId) : parent);
    } else if (method === 'Target.detachedFromTarget') tab.frames.delete(String(params.sessionId));
    const { way } = tab;
    return way === undefined || sessionId !== undefined || !ofTheStep(way, tab.main, method, params);
  }

  /** Throws once the debugger left the tab since `tab` was read, even if it is back: the page is another one, and what
   * was asked before it came back never runs ahead of its own check of the tab. */
  #stillOn(tabId: number, tab: Debugged | undefined): void {
    if (this.#tabs.get(tabId) !== tab) {
      throw new Error(`tabrika: the debugger left tab ${tabId} before the command was done; try again`);
    }
  }

  /** A script for every page to come, which first looks where it is. It runs as each page starts, before the page's own.
   * It asks `document`, which no script can declare again: `self` and `origin` a function of the source's could replace
   * before the look, as a script's functions are set up first. */
  #notInOwnPages(source: string): string {
    const strict = /^\s*(['"])use strict\1/.test(source) ? "'use strict'; " : '';
    const own = JSON.stringify(new URL(this.#own).hostname);
    return `${strict}if (document.domain === ${own}) throw new Error('tabrika: agents run nothing here'); ${source}`;
  }

  /** Whether the page a session works in has the extension's own origin; throws when that is not known in the limit. */
  #atOwnOrigin(tabId: number, sessionId?: string): Promise<boolean> {
    return within(this.#readsOwn(tabId, sessionId), this.#limitMs, 'reading the origin of the page');
  }

  /** The browser itself says the origin, never the page's own process, so a page that is busy or shows a dialog holds
   * nothing up; only for a frame it does not know by its id is the page asked. */
  async #readsOwn(tabId: number, sessionId?: string): Promise<boolean> {
    const tab = this.#tabs.get(tabId);
    const frameId = sessionId !== undefined && tab?.frames.has(sessionId) ? tab.frames.get(sessionId) : tab?.main;
    if (frameId !== undefined) {
      try {
        const read = await this.#send({ tabId }, 'Storage.getStorageKeyForFrame', { frameId });
        const { storageKey } = (read ?? {}) as { storageKey?: unknown };
        if (typeof storageKey === 'string') return storageKey.startsWith(this.#own);
      } catch (error) {
        if (/opaque origin/i.test(messageOf(error))) return false;
      }
    }
    const frame = await this.#frame(tabId, sessionId);
    if (tab !== undefined && sessionId === undefined) tab.main = frame.id;
    return `${frame.securityOrigin}/`.startsWith(this.#own);
  }

  /** The page's own account of the frame a session works in. */
  async #frame(tabId: number, sessionId?: string): Promise<Frame> {
    const session = sessionId === undefined ? { tabId } : { tabId, sessionId };
    const read = await this.#send(session, 'Page.getFrameTree');
    const frame = (read as { frameTree?: { frame?: Partial<Frame> } } | undefined)?.frameTree?.frame;
    if (typeof frame?.securityOrigin !== 'string') throw new Error('no frame was given');
    return frame as Frame;
  }

  /** Sends the tab to a blank page through the step, and answers as `Page.navigate` does, for the blank page's load. */
  async #toBlank(tabId: number, address: string): Promise<unknown> {
    const tab = this.#tabs.get(tabId);
    const way: Way = { ids: new Set(), past: false };
    if (tab !== undefined) tab.way = way;
    try {
      // with no limit, as any navigation: the page left may ask first (a dialog)
      const answer = ((await this.#send({ tabId }, 'Page.navigate', { url: STEP })) ?? {}) as Params;
      const { errorText, ...started } = answer;
      if (errorText !== STEP_ERROR) return answer; // the tab kept its page: the answer says why
      return { ...started, loaderId: await this.#fromStep(tabId, tab, started.loaderId, address) };
    } finally {
      if (tab?.way === way) delete tab.way;
    }
  }

  /** Has the step's page go to the blank one, and gives the id of that page's load once the tab holds it. */
  async #fromStep(tabId: number, tab: Debugged | undefined, step: unknown, address: string): Promise<string> {
    // `location` is no page's to change, so this moves the step's page alone, never the one the tab is still leaving
    const go = `location.href === '${STEP_PAGE}' && (location.replace(${JSON.stringify(address)}), true)`;
    const deadline = Date.now() + this.#limitMs;
    /** What the page answers, or nothing from one on its way out: it is asked again. */
    const ask = <T>(work: Promise<T>) => within(work, this.#limitMs, 'going to a blank page').catch(() => undefined);
    for (let asked = false, went = false; Date.now() < deadline; await sleep(POLL_MS)) {
      this.#stillOn(tabId, tab);
      const frame = await ask(this.#frame(tabId));
      this.#stillOn(tabId, tab);
      if (frame?.loaderId === step) {
        if (went) continue;
        asked = true;
        const said = await ask(this.#send({ tabId }, 'Runtime.evaluate', { expression: go, returnByValue: true }));
        went = (said as { result?: { value?: unknown } } | undefined)?.result?.value === true;
      } else if (frame !== undefined && asked) {
        if (frame.url === address.split('#')[0]) return frame.loaderId;
        throw new Error('tabrika: the tab went to another page before it reached the blank one');
      }
    }
    throw new Error(`tabrika: the tab did not reach a blank page in ${this.#limitMs / 1000} s; open a new tab instead`);
  }
}

/** Whether an event is of the step on the way to a blank page, or of the page the tab leaves for it; `way` learns from it
 * the step's load and requests, and when the tab starts for the page after. */
function ofTheStep(way: Way, main: string | undefined, method: string, params: Params): boolean {
  if (way.past) return false;
  if (method.startsWith('Network.')) {
    if (method === 'Network.loadingFailed' && params.errorText === STEP_ERROR) way.ids.add(params.requestId);
    if (way.ids.has(params.loaderId)) way.ids.add(params.requestId);
    return way.ids.has(params.requestId);
  }
  if (!OF_A_LOAD.test(method)) return false;
  const frame = params.frame as { id?: unknown; url?: unknown } | undefined;
  const started = method === 'Page.frameStartedNavigating' && params.url !== STEP;
  const arrived = method === 'Page.frameNavigated' && frame?.url !== STEP_PAGE;
  way.past = (started || arrived) && (frame?.id ?? params.frameId) === main;
  return !way.past;
}
