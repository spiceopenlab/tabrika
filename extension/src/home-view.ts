// What the home page (page/home.html, 0.19.0) says and draws, from the state the background gives it (home.ts): its
// words, its buttons and what became of each click. No browser call here, so the tests run it in Node, and the page
// loads the built file as it is (page/home-page.ts).
import {
  type AskStanding,
  type HomeAction,
  type HomeAgent,
  type HomeAsk,
  type HomeHub,
  type HomeKnown,
  type HomeState,
  whichOf,
} from './home.ts';
import { LOCAL_HUB } from './hubs.ts';
import { askerName, shortPath, shownPath, THIS_COMPUTER } from './pairing.ts';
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

/** How the page names a saved hub: by its name, with its host beside it where another hub has the same name, This
 * computer among them. */
export function hubLabel(hubs: readonly HomeHub[], id: string): string {
  const named = ({ name, host }: HomeHub): string => plain(name, HUB_NAME_MAX) || plain(host, HOST_MAX);
  const hub = hubs.find((each) => each.id === id);
  if (hub === undefined) return 'a hub';
  const twice = named(hub) === THIS_COMPUTER || hubs.filter((each) => named(each) === named(hub)).length > 1;
  return twice && named(hub) !== hub.host ? `${named(hub)} (${plain(hub.host, HOST_MAX)})` : named(hub);
}

/** The longest name an agent may have (pairing.ts), the longest host there is, and the longest name of this browser the
 * page shows: the browser's, with the account it is signed in to. */
const AGENT_MAX = 64;
const DEVICE_NAME_MAX = 40;
const HOST_MAX = 253;
const OWN_MAX = 120;
/** The room a folder's path takes in the list: a longer one loses its middle (pairing.ts, `shortPath`). */
const PATH_MAX = 80;
const MINUTE = 60_000;

// ---- the page's two views ------------------------------------------------------------------------------------------

/** The page's address after its `#` for the settings; any other shows the agents. */
export const SETTINGS = '#settings';
/** The address that brings a hub's row into view (0.20.0). */
export const hubAddress = (id: string): string => `#hub=${encodeURIComponent(id)}`;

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
 * showed, the last change in words (`said`, for a screen reader: the page itself shows the change), and why the last
 * click did nothing (`trouble`, shown until the next one). */
export interface HomeModel {
  state: HomeState | 'loading' | 'dropped' | 'silent';
  busy: Readonly<Record<string, number>>;
  since: Readonly<Record<string, number>>;
  said: string;
  trouble?: string;
}

export const HOME_START: HomeModel = { state: 'loading', busy: {}, since: {}, said: '' };

/** The pairings at work, which Stop and Stop all end. */
const pairingsOf = ({ working }: HomeState): string[] =>
  working.flatMap((each) => (each.kind === 'paired' ? [each.pairing] : []));

/** An ask is one of its agent, site and end: a later ask of the same two is another, whose own pause starts over. */
const askKey = ({ pairing, site, until }: { pairing: string; site: string; until: string }): string =>
  `ask ${pairing} ${site} ${until}`;
const stopKey = (pairing: string): string => `stop ${pairing}`;
const stopLocalKey = (agent: string): string => `stop-local ${agent}`;
const forgetKeyOf = (each: HomeKnown): string => `forget ${each.kind} ${whichOf(each)}`;
export const hubKey = (id: string): string => `hub ${id}`;
/** The switch of the person's own tabs, on This computer's card. */
export const OWN_TABS_KEY = 'own-tabs';

/** What Stop on an agent uses: its pairing, or for one of this computer its name. None for one the person allowed
 * nothing, which has nothing to stop. */
const stopKeyOf = (each: HomeAgent): string | undefined =>
  each.kind === 'paired' ? stopKey(each.pairing) : each.kept ? stopLocalKey(each.agent) : undefined;
const stopsOf = (working: readonly HomeAgent[]): string[] =>
  working.flatMap((each) => {
    const key = stopKeyOf(each);
    return key === undefined ? [] : [key];
  });

