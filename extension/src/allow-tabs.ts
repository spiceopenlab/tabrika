// The tabs that show a card of the extension's own page, and what each shows: a pairing link's, a local agent's ask and
// a first change's (first-write.ts). A card ends with its tab, or once the tab goes elsewhere. A remote link's tab is
// sent here before its hub's page loads. What each card says and takes is background.ts's.
import { meetingPointSwap, type Navigation, type OpenedLink, type PagePrompt, swappedLink } from './pairing.js';
import type { PairPrompt } from './protocol.js';

/** The consent page's address. */
export const PAIR_PAGE = chrome.runtime.getURL('page/pair.html');

/** A tab showing a pairing link's consent page: the link's id and code, the agent and length a remote link names, and
 * what the page shows, from what the relay last said for it. */
export interface PairTab {
  id: string;
  code: string;
  remote?: OpenedLink['remote'];
  prompt?: PagePrompt;
  /** The id of the link's hub, on a page that says it is off here: the hub its button opens. */
  hub?: string;
}

/** The tabs showing a pairing link's consent page. */
export const pairTabs = new Map<number, PairTab>();

/** Gives the relay the answer once, and the page what it shows then. */
export type LocalAnswer = (allow: boolean, shown?: PairPrompt['state']) => void;

/** The tabs showing a local agent's ask: what the page shows, and the answer the relay waits for. */
export const localTabs = new Map<number, { agent: string; all: boolean; prompt: PairPrompt; answer: LocalAnswer }>();

/** The tabs showing a first-write card: its pairing, its site, and what the page shows. */
export const writeTabs = new Map<number, { id: string; site: string; prompt: PairPrompt }>();

/** The states of a link's page that the relay still moves on; past them the page says how it ended. */
const OPEN_STATES: readonly PairPrompt['state'][] = [
  'ask',
  'meeting-point-down',
  'waiting-agent',
  'known',
  'known-code',
  'new',
  'older',
  'name-clash',
  'code-wrong',
  'confirming',
  'unavailable',
];
/** The states after which the relay says nothing more of a link. */
export const ENDED_STATES: readonly PairPrompt['state'][] = [
  'allowed',
  'refused',
  'used',
  'expired',
  'unknown',
  'stopped',
  'restarted',
  'answer-refused',
  'no-sites',
  'code-locked',
  'signature-bad',
  'failed',
];

/** Passes a page what it shows. */
export async function tellPage(prompt: PairPrompt): Promise<void> {
  await chrome.tabs.sendMessage(prompt.tabId, { kind: 'pairPrompt', prompt }).catch(() => {
    // the page is still loading: it reads the prompt when it is ready
  });
}

/** The relay's link closed (it restarted, or Tabrika stopped): every page still waiting on it loses its link, and says
 * so (`restarted`) instead of waiting for good; a local ask the relay will not hear the answer of says so too. */
export function lostPairPages(): void {
  for (const [tabId, tab] of pairTabs) {
    if (tab.prompt !== undefined && !OPEN_STATES.includes(tab.prompt.state)) continue;
    pairTabs.delete(tabId);
    void chrome.tabs.sendMessage(tabId, { kind: 'pairPrompt', prompt: null }).catch(() => {});
  }
  for (const local of localTabs.values()) local.answer(false, 'restarted');
}

/** What the cards' tabs need of the background (background.ts). */
export interface CardTabsHost {
  /** The relay's port, and the hosts of the hubs the person saved, as the relay last said them. */
  relay(): { port: number | undefined; hubs: readonly string[] };
  /** Whether no agent owns, had or debugs the tab. */
  mayAnswerIn(tabId: number): Promise<boolean>;
  /** A tab went to an address, which may be a pairing link; `onConsentPage`: the swap sent it to the consent page. */
  linkOpened(tabId: number, url: string, onConsentPage?: boolean): Promise<void>;
}

/** Hears the browser's tabs, from the worker's first turn on. */
export function watchCardTabs(host: CardTabsHost): void {
  /** The tabs the swap sent to the consent page (0.13.0), each with the hub's address its link stood for,
   * until the consent page's address shows: the swap after the load skips that address, so a link opens once. */
  const swapped = new Map<number, string>();
  /** The address each tab showed last, without its part after the `#`, until the consent page shows there. */
  const shown = new Map<number, string>();

  /** Sends a tab about to load a remote link of a saved hub to the consent page, which carries the link; never a
   * tab an agent owns, had or debugs, where the link stays as it is and pairs nothing. When the update fails, the link
   * is read as the swap after the load reads it. */
  async function swapToConsent(details: Navigation): Promise<void> {
    const { port, hubs } = host.relay();
    if (port === undefined) return;
    const swap = meetingPointSwap(details, hubs, PAIR_PAGE);
    if (swap === undefined) return;
    swapped.set(swap.tabId, swap.address);
    if (!(await host.mayAnswerIn(swap.tabId))) {
      swapped.delete(swap.tabId);
      return;
    }
    try {
      await chrome.tabs.update(swap.tabId, { url: swap.url });
    } catch (error) {
      swapped.delete(swap.tabId);
      console.warn('tabrika: a link was not swapped before it loaded:', error);
      await host.linkOpened(swap.tabId, details.url);
    }
  }

  // A remote link of a hub the person saved about to load in a tab's own page goes to the consent page first, so the
  // hub's page never commits (pairing.ts, `meetingPointSwap`). The swap after the load (tabs.onUpdated)
  // stays for what this misses: should the update land after the page committed, or the event bring no fragment.
  chrome.webNavigation.onBeforeNavigate.addListener(
    (details) =>
      void swapToConsent(details).catch((error: unknown) => console.warn('tabrika: a link was not swapped:', error)),
    { url: [{ schemes: ['https'], pathPrefix: '/pair/' }] },
  );

  chrome.tabs.onUpdated.addListener((tabId, change) => {
    if (change.url === undefined) return;
    const address = change.url.split('#')[0] ?? '';
    if (address === PAIR_PAGE) {
      shown.delete(tabId);
      return;
    }
    // The hub's second page (`?here=1`, 0.22.0) takes the link's part out of its own address: the tab went nowhere, and
    // may be on its way to the consent page.
    if (change.url === shown.get(tabId)) return;
    shown.set(tabId, address);
    writeTabs.delete(tabId);
    // the hub's page of a link the swap is sending to the consent page: it opens from there, once
    if (swapped.get(tabId) === address) return;
    const carried = swappedLink(change.url, PAIR_PAGE);
    if (carried === undefined) pairTabs.delete(tabId);
    else swapped.delete(tabId);
    localTabs.get(tabId)?.answer(false); // the person went elsewhere: no answer is an Allow
    void host
      .linkOpened(tabId, carried ?? change.url, carried !== undefined)
      .catch((error: unknown) => console.warn('tabrika: pairing link not read:', error));
  });

  chrome.tabs.onRemoved.addListener((tabId) => {
    pairTabs.delete(tabId);
    swapped.delete(tabId);
    shown.delete(tabId);
    writeTabs.delete(tabId);
    localTabs.get(tabId)?.answer(false); // closing the tab gives nothing
    localTabs.delete(tabId);
  });
}
