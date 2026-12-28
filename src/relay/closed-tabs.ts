// The agents' tabs that closed though neither their agent nor Tabrika closed them: the person did, or the page closed
// itself. An agent's next command hears of it before it runs (src/cli/closed-tab.ts), so that it never takes the empty
// tab it would get for the site's page. Kept for this relay's run alone: one that restarts knows of none.
import type { Target } from '../../extension/src/protocol.ts';
import type { Browser } from './browser.ts';

/** What `/status` tells an agent of its own tabs that closed so (0.28.2). */
export interface TabsClosed {
  /** The number of the last one among the agent's own, which only grows while the relay runs, through every session of
   * the agent: a command keeps the one it told of. */
  last: number;
  /** How many tabs the agent has left in its browser; absent when the browser does not say in time. */
  left?: number;
}

/** How long `/status` waits for the browser's list of tabs: less than a command waits for `/status`. */
const LIST_MS = 1_000;

/** An agent's tab in a browser that left, and the pairing the agent's name was in then. */
interface Before {
  tab: Target;
  agent: string;
  pairing: string | undefined;
}

export class ClosedTabs {
  /** Each agent's, by its name and its pairing: no other agent of that name hears of them, and its numbers say nothing
   * of any other's. `news`: it may still have to be told of the last one. */
  private readonly mine = new Map<string, { last: number; news: boolean }>();
  /** The browsers connected now, and the list each gives as it connects, until it could not. */
  private readonly here = new Map<string, Browser>();
  private readonly listed = new WeakMap<Browser, Promise<void>>();
  /** The agents' tabs in each browser as it left, until it is back and listed its tabs. */
  private readonly before = new Map<string, readonly Before[]>();

  /** A browser connected. Its tabs are listed at once: a tab that closes before any agent connects is known as its
   * agent's, and those of before it left (it restarted, say) that it no longer has closed meanwhile. */
  joined(browser: Browser): void {
    this.here.set(keyOf(browser), browser);
    browser.onGone = (tabId, tab, asked) => this.gone(browser, tabId, tab, asked);
    void this.list(browser);
  }

  /** A browser left: its agents' tabs are looked for when it is back, with those of before it came if it never listed
   * its tabs since. */
  left(browser: Browser): void {
    const key = keyOf(browser);
    if (this.here.get(key) !== browser) return; // it is back already, on a connection of its own
    this.here.delete(key);
    const tabs = browser.agentTabs().map(({ tab, agent }) => ({ tab, agent, pairing: browser.pairingOf(agent) }));
    const known = new Set(tabs.map(({ tab }) => tab.targetId));
    this.keep(key, [...tabs, ...(this.before.get(key) ?? []).filter(({ tab }) => !known.has(tab.targetId))]);
  }

  /** The agent, asking by `pairing` if by any, ended its session: there is nothing left to tell it, of a browser that is
   * away either. Its numbers go on, so that the next tab that closes is not taken for one it was told of. */
  forget(agent: string, pairing: string | undefined): void {
    const mine = this.mine.get(whose(agent, pairing));
    if (mine !== undefined) mine.news = false;
    for (const [key, tabs] of this.before)
      this.keep(
        key,
        tabs.filter((each) => each.agent !== agent || each.pairing !== pairing),
      );
  }

  /** What the agent that asks hears of its own tabs in its browser: `pairing`, the one it asks by, if any. */
  async told(browser: Browser, agent: string, pairing: string | undefined): Promise<TabsClosed | undefined> {
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<undefined>((resolve) => {
      timer = setTimeout(() => resolve(undefined), LIST_MS);
    });
    try {
      await Promise.race([this.listed.get(browser) ?? this.list(browser), late]);
      const mine = this.mine.get(whose(agent, pairing));
      if (mine === undefined || !mine.news) return undefined;
      const { last } = mine;
      const tabs = await Promise.race([browser.tabsOf(agent).catch(() => undefined), late]);
      return { last, ...(tabs === undefined ? {} : { left: tabs.length }) };
    } finally {
      clearTimeout(timer);
    }
  }

  /** Lists the browser's tabs, and counts those of before that it no longer has. A list that fails is asked for again
   * with the next command, and those of before wait for it. */
  private list(browser: Browser): Promise<void> {
    const listed = browser.look().then(
      (tabs) => this.settle(browser, tabs),
      () => void this.listed.delete(browser),
    );
    this.listed.set(browser, listed);
    return listed;
  }

  private settle(browser: Browser, tabs: readonly Target[]): void {
    const key = keyOf(browser);
    if (this.here.get(key) !== browser) return; // it left again: its next connection has them
    const before = this.before.get(key) ?? [];
    this.before.delete(key);
    for (const each of before) if (!tabs.some((tab) => isSame(each, tab))) this.missing(browser, each);
  }

  /** A tab closed: `tab`, as the browser last reported it, if it did; `asked`, for a reason of the relay's or of the
   * extension's own. One of before the browser left is known by that. */
  private gone(browser: Browser, tabId: number, tab: Target | undefined, asked: boolean): void {
    const key = keyOf(browser);
    const before = this.before.get(key) ?? [];
    const known = before.find((each) => (tab === undefined ? each.tab.tabId === tabId : isSame(each, tab)));
    if (known !== undefined)
      this.keep(
        key,
        before.filter((each) => each !== known),
      );
    const agent = tab === undefined ? known?.agent : tab.agent;
    if (agent === undefined || asked || browser.isEnding(agent)) return;
    if (tab === undefined && known !== undefined) this.missing(browser, known);
    else this.closed(agent, browser.pairingOf(agent));
  }

  /** A tab of before is no longer there. One of a pairing that ended meanwhile was closed for it. */
  private missing(browser: Browser, { agent, pairing }: Before): void {
    if (browser.pairingOf(agent) === pairing) this.closed(agent, pairing);
  }

  private closed(agent: string, pairing: string | undefined): void {
    const key = whose(agent, pairing);
    this.mine.set(key, { last: (this.mine.get(key)?.last ?? 0) + 1, news: true });
  }

  private keep(key: string, tabs: readonly Before[]): void {
    if (tabs.length > 0) this.before.set(key, tabs);
    else this.before.delete(key);
  }
}

/** An agent by its name and its pairing, neither of which holds a space. */
const whose = (agent: string, pairing: string | undefined): string => `${agent} ${pairing ?? ''}`;

/** Whether a tab of before is this one: a browser that restarted gives its tabs other numbers. */
const isSame = ({ tab, agent }: Before, now: Target): boolean =>
  now.targetId === tab.targetId || (now.tabId === tab.tabId && now.agent === agent);

/** The same browser profile on its next connection. */
const keyOf = ({ install, name }: Browser): string => (install === '' ? name : install);
