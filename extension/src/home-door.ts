// The home page's browser side (0.19.0): the icon's click, the side panel or a tab, the icon's badge, and the messages of
// the page. What the page is given and what each click does are home.ts's; the agents, their pairings and the relay are
// background.ts's, which runs each click through the functions of the icon's menu and of a first change's card.
import { ASK_MS } from './grant-rules.js';
import {
  atPage,
  badgeText,
  type DeviceAction,
  type DeviceResult,
  type HomeAction,
  type HomeMessage,
  type HomeParts,
  type HomeResult,
  type HomeState,
  type HomeStep,
  type HubAction,
  type HubResult,
  homeMessage,
  homePlan,
  homeSender,
  homeState,
  hubChangeOf,
} from './home.js';
import { cleanName, HOME_AT, hubAddress } from './home-view.js';
import type { HubChange } from './protocol.js';

/** The home page's address. */
export const HOME_PAGE = chrome.runtime.getURL('page/home.html');

/** chrome.storage.local key: the name the person typed for this browser. The home page shows it, and so do the person's
 * own devices (0.22.0); no agent hears it. */
const BROWSER_NAME_KEY = 'browserName';

/** The name the person typed for this browser, empty when they typed none or it cannot be read. */
export async function typedName(): Promise<string> {
  const stored = await chrome.storage.local.get(BROWSER_NAME_KEY).catch((): Record<string, unknown> => ({}));
  const typed: unknown = stored[BROWSER_NAME_KEY];
  return typeof typed === 'string' ? cleanName(typed) : '';
}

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
  /** Asks the relay for a change of the hubs, and gives its answer (hub-door.ts). */
  change(change: HubChange): Promise<HubResult>;
  /** Does a click about the phones and other browsers of a hub, and gives how it ended (device-door.ts). */
  device(action: DeviceAction): Promise<DeviceResult>;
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

  /** The home page in a tab: the one already open comes to the front, else a new one opens; on a hub's part of it, when
   * one is named by its id. */
  async openInTab(hub?: string): Promise<void> {
    const part = hub === undefined ? undefined : `${HOME_PAGE}${hubAddress(hub)}`;
    for (const { id, windowId, url, pendingUrl } of await chrome.tabs.query({})) {
      if (id === undefined || !atPage(pendingUrl || url, HOME_PAGE) || !(await this.host.mayAnswerIn(id))) continue;
      await chrome.tabs.update(id, { active: true, ...(part === undefined ? {} : { url: part }) });
      await chrome.windows.update(windowId, { focused: true });
      return;
    }
    await this.host.openTab(part ?? HOME_PAGE);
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
    const [parts, typed] = await Promise.all([this.host.parts(), typedName()]);
    return homeState(parts, {
      typed,
      version: chrome.runtime.getManifest().version,
      askMs: ASK_MS,
      now: Date.now(),
    });
  }

  /** Answers the page: its state, or how its click ended; `null` in a tab an agent has or had, or that is debugged. A
   * change of the hubs or of their devices waits outside the clicks' turn: the relay may take half a minute to check an
   * added hub, and a minute to ask the computer, and a Stop must not wait for it. */
  private async answer(from: number | 'panel', asked: HomeMessage): Promise<HomeState | DeviceResult | null> {
    if (from !== 'panel' && !(await this.host.mayAnswerIn(from))) return null;
    if (asked.kind === 'home') return this.state();
    if (isDeviceAction(asked)) return this.host.device(asked);
    if (isHubAction(asked)) {
      const change = hubChangeOf(asked, await this.state());
      return typeof change === 'string' ? change : this.host.change(change);
    }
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

const isDeviceAction = (asked: HomeAction | HubAction | DeviceAction): asked is DeviceAction =>
  asked.kind === 'deviceInvite' ||
  asked.kind === 'deviceAdd' ||
  asked.kind === 'deviceClose' ||
  asked.kind === 'deviceTrust' ||
  asked.kind === 'deviceNotHere' ||
  asked.kind === 'deviceRemove' ||
  asked.kind === 'deviceNewAgents';
const isHubAction = (asked: HomeAction | HubAction): asked is HubAction =>
  asked.kind === 'hubAdd' || asked.kind === 'hubRename' || asked.kind === 'hubRemove';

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
