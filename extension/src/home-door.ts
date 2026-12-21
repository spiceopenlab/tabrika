// The home page's browser side (0.19.0): the icon's click, the side panel or a tab, the icon's badge, and the messages of
// the page. What the page is given and what each click does are home.ts's; the agents, their pairings and the relay are
// background.ts's, which runs each click through the functions of the icon's menu and of a first change's card.
import { ASK_MS } from './grant-rules.js';
import {
  atPage,
  badgeText,
  type HomeMessage,
  type HomeParts,
  type HomeResult,
  type HomeState,
  type HomeStep,
  homeMessage,
  homePlan,
  homeSender,
  homeState,
} from './home.js';
import { cleanName, HOME_AT } from './home-view.js';

/** The home page's address. */
export const HOME_PAGE = chrome.runtime.getURL('page/home.html');

/** chrome.storage.local key: the name the person typed for this browser. Only the home page shows it. */
const BROWSER_NAME_KEY = 'browserName';

/** The badge's colours: the action colour of the pages' theme and the text on it (extension/kit/theme.css, `--sp-action`
 * and `--sp-on-action` in light). A badge takes no style file, so they are named here, and nowhere else. */
const BADGE_COLOUR = '#4f3fd6';
const BADGE_TEXT_COLOUR = '#ffffff';

/** How long changes gather before the badge and the page follow them: one stop changes several things at once. */
const GATHER_MS = 50;

/** What the home page needs of the background (background.ts). */
export interface HomeHost {
  /** What the background holds now. */
  parts(): Promise<HomeParts>;
  /** The tabs an agent's debugger drives now. */
  driven: ReadonlySet<number>;
  /** Whether no agent owns, had or debugs the tab. */
  mayAnswerIn(tabId: number): Promise<boolean>;
  /** Opens a page of the extension's own in a new tab of the person's. */
  openTab(url: string): Promise<number>;
  /** Does one step of a click; whether it counted. The browser's name is kept here. */
  run(step: Exclude<HomeStep, { name: string }>): Promise<boolean>;
}

export class Home {
  private readonly host: HomeHost;
  /** The clicks, one at a time, in order. */
  private turn: Promise<unknown> = Promise.resolve();
  /** The badge's changes, one at a time, so that an older state never lands on a newer one. */
  private drawing: Promise<void> = Promise.resolve();
  private gathering = false;
  /** The state the badge and the page last followed. */
  private drawn = '';

  constructor(host: HomeHost) {
    this.host = host;
  }

  /** Hears the icon's click, the page's messages and a change of the browser's name, from the worker's first turn on. */
  listen(): void {
    chrome.action.onClicked.addListener(({ windowId }) => {
      openPanel(windowId)
        .catch((error: unknown) => {
          console.warn('tabrika: the side panel did not open, so the home page opens in a tab:', error);
          return this.openInTab();
        })
        .catch(notOpened);
    });
    chrome.runtime.onMessage.addListener((message: unknown, sender, reply) => {
      const from = homeSender(sender, { extension: chrome.runtime.id, page: HOME_PAGE, driven: this.host.driven });
      const asked = from === undefined ? undefined : homeMessage(message);
      if (from === undefined || asked === undefined) return false;
      this.answer(from, asked).then(reply, (error: unknown) => {
        console.warn('tabrika: the home page was not answered:', error);
        reply(undefined);
      });
      return true;
    });
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area === 'local' && BROWSER_NAME_KEY in changes) this.moved();
    });
  }

  /** The home page in a tab: the one already open comes to the front, else a new one opens. */
  async openInTab(): Promise<void> {
    for (const { id, windowId, url, pendingUrl } of await chrome.tabs.query({})) {
      if (id === undefined || !atPage(pendingUrl || url, HOME_PAGE) || !(await this.host.mayAnswerIn(id))) continue;
      await chrome.tabs.update(id, { active: true });
      await chrome.windows.update(windowId, { focused: true });
      return;
    }
    await this.host.openTab(HOME_PAGE);
  }

  /** Something the page or the badge shows may have changed: both follow in a moment, once for all that changed. */
  moved(): void {
    if (this.gathering) return;
    this.gathering = true;
    setTimeout(() => {
      this.gathering = false;
      this.drawing = this.drawing
        .then(() => this.draw())
        .catch((error: unknown) => console.warn('tabrika: the badge does not show how things stand:', error));
    }, GATHER_MS);
  }

  /** Sets the badge, and tells an open page to ask again: only when what they show changed. */
  private async draw(): Promise<void> {
    const state = await this.state();
    const now = JSON.stringify(state);
    if (now === this.drawn) return;
    const text = badgeText(state);
    if (text !== undefined) {
      await chrome.action.setBadgeBackgroundColor({ color: BADGE_COLOUR });
      await chrome.action.setBadgeTextColor({ color: BADGE_TEXT_COLOUR });
      await chrome.action.setBadgeText({ text });
    }
    await chrome.storage.session.set({ [HOME_AT]: Date.now() });
    this.drawn = now;
  }

  private async state(): Promise<HomeState> {
    const [parts, stored] = await Promise.all([
      this.host.parts(),
      chrome.storage.local.get(BROWSER_NAME_KEY).catch((): Record<string, unknown> => ({})),
    ]);
    const typed: unknown = stored[BROWSER_NAME_KEY];
    return homeState(parts, {
      typed: typeof typed === 'string' ? cleanName(typed) : '',
      version: chrome.runtime.getManifest().version,
      askMs: ASK_MS,
      now: Date.now(),
    });
  }

  /** Answers the page: its state, or how its click ended; `null` in a tab an agent has or had, or that is debugged. */
  private async answer(from: number | 'panel', asked: HomeMessage): Promise<HomeState | HomeResult | null> {
    if (from !== 'panel' && !(await this.host.mayAnswerIn(from))) return null;
    if (asked.kind === 'home') return this.state();
    const next = this.turn.then(async (): Promise<HomeResult> => {
      const plan = homePlan(asked, await this.state());
      if (typeof plan === 'string') return plan;
      let counted = false;
      for (const step of plan) {
        if ('name' in step) {
          await keepName(cleanName(step.name));
          counted = true;
        } else if (await this.host.run(step)) counted = true;
      }
      return counted ? 'done' : 'gone';
    });
    this.turn = next.catch(() => {});
    return next;
  }
}

/** Opens the side panel of the window whose icon was clicked. The browser opens it only in the click's own turn: nothing
 * waits before the call. Rejects in a browser with no side panel, or that refuses it. */
async function openPanel(windowId: number): Promise<void> {
  const panel = chrome.sidePanel as typeof chrome.sidePanel | undefined;
  if (panel === undefined) throw new Error('this browser has no side panel');
  await panel.open({ windowId });
}

export function notOpened(error: unknown): void {
  console.warn('tabrika: the home page did not open:', error);
}

/** Keeps the name the person typed for this browser, or drops it when it is empty. */
async function keepName(name: string): Promise<void> {
  if (name === '') await chrome.storage.local.remove(BROWSER_NAME_KEY);
  else await chrome.storage.local.set({ [BROWSER_NAME_KEY]: name });
}
