// Who makes each request the browser holds, for the sign-in that goes with some (sign-in.ts). An address alone does not
// say it: any page may ask any site for anything, and a sign-in sent with what a stranger's page asks is the stranger's
// to use. So a request is signed when
//   - a document of a signed-in site makes it: the browser names the document of each request, and that document's site
//     as the browser itself has it, which no script of a page can change;
//   - such a document takes the page or a frame somewhere: the browser says from where in the request (`Referer`,
//     `Origin`), which a page may leave out and cannot forge;
//   - the agent itself takes the tab there: `open`, `reload`, and `back` or `forward` to a page that was signed before.
// Anything else, or what cannot be told, goes without: `reload` then signs the page. A request sent on to another site
// goes on without too, wherever it ends.
import { originOf, sameSite } from './sign-in.ts';
import type { Tab } from './types.ts';

/** A request the browser holds until it is told what becomes of it (`Fetch.requestPaused`). */
export interface Held {
  requestId?: string;
  /** The request's id in the page's network, the same after each redirect. */
  networkId?: string;
  /** The request that was sent on here by its answer. */
  redirectedRequestId?: string;
  frameId?: string;
  resourceType?: string;
  request?: { url?: string; method?: string; headers?: Record<string, string> };
}

/** Where the agent takes a tab: to an address, to the page it shows again, or a step in its history. */
export type Going = { to: string } | 'again' | 'step';

/** What a frame shows: its address, and its document's site as the browser has it (no site for one in a sandbox). */
interface Shown {
  url: string;
  origin: string;
}

interface Doc {
  id?: string;
  parentId?: string;
  loaderId?: string;
  url?: string;
  securityOrigin?: string;
}
interface Tree {
  frame?: Doc;
  childFrames?: Tree[];
}

/** How many requests, documents and pages it remembers: the oldest go first. */
const MOST = 1000;
/** How long the browser may take to say which document asked, and which ones the page has: past it, no one asked. */
const SAY_MS = 2000;

function keep<K, V>(map: Map<K, V>, key: K, value: V): void {
  map.delete(key);
  map.set(key, value);
  if (map.size <= MOST) return;
  for (const oldest of map.keys()) {
    map.delete(oldest);
    return;
  }
}

/** A header's value, whatever the case of its name. */
export const headerOf = (headers: Readonly<Record<string, string>> | undefined, name: string): string | undefined =>
  Object.entries(headers ?? {}).find(([key]) => key.toLowerCase() === name)?.[1];

/** An address as it is asked for: whole, without what stays in the page (`#…`). */
function asked(url: string): string {
  if (!URL.canParse(url)) return url;
  const parsed = new URL(url);
  parsed.hash = '';
  return parsed.href;
}

/** Whether a frame is still empty: whoever made it is then the only one who can take it somewhere. */
const isBlank = (url: string): boolean => url === '' || url === ':' || url === 'about:blank';

/** Who asks in one tab: it hears the tab's page from its first use on. */
export class Askers {
  private readonly tab: Tab;
  private main: string | undefined;
  /** Each request's document, by the request's id in the network. */
  private readonly documents = new Map<string, string>();
  /** Each document's site, by the document's loader. */
  private readonly sites = new Map<string, string>();
  /** What each frame shows now. */
  private readonly shown = new Map<string, Shown>();
  /** The site each request was last signed for; undefined once it went without, which it then does to its end. */
  private readonly signed = new Map<string, string | undefined>();
  /** The addresses the tab's page was signed at. */
  private readonly pages = new Map<string, true>();
  private readonly told = new Map<string, () => void>();
  private going: ((url: string) => boolean) | undefined;
  private first: Promise<void> | undefined;

  constructor(tab: Tab) {
    this.tab = tab;
    tab.on((method, params, from) => {
      // a frame of another site, and a worker, have a session of their own, where nothing is signed
      if (from === tab.sessionId) this.heard(method, params);
    });
  }

  /** Whether a request goes with the sign-in for the sites `isFor` names; what it says of one holds after a redirect. */
  async signs(held: Held, isFor: (url: string) => boolean): Promise<boolean> {
    const { networkId, redirectedRequestId, request } = held;
    // what a page sends as it goes has no id: the browser no longer says whose it was
    if (networkId === undefined) return false;
    const url = String(request?.url ?? '');
    const site = originOf(url);
    const sentOn = redirectedRequestId !== undefined || this.signed.has(networkId);
    const before = this.signed.get(networkId);
    const may =
      site !== undefined &&
      isFor(url) &&
      (sentOn ? before !== undefined && sameSite(before, site) : await this.mayAsk(held, networkId, isFor));
    keep(this.signed, networkId, may ? site : undefined);
    if (may && held.resourceType === 'Document' && held.frameId === this.main) this.page(url);
    return may;
  }

