// What the home page (page/home.html, 0.19.0) says and draws, from the state the background gives it (home.ts): its
// words, its buttons and what became of each click. No browser call here, so the tests run it in Node, and the page
// loads the built file as it is (page/home-page.ts).
import type { AskStanding, HomeAction, HomeAgent, HomeAsk, HomeHub, HomeKnown, HomePlace, HomeState } from './home.ts';
import type { OsCheck, Site } from './protocol.ts';

// ---- names ---------------------------------------------------------------------------------------------------------

/** The longest name a person may give this browser. */
export const BROWSER_NAME_MAX = 40;

/** What no name shows: control characters, direction marks and other characters with no shape of their own. */
const UNSEEN = /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/gu;

/** Text an agent, a site or a person gave, as the page shows it: one line, with nothing unseen that would reorder or
 * hide the words around it, and at most `max` characters. */
export function plain(text: string, max: number): string {
  const kept = text.replace(/\s+/g, ' ').replace(UNSEEN, '').trim();
  const letters = [...kept];
  return letters.length <= max ? kept : `${letters.slice(0, max - 1).join('')}…`;
}

/** The browser's name as it is kept: trimmed, with no control character, at most 40 characters; empty for none. */
export const cleanName = (typed: string): string =>
  [...typed.replace(/\s+/g, ' ').replace(UNSEEN, '').trim()].slice(0, BROWSER_NAME_MAX).join('').trim();

/** The longest name of a hub the page shows, as the relay keeps it. */
const HUB_NAME_MAX = 40;

/** How the page names a saved hub: by its name, with its host beside it where another hub has the same name. */
export function hubLabel(hubs: readonly HomeHub[], id: string): string {
  const named = ({ name, host }: HomeHub): string => plain(name, HUB_NAME_MAX) || plain(host, HOST_MAX);
  const hub = hubs.find((each) => each.id === id);
  if (hub === undefined) return 'a hub';
  const twice = hubs.filter((each) => named(each) === named(hub)).length > 1;
  return twice && named(hub) !== hub.host ? `${named(hub)} (${plain(hub.host, HOST_MAX)})` : named(hub);
}

/** The longest name an agent may have (pairing.ts), the longest host there is, and the longest name of this browser the
 * page shows: the browser's, with the account it is signed in to. */
const AGENT_MAX = 64;
const HOST_MAX = 253;
const OWN_MAX = 120;

// ---- the page's tabs (0.20.0) --------------------------------------------------------------------------------------

/** The part of the page that shows: a hub's, this computer's own agents, the settings, or all in one with no hub. */
export type HomeTab = HomePlace | 'settings';

const HERE = '#here';
const SETTINGS = '#settings';
/** The address of a hub's tab, after the page's own. */
export const hubAddress = (id: string): string => `#hub=${encodeURIComponent(id)}`;

/** The tab an address names: the first hub's when it names none, or one that is not saved. */
export function tabAt({ hubs }: HomeState, address: string): HomeTab {
  const [first] = hubs;
  if (first === undefined) return 'all';
  if (address === HERE) return 'here';
  if (address === SETTINGS) return 'settings';
  return { hub: (hubs.find(({ id }) => hubAddress(id) === address) ?? first).id };
}

/** Whether something of a hub's (none: of this computer) is in a part of the page. */
const isIn = (hub: string | undefined, tab: HomeTab): boolean =>
  tab === 'all' || (tab === 'here' ? hub === undefined : tab !== 'settings' && tab.hub === hub);
const hubOf = (each: HomeAgent | HomeKnown): string | undefined => (each.kind === 'local' ? undefined : each.hub);

// ---- the page's state ----------------------------------------------------------------------------------------------

/** chrome.storage.session key the background sets when what the page shows changed: the page then asks again. */
export const HOME_AT = 'homeAt';

/** How long an ask shows before Allow changes answers, as on its card (pairing.ts, `ARM_MS`): it comes above what the
 * person was about to click, and that click must land on nothing. */
export const HOME_ARM_MS = 1500;
/** How long a used button waits for its change before it can be used again. */
export const HOME_BUSY_MS = 15_000;

/** The page's state: what the background last gave (`loading` before it did; `dropped`, this tab may not ask;
 * `silent`, nothing answered), the buttons used that wait for their change and when they were, when each ask first
 * showed, and what was last said. */
export interface HomeModel {
  state: HomeState | 'loading' | 'dropped' | 'silent';
  busy: Readonly<Record<string, number>>;
  since: Readonly<Record<string, number>>;
  said: string;
}