/** The buttons an action uses. */
function keysOf(action: HomeAction, state: HomeState): string[] {
  switch (action.kind) {
    case 'homeAnswer':
      return [askKey(action)];
    case 'homeStop':
      return [stopKey(action.pairing)];
    case 'homeStopLocal':
      return [stopLocalKey(action.agent)];
    case 'homeStopAll':
      return stopsOf(state.working);
    case 'homeHub':
      return [hubKey(action.hub)];
    case 'homeOwnTabs':
      return [OWN_TABS_KEY];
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
    ...stopsOf(given.working),
    ...given.known.map(forgetKeyOf),
    ...[LOCAL_HUB, ...given.hubs.map(({ id }) => id)].map(hubKey),
    OWN_TABS_KEY,
    'check',
    'name',
  ]);
  const busy = Object.entries(model.busy).filter(([key, at]) => waits.has(key) && now < at + HOME_BUSY_MS);
  const since = given.asks.map((ask) => [askKey(ask), model.since[askKey(ask)] ?? now] as const);
  const said = typeof model.state === 'string' ? '' : changeText(model.state, given, model.busy);
  return {
    state: given,
    busy: Object.fromEntries(busy),
    since: Object.fromEntries(since),
    said: said === '' ? model.said : said,
    // why the last click did nothing stays until something changed, which then says it
    ...(said === '' && model.trouble !== undefined ? { trouble: model.trouble } : {}),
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
  return { model: { state, busy, since: model.since, said: '' }, send: action };
}

/** The page once a click was answered (`HomeResult`, or anything else when nothing answered): why nothing happened is
 * shown, and its buttons are free; what did happen waits for its change to show. */
export function homePressed(model: HomeModel, action: HomeAction, result: unknown): HomeModel {
  const { state } = model;
  if (typeof state === 'string') return model;
  const atOnce: HomeAction['kind'][] = ['homeName', 'homeCheck', 'homeHub', 'homeOwnTabs'];
  if (result === 'done' && !atOnce.includes(action.kind)) return model;
  const free = new Set(keysOf(action, state));
  const busy = Object.fromEntries(Object.entries(model.busy).filter(([key]) => !free.has(key)));
  if (result === 'done') {
    const said =
      action.kind !== 'homeName' ? model.said : cleanName(action.name) === '' ? 'Name removed.' : 'Name saved.';
    return { ...model, busy, said };
  }
  const trouble =
    result === 'gone'
      ? 'That had ended or was answered already, so nothing changed.'
      : result === 'down'
        ? 'Tabrika is not connected, so nothing changed.'
        : 'Tabrika did not answer. Look at how things stand, then try again.';
  return { ...model, busy, trouble };
}

/** Whether a button was used and waits for its change. */
export const waiting = (model: HomeModel, key: string, now: number): boolean => {
  const at = Object.hasOwn(model.busy, key) ? model.busy[key] : undefined;
  return at !== undefined && now < at + HOME_BUSY_MS;
};
const armed = (model: HomeModel, key: string, now: number): boolean => now >= (model.since[key] ?? now) + HOME_ARM_MS;

/** What changed between two states, in a line for the person: how an ask ended, an agent that stopped or started, one
 * forgotten, the check switched, a hub added, renamed, removed or switched, This computer among them. An ask that opened
 * is said by its own words on the page. Empty when nothing did, or when the relay came or went, which the page says
 * itself. `used`: the buttons that waited for it, as an agent of this computer that leaves by itself is no news, and one
 * that was stopped is. */