  /** The page the tab shows is one the agent signs in to: a step back to it signs it. */
  page(url: string): void {
    keep(this.pages, asked(url), true);
  }

  /** The agent takes the tab somewhere: what the tab's page is asked for there is the agent's own, until `end`. */
  async goes(where: Going): Promise<() => void> {
    if (where === 'again') await this.known();
    const again = this.main === undefined ? undefined : this.shown.get(this.main)?.url;
    const to = where === 'again' ? again : where === 'step' ? undefined : where.to;
    // the browser may go straight to https where http was asked for
    const address = to === undefined ? undefined : asked(to);
    const going = (url: string): boolean =>
      where === 'step'
        ? this.pages.has(asked(url))
        : address !== undefined && (asked(url) === address || asked(url) === address.replace(/^http:/, 'https:'));
    this.going = going;
    return () => {
      if (this.going === going) this.going = undefined;
    };
  }

  private async mayAsk(held: Held, networkId: string, isFor: (url: string) => boolean): Promise<boolean> {
    const { request, resourceType } = held;
    const from = headerOf(request?.headers, 'origin');
    if (resourceType === 'Document') return this.mayGo(held, from, isFor);
    // the browser's own question before a page's request to another site: it never carries a sign-in
    if (request?.method === 'OPTIONS' && headerOf(request.headers, 'access-control-request-method') !== undefined) {
      return false;
    }
    if (from !== undefined && !isFor(from)) return false;
    const loader = await this.documentOf(networkId);
    if (loader === undefined) return false;
    if (!this.sites.has(loader)) await this.known(true);
    return isFor(this.sites.get(loader) ?? '');
  }

  /** Whether a page that goes somewhere, or a frame of it, goes signed. */
  private async mayGo(held: Held, from: string | undefined, isFor: (url: string) => boolean): Promise<boolean> {
    const { frameId = '', request } = held;
    await this.known();
    const ofPage = frameId === (this.main ?? this.tab.targetId);
    if (ofPage && request?.method === 'GET' && this.going?.(String(request.url ?? '')) === true) return true;
    const before = headerOf(request?.headers, 'referer');
    if (before === undefined || !isFor(before) || (from !== undefined && !isFor(from))) return false;
    // a page may send its own frame back in its history, to an address that a signed-in site's page went to: what the
    // request says it comes from is then of that time
    const now = this.shown.get(frameId);
    return now === undefined || isBlank(now.url) || isFor(now.origin);
  }

  /** The document that made a request: the browser may tell of it a moment after it held the request. */
  private async documentOf(networkId: string): Promise<string | undefined> {
    if (!this.documents.has(networkId)) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, SAY_MS);
        this.told.set(networkId, () => {
          clearTimeout(timer);
          resolve();
        });
      });
      this.told.delete(networkId);
    }
    return this.documents.get(networkId);
  }

  /** The documents the page had before the driver heard of any; `anew`: and those the browser tells of to no one, as
   * the empty one a frame starts with. */
  private known(anew = false): Promise<void> {
    if (this.first === undefined || anew) this.first = this.read();
    return this.first;
  }

  private async read(): Promise<void> {
    const asking = this.tab.send('Page.getFrameTree', {}, SAY_MS).catch(() => undefined);
    const { frameTree } = ((await asking) ?? {}) as { frameTree?: Tree };
    const walk = (tree: Tree | undefined): void => {
      const { id, loaderId } = tree?.frame ?? {};
      // what an event said meanwhile is newer
      if (tree?.frame !== undefined && id !== undefined && !this.shown.has(id)) this.shows(tree.frame);
      else if (loaderId !== undefined) this.sites.set(loaderId, String(tree?.frame?.securityOrigin ?? ''));
      for (const child of tree?.childFrames ?? []) walk(child);
    };
    walk(frameTree);
  }

  private shows({ id = '', parentId, loaderId, url = '', securityOrigin = '' }: Doc): void {
    if (parentId === undefined) this.main = id;
    keep(this.shown, id, { url, origin: securityOrigin });
    if (loaderId !== undefined) keep(this.sites, loaderId, securityOrigin);
  }

  private heard(method: string, params: Record<string, unknown>): void {
    switch (method) {
      case 'Network.requestWillBeSent': {
        const { requestId, loaderId } = params;
        keep(this.documents, String(requestId), String(loaderId));
        this.told.get(String(requestId))?.();
        return;
      }
      case 'Page.frameNavigated':
        this.shows((params.frame ?? {}) as Doc);
        return;
      case 'Page.navigatedWithinDocument': {
        const now = this.shown.get(String(params.frameId));
        if (now !== undefined) now.url = String(params.url ?? now.url);
        return;
      }
      case 'Page.frameDetached':
        // one that goes to a process of its own is shown there: nothing it asks is signed
        this.shown.delete(String(params.frameId));
        return;
      default:
    }
  }
}