export const HOME_START: HomeModel = { state: 'loading', busy: {}, since: {}, said: '' };

/** The pairings at work, which Stop and Stop all end. */
const pairingsOf = (state: HomeState, of: HomePlace = 'all'): string[] =>
  state.working.flatMap((each) => (each.kind === 'paired' && isIn(each.hub, of) ? [each.pairing] : []));

/** An ask is one of its agent, site and end: a later ask of the same two is another, whose own pause starts over. */
const askKey = ({ pairing, site, until }: { pairing: string; site: string; until: string }): string =>
  `ask ${pairing} ${site} ${until}`;
const stopKey = (pairing: string): string => `stop ${pairing}`;
const forgetKeyOf = (each: HomeKnown): string =>
  `forget ${each.kind} ${each.kind === 'key' ? each.fingerprint : each.name}`;
export const hubKey = (id: string): string => `hub ${id}`;

/** The buttons an action uses. */
function keysOf(action: HomeAction, state: HomeState): string[] {
  switch (action.kind) {
    case 'homeAnswer':
      return [askKey(action)];
    case 'homeStop':
      return [stopKey(action.pairing)];
    case 'homeStopAll':
      return pairingsOf(state, action.of).map(stopKey);
    case 'homeHub':
      return [hubKey(action.hub)];
    case 'homeForget':
      return [`forget ${action.what} ${action.which}`];
    case 'homeCheck':
      return ['check'];
    default:
      return ['name'];
  }
}

/** The page once the background gave its state, `null` when it dropped the message, `undefined` when it did not answer:
 * the buttons whose change came are free again, and the change is said. */
export function homeRead(model: HomeModel, given: HomeState | null | undefined, now: number): HomeModel {
  if (given === null || given === undefined)
    return { ...model, state: given === null ? 'dropped' : 'silent', busy: {}, since: {} };
  const waits = new Set([
    ...given.asks.filter(({ standing }) => standing === 'open').map(askKey),
    ...pairingsOf(given).map(stopKey),
    ...given.known.map(forgetKeyOf),
    ...given.hubs.map(({ id }) => hubKey(id)),
    'check',
    'name',
  ]);
  const busy = Object.entries(model.busy).filter(([key, at]) => waits.has(key) && now < at + HOME_BUSY_MS);
  const since = given.asks.map((ask) => [askKey(ask), model.since[askKey(ask)] ?? now] as const);
  const said = typeof model.state === 'string' ? '' : changeText(model.state, given);
  return {
    state: given,
    busy: Object.fromEntries(busy),
    since: Object.fromEntries(since),
    said: said === '' ? model.said : said,
  };
}

/** A click: the page after it, and the message to send; none for a button that waits already, or for an Allow changes
 * that showed under `HOME_ARM_MS` ago. */
export function homePress(model: HomeModel, action: HomeAction, now: number): { model: HomeModel; send?: HomeAction } {
  const { state } = model;
  if (typeof state === 'string') return { model };
  // a name goes each time: the last one typed is the one kept
  const keys = keysOf(action, state).filter((key) => key === 'name' || !waiting(model, key, now));
  if (keys.length === 0 || (action.kind === 'homeCheck' && state.check?.asking === true)) return { model };
  if (action.kind === 'homeAnswer' && action.allow && !armed(model, askKey(action), now)) return { model };
  const busy = { ...model.busy, ...Object.fromEntries(keys.map((key) => [key, now])) };
  return { model: { ...model, busy, said: '' }, send: action };
}

/** The page once a click was answered (`HomeResult`, or anything else when nothing answered): what did not happen is
 * said, and its buttons are free; what did waits for its change to show. */
export function homePressed(model: HomeModel, action: HomeAction, result: unknown): HomeModel {
  const { state } = model;
  if (typeof state === 'string') return model;
  const atOnce: HomeAction['kind'][] = ['homeName', 'homeCheck', 'homeHub'];
  if (result === 'done' && !atOnce.includes(action.kind)) return model;
  const free = new Set(keysOf(action, state));
  const busy = Object.fromEntries(Object.entries(model.busy).filter(([key]) => !free.has(key)));
  if (result === 'done') {
    const said =
      action.kind !== 'homeName' ? model.said : cleanName(action.name) === '' ? 'Name removed.' : 'Name saved.';
    return { ...model, busy, said };
  }
  const said =
    result === 'gone'
      ? 'Nothing to do: that had ended or was answered already.'
      : result === 'down'
        ? 'Tabrika is not connected, so nothing changed.'
        : 'Tabrika did not answer. Look at how things stand, then try again.';
  return { ...model, busy, said };
}