function changeText(before: HomeState, after: HomeState, used: HomeModel['busy']): string {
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
      said.push(allowed ? `${name} can now change ${site}.` : `${name} stays read-only on ${site}.`);
    }
    const was = new Set(pairingsOf(before));
    for (const each of before.working)
      if (each.kind === 'paired' && !now.has(each.pairing)) said.push(`${plain(each.agent, AGENT_MAX)} has stopped.`);
    for (const each of now.values())
      if (each.kind === 'paired' && !was.has(each.pairing)) said.push(`${plain(each.agent, AGENT_MAX)} can work now.`);
    const working = new Set(stopsOf(after.working));
    for (const each of before.working) {
      const key = stopKeyOf(each);
      if (each.kind === 'local' && key !== undefined && Object.hasOwn(used, key) && !working.has(key))
        said.push(`${plain(each.agent, AGENT_MAX)} has stopped, and must ask again.`);
    }
    if (before.check !== undefined && after.check !== undefined) {
      const how = after.check.on ? 'on' : 'off';
      if (before.check.on !== after.check.on) said.push(`Your computer's check is ${how}.`);
      else if (before.check.asking && !after.check.asking) said.push(`Not confirmed: the check stays ${how}.`);
    }
  }
  if (before.every !== after.every)
    said.push(
      after.every === true
        ? `${THIS_COMPUTER} is on in this browser: its agents no longer ask first${after.ownTabs === true ? ', nor for your own tabs' : ''}.`
        : `${THIS_COMPUTER} is off in this browser: its agents ask first, but for those you allowed by a folder or a name.`,
    );
  else if (before.ownTabs !== after.ownTabs)
    said.push(
      `Agents on this computer ${after.ownTabs === true ? 'may use your own tabs too' : 'ask before they use your own tabs'}.`,
    );
  said.push(...hubsChanged(before, after), ...devicesChanged(before, after));
  const kept = new Set(after.known.map(forgetKeyOf));
  for (const each of before.known) if (!kept.has(forgetKeyOf(each))) said.push(`${nameOf(each)} is forgotten.`);
  return said.join(' ');
}

/** How an agent allowed before is named: a tool and folder's name is safe to show whole (pairing.ts, `shownPath`). */
const nameOf = (each: HomeKnown): string => (each.kind === 'asker' ? each.name : plain(each.name, AGENT_MAX));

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

/** What changed of the phones and other browsers added to the hubs that are on, a sentence each. */
function devicesChanged(before: HomeState, after: HomeState): string[] {
  const listed = ({ link, devices }: HomeState) =>
    link === 'up' && devices !== undefined && devices.how === undefined ? devices.list : undefined;
  const [was, now] = [listed(before), listed(after)];
  if (was === undefined || now === undefined) return [];
  const onIn = ({ hubs }: HomeState, id: string): boolean => hubs.some((hub) => hub.id === id && hub.on);
  const said: string[] = [];
  for (const { hub, credential, name, here } of now) {
    const old = was.find((each) => each.hub === hub && each.credential === credential);
    if (!onIn(before, hub) || (old !== undefined && (old.here === here || here !== 'yes'))) continue;
    said.push(
      `${plain(name, AGENT_MAX)} is added ${old === undefined ? `to ${hubLabel(after.hubs, hub)}` : 'in this browser too'}.`,
    );
  }
  for (const { hub, credential, name } of was)
    if (onIn(after, hub) && !now.some((each) => each.hub === hub && each.credential === credential))
      said.push(`${plain(name, AGENT_MAX)} is removed from ${hubLabel(after.hubs, hub)}.`);
  // the check that switches it on may be answered long after the click
  for (const { hub, on } of after.devices?.newAgents ?? []) {
    const old = before.devices?.newAgents?.find((each) => each.hub === hub);
    if (old === undefined || old.on === on) continue;
    said.push(`A device of ${hubLabel(after.hubs, hub)} may ${on ? 'now' : 'no longer'} allow new agents.`);
  }
  return said;
}

/** A button of the page: `off` for an Allow that showed a moment ago, `busy` once it was used. */
export interface HomeButton {
  off: boolean;
  busy: boolean;
}

/** An ask as the page draws it. `left`: how long it still waits, while it is open, as are its two buttons (`answers`). */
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
  left?: string;
  answers?: { allow: HomeButton; keep: HomeButton };
}

/** An agent at work: what it may do, a line each; `stop`: its button, and what the click asks. */
export interface AgentView {
  key: string;
  name: string;
  until?: string;
  lines: string[];
  stop?: HomeButton & { action: Extract<HomeAction, { kind: 'homeStop' | 'homeStopLocal' }> };
}

