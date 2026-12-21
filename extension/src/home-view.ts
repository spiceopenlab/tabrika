// What the home page (page/home.html, 0.19.0) says and draws, from the state the background gives it (home.ts): its
// words, its buttons and what became of each click. No browser call here, so the tests run it in Node, and the page
// loads the built file as it is (page/home-page.ts).
import type { AskStanding, HomeAction, HomeAgent, HomeAsk, HomeKnown, HomeState } from './home.ts';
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

/** The longest name an agent may have (pairing.ts), the longest host there is, and the longest name of this browser the
 * page shows: the browser's, with the account it is signed in to. */
const AGENT_MAX = 64;
const HOST_MAX = 253;
const OWN_MAX = 120;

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
const pairingsOf = (state: HomeState): string[] =>
  state.working.flatMap((each) => (each.kind === 'paired' ? [each.pairing] : []));

/** An ask is one of its agent, site and end: a later ask of the same two is another, whose own pause starts over. */
const askKey = ({ pairing, site, until }: { pairing: string; site: string; until: string }): string =>
  `ask ${pairing} ${site} ${until}`;
const stopKey = (pairing: string): string => `stop ${pairing}`;
const forgetKeyOf = (each: HomeKnown): string =>
  `forget ${each.kind} ${each.kind === 'key' ? each.fingerprint : each.name}`;

/** The buttons an action uses. */
function keysOf(action: HomeAction, state: HomeState): string[] {
  switch (action.kind) {
    case 'homeAnswer':
      return [askKey(action)];
    case 'homeStop':
      return [stopKey(action.pairing)];
    case 'homeStopAll':
      return pairingsOf(state).map(stopKey);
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
  if (result === 'done' && action.kind !== 'homeName' && action.kind !== 'homeCheck') return model;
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

const waiting = (model: HomeModel, key: string, now: number): boolean => {
  const at = Object.hasOwn(model.busy, key) ? model.busy[key] : undefined;
  return at !== undefined && now < at + HOME_BUSY_MS;
};
const armed = (model: HomeModel, key: string, now: number): boolean => now >= (model.since[key] ?? now) + HOME_ARM_MS;

/** What changed between two states, in a line for the person: how an ask ended, an agent that stopped or started, one
 * forgotten, the check switched. An ask that opened is said by its own words on the page. Empty when nothing did, or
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
  const kept = new Set(after.known.map(forgetKeyOf));
  for (const each of before.known)
    if (!kept.has(forgetKeyOf(each))) said.push(`${plain(each.name, AGENT_MAX)} is forgotten.`);
  return said.join(' ');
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

/** What the page draws. A part that is not there is not drawn; `wakeAt`: when a time it shows passes (ms since the
 * epoch), and it draws again. */
export interface HomeView {
  lead: string;
  said: string;
  notice?: { title: string; text: string };
  asks?: { title?: string; rows: AskView[] };
  working?: { rows: AgentView[]; none?: { title: string; text?: string }; stopAll?: HomeButton };
  known: KnownView[];
  settings?: {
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

/** What the page draws for its state at `now`; `when` says a time in the computer's own words (pairing.ts,
 * `whenText`). */
export function homeView(model: HomeModel, now: number, when: (iso: string, now: Date) => string): HomeView {
  const { state, said } = model;
  const page = { lead: `${LEAD}.`, said, known: [] };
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
  const working = state.working.filter((each) => each.kind === 'local' || !(Date.parse(each.until) <= now));
  const stops = working.flatMap((each) => (each.kind === 'paired' ? [button(stopKey(each.pairing))] : []));
  const wakeAt = nextTime(model, state, now);
  return {
    lead: `${LEAD}, ${plain(state.browser.typed ?? state.browser.own, OWN_MAX)}.`,
    said,
    ...(state.link === 'down' ? { notice: DOWN } : {}),
    ...(asks.length === 0 ? {} : { asks: asksView(asks, model, now, at, button) }),
    ...(state.link === 'starting' ? { working: LOOKING } : {}),
    ...(state.link !== 'up'
      ? {}
      : {
          working: {
            rows: working.map((each) => agentView(each, at, button)),
            ...(working.length > 0
              ? {}
              : {
                  none: {
                    title: 'No agent is using your browser',
                    text: 'When an agent sends you a link, open it here to choose what it may do.',
                  },
                }),
            ...(stops.length < 2 ? {} : { stopAll: { off: false, busy: stops.every(({ busy }) => busy) } }),
          },
        }),
    known: state.known.map((each): KnownView => {
      const key = forgetKeyOf(each);
      const which = each.kind === 'key' ? each.fingerprint : each.name;
      const text = each.kind === 'key' ? `First allowed ${dayText(each.since, now)}` : localText(each.all);
      return { key, name: plain(each.name, AGENT_MAX), text, what: each.kind, which, forget: button(key) };
    }),
    settings: {
      typed: state.browser.typed ?? '',
      hint: `Only this page shows it, and it stays on this computer. With no name: ${plain(state.browser.own, OWN_MAX)}.`,
      ...(state.check === undefined
        ? {}
        : { check: checkView(state.check, waiting(model, 'check', now) || state.check.asking) }),
      version: `Tabrika ${state.version}. It updates by itself; to update now, run: tabrika update`,
    },
    ...(wakeAt === undefined ? {} : { wakeAt }),
  };
}

const DOWN = {
  title: 'Tabrika is not connected',
  text:
    'Its program on this computer does not answer, so no agent can work here now. Tabrika keeps trying. If this stays, ' +
    'run in a terminal: tabrika status',
};

function asksView(
  asks: readonly HomeAsk[],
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
    const open = alone
      ? `Until now it could only look. Without an answer by ${at(ask.until)}, it stays at Read.`
      : `Wants to change ${site}, waits until ${at(ask.until)}`;
    const how = ask.standing === 'open' ? open : alone ? STANDS[ask.standing] : `${site}: ${STANDS[ask.standing]}`;
    return {
      key,
      pairing: ask.pairing,
      site: ask.site,
      until: ask.until,
      about: `${agent} on ${site}`,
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
  unavailable: "Your computer can't confirm it now. To allow it without that, switch the check off in Settings, below.",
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