/** Whether a button was used and waits for its change. */
export const waiting = (model: HomeModel, key: string, now: number): boolean => {
  const at = Object.hasOwn(model.busy, key) ? model.busy[key] : undefined;
  return at !== undefined && now < at + HOME_BUSY_MS;
};
const armed = (model: HomeModel, key: string, now: number): boolean => now >= (model.since[key] ?? now) + HOME_ARM_MS;

/** What changed between two states, in a line for the person: how an ask ended, an agent that stopped or started, one
 * forgotten, the check switched, a hub added, renamed, removed or switched. An ask that opened is said by its own words on the page. Empty when nothing did, or
 * when the relay came or went, which the page says itself. */
function changeText(before: HomeState, after: HomeState): string {
  const said: string[] = [];
  if (before.link === 'up' && after.link === 'up') {
    const now = new Map(
      after.working.flatMap((each) => (each.kind === 'paired' ? [[each.pairing, each] as const] : [])),
    );
    for (const ask of before.asks) {
      const agent = now.get(ask.pairing);
      if (agent === undefined || after.asks.some((each) => askKey(each) === askKey(ask))) continue;
      const allowed = agent.kind === 'paired' && agent.allowed.includes(ask.site);
      const site = plain(ask.site, HOST_MAX);
      const name = plain(ask.agent, AGENT_MAX);
      said.push(allowed ? `${name} can now change ${site}.` : `${name} stays at Read on ${site}.`);
    }
    const was = new Set(pairingsOf(before));
    for (const each of before.working)
      if (each.kind === 'paired' && !now.has(each.pairing)) said.push(`${plain(each.agent, AGENT_MAX)} has stopped.`);
    for (const each of now.values())
      if (each.kind === 'paired' && !was.has(each.pairing)) said.push(`${plain(each.agent, AGENT_MAX)} can work now.`);
    if (before.check !== undefined && after.check !== undefined) {
      const how = after.check.on ? 'on' : 'off';
      if (before.check.on !== after.check.on) said.push(`Your computer's check is ${how}.`);
      else if (before.check.asking && !after.check.asking) said.push(`Not confirmed: the check stays ${how}.`);
    }
  }
  said.push(...hubsChanged(before, after));
  const kept = new Set(after.known.map(forgetKeyOf));
  for (const each of before.known)
    if (!kept.has(forgetKeyOf(each))) said.push(`${plain(each.name, AGENT_MAX)} is forgotten.`);
  return said.join(' ');
}

/** What changed of the hubs, a sentence each. A list that came or went with the relay is no change. */
function hubsChanged(before: HomeState, after: HomeState): string[] {
  if (before.link !== 'up' || after.link !== 'up') return [];
  if (before.older !== after.older || before.unread !== after.unread) return [];
  const said: string[] = [];
  for (const hub of after.hubs) {
    const was = before.hubs.find(({ id }) => id === hub.id);
    const name = hubLabel(after.hubs, hub.id);
    const how = `${hub.on ? 'on' : 'off'} in this browser`;
    if (was === undefined) said.push(`${name} is added, and ${how}.`);
    else if (was.name !== hub.name) said.push(`${hubLabel(before.hubs, hub.id)} is now called ${name}.`);
    if (was !== undefined && was.on !== hub.on) said.push(`${name} is ${how}.`);
  }
  for (const { id } of before.hubs)
    if (!after.hubs.some((hub) => hub.id === id)) said.push(`${hubLabel(before.hubs, id)} is removed.`);
  return said;
}

/** A button of the page: `off` for an Allow that showed a moment ago, `busy` once it was used. */
export interface HomeButton {
  off: boolean;
  busy: boolean;
}

/** An ask as the page draws it: alone in an alert, or a row of a list. `answers`: its two buttons, while it is open. */
export interface AskView {
  key: string;
  pairing: string;
  site: string;
  /** The ask's end (ISO 8601), which its answer names. */
  until: string;
  /** Who and what, for the buttons' own names. */
  about: string;
  title: string;
  text: string;
  answers?: { allow: HomeButton; keep: HomeButton };
}

/** An agent at work: `stop` for a pairing, none for a local agent. */
export interface AgentView {
  key: string;
  name: string;
  until?: string;
  text: string;
  stop?: HomeButton & { pairing: string };
}