/** An agent the person allowed before, with what its Forget names. `path` (0.28.0): of a tool in a folder, that folder's
 * whole path, for when the person asks for it; `text` is the same path, without its middle when it is long. Both read
 * from left to right. */
export interface KnownView {
  key: string;
  name: string;
  text: string;
  path?: string;
  what: HomeKnown['kind'];
  which: string;
  forget: HomeButton;
}

/** What the page draws. A part that is not there is not drawn; `wakeAt`: when a time it shows passes (ms since the
 * epoch), and it draws again. */
export interface HomeView {
  said: string;
  notice?: { title?: string; text: string };
  /** The link at the page's top: to the settings, or back from them. None while the page has neither. */
  turn?: { text: string; href: string; waits?: string };
  asks: AskView[];
  working?: { rows: AgentView[]; none?: string; stopAll?: HomeButton };
  known: KnownView[];
  settings?: {
    typed: string;
    /** The browser's own name, which shows while the person gave none. */
    own: string;
    check?: { on: boolean; busy: boolean; text: string };
    version: string;
  };
  wakeAt?: number;
}

/** While the relay's first list is on its way. */
const LOOKING: NonNullable<HomeView['working']> = { rows: [], none: 'Looking for agents at work…' };
const NOBODY = 'Nobody is using your browser.';
/** What a page with nothing on it yet says, as it is after a new install, whose agents need no click (0.31.0). */
const LET_IN = `Agents on this computer may use it without asking you. To change that, switch off ${THIS_COMPUTER} below.`;
const BY_LINK = 'When an agent sends you a link, open it here.';
const CONFIRM = 'Confirm on your computer with Touch ID, your password or Windows Hello.';
const DOWN = {
  title: 'Tabrika is not connected',
  text:
    'Its program on this computer does not answer, so no agent can work here now. Tabrika keeps trying. If this stays, ' +
    'run in a terminal: tabrika status',
};
const UNREAD = {
  title: 'Tabrika could not read your list of hubs',
  text: 'Their links are refused here until it can. To see why, run in a terminal: tabrika meeting-point',
};

/** What the page draws for its state at `now`; `when` says a time in the computer's own words (pairing.ts, `whenText`);
 * `address`, the page's own after its `#`, says which view. What waits for the person shows on both. */
export function homeView(
  model: HomeModel,
  now: number,
  when: (iso: string, now: Date) => string,
  address = '',
): HomeView {
  const { state, said, trouble } = model;
  const page: HomeView = { said, asks: [], known: [] };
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
  const settled = address === SETTINGS;
  const wakeAt = nextTime(model, state, now);
  const notice =
    state.link === 'down' ? DOWN : trouble !== undefined ? { text: trouble } : state.unread ? UNREAD : undefined;
  return {
    ...page,
    ...(notice === undefined ? {} : { notice }),
    turn: settled ? { text: 'Done', href: '#' } : { text: 'Settings', href: SETTINGS, ...newDevices(state) },
    asks: state.asks
      .filter(({ until }) => Date.parse(until) > now)
      .map((ask) => askView(ask, state.hubs, model, now, button)),
    ...(settled
      ? { settings: settingsView(state, (key) => waiting(model, key, now)) }
      : {
          ...(state.link === 'starting' ? { working: LOOKING } : {}),
          ...(state.link === 'up' ? { working: workingView(state, now, at, button) } : {}),
          known: knownView(state, now, button),
        }),
    ...(wakeAt === undefined ? {} : { wakeAt }),
  };
}

function workingView(
  state: HomeState,
  now: number,
  at: (iso: string) => string,
  button: (key: string) => HomeButton,
): NonNullable<HomeView['working']> {
  const live = state.working.filter((each) => each.kind === 'local' || !(Date.parse(each.until) <= now));
  const stops = stopsOf(live).map(button);
  return {
    rows: live.map((each) => agentView(each, state.hubs, at, button)),
    ...(live.length > 0 ? {} : { none: nobodyText(state) }),
    ...(stops.length < 2 ? {} : { stopAll: { off: false, busy: stops.every(({ busy }) => busy) } }),
  };
}