/** An agent the person allowed before, with what its Forget names. */
export interface KnownView {
  key: string;
  name: string;
  text: string;
  what: 'key' | 'local';
  which: string;
  forget: HomeButton;
}

/** A tab: where it leads, its name, how many agents work there or that its hub is off here (`note`, and `about` in whole
 * words), and whether it is the one shown. */
export interface TabView {
  key: string;
  href: string;
  name: string;
  note?: string;
  about?: string;
  current: boolean;
}

/** What the page draws. A part that is not there is not drawn; `wakeAt`: when a time it shows passes (ms since the
 * epoch), and it draws again. */
export interface HomeView {
  lead: string;
  said: string;
  notice?: { title: string; text: string };
  /** None while no hub is saved: the page is then one. */
  tabs: TabView[];
  asks?: { title?: string; rows: AskView[] };
  /** `stopAll`: its words, and whose agents it stops. */
  working?: {
    rows: AgentView[];
    none?: { title: string; text?: string };
    stopAll?: HomeButton & { text: string; of: HomePlace };
  };
  known: KnownView[];
  settings?: {
    title: string;
    typed: string;
    hint: string;
    check?: { on: boolean; busy: boolean; text: string };
    version: string;
  };
  wakeAt?: number;
}

const LEAD = 'Agents you let use your browser';
/** While the relay's first list is on its way. */
const LOOKING: NonNullable<HomeView['working']> = { rows: [], none: { title: 'Looking for agents at work…' } };
const CONFIRM = 'Confirm on your computer with Touch ID, your password or Windows Hello.';

/** What the page draws for its state at `now`; `when` says a time in the computer's own words (pairing.ts, `whenText`);
 * `address`, the page's own after its `#`, names the tab. What waits for the person shows on every tab. */
export function homeView(
  model: HomeModel,
  now: number,
  when: (iso: string, now: Date) => string,
  address = '',
): HomeView {
  const { state, said } = model;
  const page = { lead: `${LEAD}.`, said, tabs: [], known: [] };
  if (state === 'loading') return { ...page, working: LOOKING };
  if (state === 'dropped') {
    return {
      ...page,
      notice: {
        title: 'This tab cannot show your agents',
        text: 'An agent used this tab, or a developer tool is on it. Close it, then click the Tabrika icon.',
      },
    };
  }
  if (state === 'silent') return { ...page, notice: DOWN };
  const at = (iso: string): string => when(iso, new Date(now));
  const button = (key: string): HomeButton => ({ off: false, busy: waiting(model, key, now) });
  const asks = state.asks.filter(({ until }) => Date.parse(until) > now);
  const tab = tabAt(state, address);
  const live = state.working.filter((each) => each.kind === 'local' || !(Date.parse(each.until) <= now));
  const working = live.filter((each) => isIn(hubOf(each), tab));
  const stops = working.flatMap((each) => (each.kind === 'paired' ? [button(stopKey(each.pairing))] : []));
  const settled = tab === 'settings' || tab === 'all';
  const wakeAt = nextTime(model, state, now);
  return {
    lead: `${LEAD}, ${plain(state.browser.typed ?? state.browser.own, OWN_MAX)}.`,
    said,
    ...(state.link === 'down' ? { notice: DOWN } : {}),
    tabs: tabsView(state, live, tab),
    ...(asks.length === 0 ? {} : { asks: asksView(asks, state.hubs, model, now, at, button) }),
    ...(state.link === 'starting' && tab !== 'settings' ? { working: LOOKING } : {}),
    ...(state.link !== 'up' || tab === 'settings'
      ? {}
      : {
          working: {
            rows: working.map((each) => agentView(each, at, button)),
            ...(working.length > 0
              ? {}
              : {
                  none: noneText(state.hubs, tab),
                }),
            ...(stops.length < 2
              ? {}
              : {
                  stopAll: {
                    off: false,
                    busy: stops.every(({ busy }) => busy),
                    text: `Stop all ${stops.length}${ofText(state.hubs, tab)}`,
                    of: tab,
                  },
                }),
          },
        }),
    known: state.known
      .filter((each) => isIn(hubOf(each), tab))
      .map((each): KnownView => {
        const key = forgetKeyOf(each);
        const which = each.kind === 'key' ? each.fingerprint : each.name;
        const text = each.kind === 'key' ? firstText(each.since, state.hubs.length, now) : localText(each.all);
        return { key, name: plain(each.name, AGENT_MAX), text, what: each.kind, which, forget: button(key) };
      }),
    ...(settled ? { settings: settingsView(state, tab, waiting(model, 'check', now)) } : {}),
    ...(wakeAt === undefined ? {} : { wakeAt }),
  };
}

const DOWN = {
  title: 'Tabrika is not connected',
  text:
    'Its program on this computer does not answer, so no agent can work here now. Tabrika keeps trying. If this stays, ' +
    'run in a terminal: tabrika status',
};

/** A tab for each hub, in the order they were saved, then this computer's and the settings: none while no hub is saved.
 * Each says how many agents work there, so that a tab hides none of them. */
function tabsView(state: HomeState, live: readonly HomeAgent[], tab: HomeTab): TabView[] {
  if (state.hubs.length === 0) return [];
  const count = (there: HomePlace, off = false): Pick<TabView, 'note' | 'about'> => {
    const at = live.filter((each) => isIn(hubOf(each), there)).length;
    if (state.link !== 'up') return off ? { note: 'Off', about: 'off in this browser' } : {};
    const about = `${at === 0 ? 'no agent' : at === 1 ? '1 agent' : `${at} agents`} at work`;
    if (!off) return { note: String(at), about };
    return { note: at === 0 ? 'Off' : `${at}, off`, about: `off in this browser, ${about}` };
  };
  return [
    ...state.hubs.map(
      ({ id, on }): TabView => ({
        key: hubKey(id),
        href: hubAddress(id),
        name: hubLabel(state.hubs, id),
        ...count({ hub: id }, !on),
        current: typeof tab === 'object' && tab.hub === id,
      }),
    ),
    { key: 'here', href: HERE, name: 'This computer', ...count('here'), current: tab === 'here' },
    { key: 'settings', href: SETTINGS, name: 'Settings', current: tab === 'settings' },
  ];
}

/** Whose agents a Stop all stops, after its count: nothing more while the page shows them all. */
function ofText(hubs: readonly HomeHub[], place: HomePlace): string {
  if (place === 'all') return '';
  return place === 'here' ? ' on this computer' : ` of ${hubLabel(hubs, place.hub)}`;
}

/** What a part of the page says while no agent works there. */
function noneText(hubs: readonly HomeHub[], place: HomePlace): { title: string; text: string } {
  if (place === 'all')
    return {
      title: 'No agent is using your browser',
      text: 'When an agent sends you a link, open it here to choose what it may do.',
    };
  if (place === 'here')
    return {
      title: 'No agent on this computer is using your browser',
      text: 'One that asks to use it shows its question in a tab.',
    };
  const on = hubs.find(({ id }) => id === place.hub)?.on === true;
  return {
    title: `No agent of ${hubLabel(hubs, place.hub)} is using your browser`,
    text: on
      ? 'When one sends you a link, open it here to choose what it may do.'
      : 'This hub is off in this browser, so its links are refused here.',
  };
}

function settingsView(state: HomeState, tab: HomeTab, asking: boolean): NonNullable<HomeView['settings']> {
  return {
    title: tab === 'all' ? 'Settings' : 'This browser',
    typed: state.browser.typed ?? '',
    hint: `Only this page shows it, and it stays on this computer. With no name: ${plain(state.browser.own, OWN_MAX)}.`,
    ...(state.check === undefined ? {} : { check: checkView(state.check, asking || state.check.asking) }),
    version: `Tabrika ${state.version}. It updates by itself; to update now, run: tabrika update`,
  };
}

function asksView(
  asks: readonly HomeAsk[],
  hubs: readonly HomeHub[],
  model: HomeModel,
  now: number,
  at: (iso: string) => string,
  button: (key: string) => HomeButton,
): NonNullable<HomeView['asks']> {
  const alone = asks.length === 1;
  const agents = new Set(asks.map(({ pairing }) => pairing)).size;
  const rows = asks.map((ask): AskView => {
    const key = askKey(ask);
    const agent = plain(ask.agent, AGENT_MAX);
    const site = plain(ask.site, HOST_MAX);
    // where it comes from, while the page has tabs: an ask shows on every one of them
    const from =
      hubs.length === 0 ? '' : ask.hub === undefined ? 'on this computer' : `through ${hubLabel(hubs, ask.hub)}`;
    const [first, last] = from === '' ? ['', ''] : [`${from.charAt(0).toUpperCase()}${from.slice(1)}. `, `, ${from}`];
    const open = alone
      ? `${first}Until now it could only look. Without an answer by ${at(ask.until)}, it stays at Read.`
      : `Wants to change ${site}${last}, waits until ${at(ask.until)}`;
    const stands = ask.standing === 'open' ? '' : STANDS[ask.standing];
    const how = ask.standing === 'open' ? open : alone ? `${first}${stands}` : `${site}${last}: ${stands}`;
    return {
      key,
      pairing: ask.pairing,
      site: ask.site,
      until: ask.until,
      about: `${agent} on ${site}${last}`,
      title: alone ? `${agent} wants to change ${site}` : agent,
      text: how,
      ...(ask.standing === 'open'
        ? { answers: { allow: { ...button(key), off: !armed(model, key, now) }, keep: button(key) } }
        : {}),
    };
  });
  if (alone) return { rows };
  const title = agents === asks.length ? `${agents} agents are waiting for you` : `${asks.length} asks wait for you`;
  return { title, rows };
}