const nobodyText = ({ known, every }: HomeState): string =>
  known.length > 0 ? NOBODY : [NOBODY, ...(every === true ? [LET_IN] : []), BY_LINK].join(' ');

/** The agents allowed before, but for a name of this computer at work now, which has a Stop. A tool in a folder is there
 * all the same: its Forget is for every agent of it. */
function knownView(state: HomeState, now: number, button: (key: string) => HomeButton): KnownView[] {
  const atWork = new Set(state.working.flatMap((each) => (each.kind === 'local' && each.kept ? [each.agent] : [])));
  return state.known
    .filter((each) => each.kind !== 'local' || !atWork.has(each.name))
    .map((each) => {
      const key = forgetKeyOf(each);
      const common = { key, name: nameOf(each), what: each.kind, which: whichOf(each), forget: button(key) };
      if (each.kind === 'key') return { ...common, text: sinceText(each.since, state.hubs.length, now) };
      if (each.kind === 'local') return { ...common, text: each.stopped === true ? STOPPED : localText(each.all) };
      const { folder } = each.asker;
      return { ...common, text: shortPath(folder, PATH_MAX), path: shownPath(folder) };
    });
}

function settingsView(state: HomeState, used: (key: string) => boolean): NonNullable<HomeView['settings']> {
  return {
    typed: state.browser.typed ?? '',
    own: plain(state.browser.own, OWN_MAX),
    ...(state.check === undefined ? {} : { check: checkView(state.check, used('check') || state.check.asking) }),
    version: `Tabrika ${state.version}. To update it now, run in a terminal: tabrika update`,
  };
}

/** Where an agent works from, where that is not plain: this computer, or one hub of several. */
function fromText(hubs: readonly HomeHub[], hub: string | undefined): string {
  if (hub === undefined) return hubs.length === 0 ? '' : HERE;
  return hubs.length < 2 ? '' : `Through ${hubLabel(hubs, hub)}`;
}

function askView(
  ask: HomeAsk,
  hubs: readonly HomeHub[],
  model: HomeModel,
  now: number,
  button: (key: string) => HomeButton,
): AskView {
  const key = askKey(ask);
  const agent = plain(ask.agent, AGENT_MAX);
  const site = plain(ask.site, HOST_MAX);
  const from = fromText(hubs, ask.hub);
  const open = ask.standing === 'open';
  const how = ask.standing === 'open' ? 'It can only read there until you answer.' : STANDS[ask.standing];
  return {
    key,
    pairing: ask.pairing,
    site: ask.site,
    until: ask.until,
    about: `${agent} on ${site}${from === '' ? '' : `, ${from.charAt(0).toLowerCase()}${from.slice(1)}`}`,
    title: `${agent} wants to make changes on ${site}`,
    text: from === '' ? how : `${from}. ${how}`,
    ...(open ? { left: `${Math.ceil((Date.parse(ask.until) - now) / MINUTE)}\u00a0min\u00a0left.` } : {}),
    ...(open ? { answers: { allow: { ...button(key), off: !armed(model, key, now) }, keep: button(key) } } : {}),
  };
}

/** An ask the person answered already, or that was not confirmed. */
const STANDS: Record<Exclude<AskStanding, 'open'>, string> = {
  confirming: CONFIRM,
  holding: 'Waiting for Tabrika to answer. Nothing changes until it does.',
  unavailable: "Your computer can't confirm it now. To allow it without that, switch the check off in Settings.",
  failed: 'Not confirmed, so it stays read-only. It can ask again the next time it tries.',
};

function agentView(
  each: HomeAgent,
  hubs: readonly HomeHub[],
  at: (iso: string) => string,
  button: (key: string) => HomeButton,
): AgentView {
  const name = plain(each.agent, AGENT_MAX);
  const key = stopKeyOf(each);
  if (each.kind === 'local') {
    const action = { kind: 'homeStopLocal', agent: each.agent } as const;
    const stop = key === undefined ? {} : { stop: { ...button(key), action } };
    const lines = [...(each.asker === undefined ? [] : [askerName(each.asker)]), localText(each.all)];
    return { key: `local ${each.agent}`, name, lines, ...stop };
  }
  const from = fromText(hubs, each.hub);
  return {
    key: stopKey(each.pairing),
    name,
    ...(Number.isNaN(Date.parse(each.until)) ? {} : { until: `until ${at(each.until)}` }),
    lines: [
      ...sitesLines(each.sites),
      ...(from === '' ? [] : [from]),
      ...(each.device === undefined ? [] : [`Allowed from ${plain(each.device.name, DEVICE_NAME_MAX)}`]),
    ],
    stop: { ...button(stopKey(each.pairing)), action: { kind: 'homeStop', pairing: each.pairing } },
  };
}

/** The sites, every one named: "Changes crm.example.com", then "Reads docs.example.com and mail.example.com". */
function sitesLines(sites: readonly Site[]): string[] {
  return [true, false].flatMap((write) => {
    const hosts = sites.filter((site) => site.write === write).map(({ host }) => plain(host, HOST_MAX));
    if (hosts.length === 0) return [];
    const named = hosts.length === 1 ? hosts[0] : `${hosts.slice(0, -1).join(', ')} and ${hosts.at(-1)}`;
    return [`${write ? 'Changes' : 'Reads'} ${named}`];
  });
}

/** An agent of this computer names its hub as every other one does. */
const HERE = `Through ${THIS_COMPUTER}`;
const localText = (all: boolean): string => (all ? `${HERE}, with all your tabs` : HERE);
const STOPPED = `${HERE}. You stopped it, so it asks again`;

function checkView(check: OsCheck, busy: boolean): NonNullable<NonNullable<HomeView['settings']>['check']> {
  const text = busy
    ? CONFIRM
    : check.on && !check.available
      ? 'Your computer cannot ask now, so nothing can be allowed. Switch it off to go on without it.'
      : 'Every time, before the agent starts';
  return { on: check.on, busy, text };
}

/** Since when an agent is known. With several hubs, that it is so through each: it is known by its key. */
const sinceText = (since: string, hubs: number, now: number): string =>
  `Since ${dayText(since, now)}${hubs > 1 ? ', through every hub' : ''}`;

/** The devices added in another browser that wait for this one's yes, beside the link to the settings, where they are. */
function newDevices({ link, devices }: HomeState): { waits?: string } {
  const list = link === 'up' && devices?.how === undefined ? (devices?.list ?? []) : [];
  const count = list.filter(({ here, lost }) => here === 'ask' && !lost).length;
  return count === 0 ? {} : { waits: count === 1 ? '1 new device' : `${count} new devices` };
}

/** A day in the computer's own words: "12 December", with its year when it is another one. */
export function dayText(iso: string, now: number): string {
  const day = new Date(iso);
  if (Number.isNaN(day.getTime())) return 'an earlier day';
  const year = day.getFullYear() === new Date(now).getFullYear() ? {} : { year: 'numeric' as const };
  return day.toLocaleDateString([], { day: 'numeric', month: 'long', ...year });
}

/** The next moment something the page shows changes by the clock alone: an end passes, an ask has a minute less, a button
 * turns on again, or the day does while a time is shown. */
function nextTime(model: HomeModel, state: HomeState, now: number): number | undefined {
  const ends = [...state.asks, ...state.working.filter((each) => each.kind === 'paired')].map(({ until }) =>
    Date.parse(until),
  );
  const times = [
    ...ends,
    ...state.asks.map(({ until }) => now + ((Date.parse(until) - now) % MINUTE || MINUTE)),
    ...(ends.length === 0 ? [] : [new Date(now).setHours(24, 0, 0, 0)]),
    ...Object.values(model.since).map((at) => at + HOME_ARM_MS),
    ...Object.values(model.busy).map((at) => at + HOME_BUSY_MS),
  ].filter((time) => time > now);
  return times.length === 0 ? undefined : Math.min(...times);
}