/** An ask the person answered already, or that was not confirmed. */
const STANDS: Record<Exclude<AskStanding, 'open'>, string> = {
  confirming: CONFIRM,
  holding: 'Waiting for Tabrika to answer. Nothing changes until it does.',
  unavailable: "Your computer can't confirm it now. To allow it without that, switch the check off in Settings.",
  failed: 'Not confirmed, so it stays at Read. It can ask again the next time it tries.',
};

function agentView(each: HomeAgent, at: (iso: string) => string, button: (key: string) => HomeButton): AgentView {
  const name = plain(each.agent, AGENT_MAX);
  if (each.kind === 'local') {
    const text = `${localText(each.all)}${each.kept ? '. To stop it, forget it below' : ''}`;
    return { key: `local ${each.agent}`, name, text };
  }
  const key = stopKey(each.pairing);
  const until = Number.isNaN(Date.parse(each.until)) ? {} : { until: `Until ${at(each.until)}` };
  return { key, name, ...until, text: sitesText(each.sites), stop: { ...button(key), pairing: each.pairing } };
}

/** The sites in words, every one named: "Changes crm.example.com, reads docs.example.com and mail.example.com". */
function sitesText(sites: readonly Site[]): string {
  const named = (write: boolean): string => {
    const hosts = sites.filter((site) => site.write === write).map(({ host }) => plain(host, HOST_MAX));
    return hosts.length < 2 ? (hosts[0] ?? '') : `${hosts.slice(0, -1).join(', ')} and ${hosts.at(-1)}`;
  };
  const [changes, reads] = [named(true), named(false)];
  if (changes === '') return reads === '' ? '' : `Reads ${reads}`;
  return reads === '' ? `Changes ${changes}` : `Changes ${changes}, reads ${reads}`;
}

const localText = (all: boolean): string => (all ? 'On this computer, with all your tabs' : 'On this computer');

function checkView(check: OsCheck, busy: boolean): NonNullable<NonNullable<HomeView['settings']>['check']> {
  const text = busy
    ? CONFIRM
    : check.on && !check.available
      ? 'Your computer cannot ask now, so nothing can be allowed. Switch it off to go on without it.'
      : 'Switching it on or off asks your computer once.';
  return { on: check.on, busy, text };
}

/** Since when an agent is known. With several hubs, that its Forget is not of the shown one alone: it is known by its key,
 * and works through any. */
const firstText = (since: string, hubs: number, now: number): string =>
  `First allowed ${dayText(since, now)}${hubs > 1 ? '. Forget stops it through every hub' : ''}`;

/** A day in the computer's own words: "12 Dec", with its year when it is another one. */
function dayText(iso: string, now: number): string {
  const day = new Date(iso);
  if (Number.isNaN(day.getTime())) return 'before';
  const year = day.getFullYear() === new Date(now).getFullYear() ? {} : { year: 'numeric' as const };
  return day.toLocaleDateString([], { day: 'numeric', month: 'short', ...year });
}

/** The next moment something the page shows changes by the clock alone: an end passes, a button turns on again, or the
 * day does while a time is shown. */
function nextTime(model: HomeModel, state: HomeState, now: number): number | undefined {
  const ends = [...state.asks, ...state.working.filter((each) => each.kind === 'paired')].map(({ until }) =>
    Date.parse(until),
  );
  const times = [
    ...ends,
    ...(ends.length === 0 ? [] : [new Date(now).setHours(24, 0, 0, 0)]),
    ...Object.values(model.since).map((at) => at + HOME_ARM_MS),
    ...Object.values(model.busy).map((at) => at + HOME_BUSY_MS),
  ].filter((time) => time > now);
  return times.length === 0 ? undefined : Math.min(...times);
}
