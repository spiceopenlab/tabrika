// Tabrika's home page (page/home.html, 0.19.0), the same in the browser's side panel and in a tab: what it is given,
// who may ask for it, the plan of each click, and the icon's badge. No browser call here, so the tests run it in Node.
// home-door.ts takes the page's messages and background.ts runs the plans, through the functions of the icon's menu and
// of a first change's card: the page can do nothing they cannot. Its words are home-view.ts's.
import type { HeldGrant } from './grant-rules.ts';
import type { KnownAgent } from './known-agents.ts';
import type { LocalAgents, MessageSender } from './pairing.ts';
import type { ExtensionMessage, OsCheck, PairingItem, Site } from './protocol.ts';

// ---- what the page is given ----------------------------------------------------------------------------------------

/** How an ask stands: `open`, waiting for the person; an Allow of it that the computer is asked about (`confirming`),
 * that waits for the relay (`holding`), or that the computer cannot confirm now (`unavailable`); or `failed`, not
 * confirmed: it stays at Read, and can be answered no more (first-write.ts). */
export type AskStanding = 'open' | 'confirming' | 'holding' | 'unavailable' | 'failed';

/** An agent's first change on a site, waiting for the person until `until` (ISO 8601). */
export interface HomeAsk {
  pairing: string;
  agent: string;
  site: string;
  until: string;
  standing: AskStanding;
}

/** An agent at work: a live pairing, with its sites, its end and those whose first change was allowed; or a local agent
 * with a tab it drives now, which has no pairing to stop (`kept`: its name is one the person allowed, with Forget). */
export type HomeAgent =
  | { kind: 'paired'; pairing: string; agent: string; until: string; sites: Site[]; allowed: string[] }
  | { kind: 'local'; agent: string; all: boolean; kept: boolean };

/** An agent the person allowed before: a known key, or a name on this computer (`all`: with every tab). */
export type HomeKnown =
  { kind: 'key'; fingerprint: string; name: string; since: string } | { kind: 'local'; name: string; all: boolean };

/** What the home page shows. While the relay is not connected (`link`), no ask and no agent at work is in it: the last
 * list is not how things stand. */
export interface HomeState {
  link: 'starting' | 'up' | 'down';
  asks: HomeAsk[];
  working: HomeAgent[];
  known: HomeKnown[];
  /** The name the person typed, if any, and the one the browser has without it. */
  browser: { typed?: string; own: string };
  /** The check at Allow, while the menu would show it; `asking`: the relay asks the computer about a change of it. */
  check?: OsCheck & { asking: boolean };
  version: string;
}

/** What the background holds, from which the page's state is made. */
export interface HomeParts {
  link: HomeState['link'];
  /** The relay's last list. */
  pairings: readonly PairingItem[];
  /** The pairings this browser's rules hold, with their asks. */
  grants: readonly Pick<HeldGrant, 'id' | 'agent' | 'writeAsks' | 'writeAllowed'>[];
  /** How an open ask stands once it was answered; undefined while it waits for the person. */
  standing: (pairing: string, site: string) => Exclude<AskStanding, 'open'> | undefined;
  /** The owners of the tabs an agent drives now. */
  atWork: readonly string[];
  local: LocalAgents;
  saved: readonly Pick<KnownAgent, 'fingerprint' | 'name' | 'since'>[];
  own: string;
  osCheck: OsCheck | undefined;
  osAsking: boolean;
}

const byText = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/** The state the page is given at `now`. `typed` is the name the person gave this browser (empty for none), `askMs` how
 * long an ask waits (grant-rules.ts, `ASK_MS`). An ask is shown only while the relay lists its pairing. */
export function homeState(
  parts: HomeParts,
  more: { typed: string; version: string; askMs: number; now: number },
): HomeState {
  const { link, osCheck } = parts;
  const { now } = more;
  const up = link === 'up';
  const live = up ? parts.pairings.filter(({ until }) => !(Date.parse(until) <= now)) : [];
  const asks = live.flatMap(({ id, agent }): HomeAsk[] =>
    (parts.grants.find((grant) => grant.id === id)?.writeAsks ?? [])
      .filter((ask) => ask.answer === undefined && ask.at + more.askMs > now)
      .map(({ site, at }) => ({
        pairing: id,
        agent,
        site,
        until: new Date(at + more.askMs).toISOString(),
        standing: parts.standing(id, site) ?? 'open',
      })),
  );
  const paired = live.map(
    ({ id, agent, until, sites = [] }): HomeAgent => ({
      kind: 'paired',
      pairing: id,
      agent,
      until,
      sites: [...sites].sort((a, b) => byText(a.host, b.host)),
      allowed: [...(parts.grants.find((grant) => grant.id === id)?.writeAllowed ?? [])],
    }),
  );
  // a pairing that just ended still owns its tabs while they close: its agent is not one of this computer's
  const ofPairings = new Set([...parts.pairings, ...parts.grants].map(({ agent }) => agent));
  const local = up ? [...new Set(parts.atWork)].filter((agent) => !ofPairings.has(agent)).sort(byText) : [];
  const keptLocal = (agent: string): { all: boolean } | undefined =>
    Object.hasOwn(parts.local, agent) ? parts.local[agent] : undefined;
  const known: HomeKnown[] = [
    ...parts.saved.map(({ fingerprint, name, since }): HomeKnown => ({ kind: 'key', fingerprint, name, since })),
    ...Object.entries(parts.local).map(([name, { all }]): HomeKnown => ({ kind: 'local', name, all })),
  ];
  return {
    link,
    asks: asks.sort((a, b) => byText(a.until, b.until) || byText(a.pairing, b.pairing) || byText(a.site, b.site)),
    working: [
      ...paired.sort((a, b) =>
        a.kind === 'paired' && b.kind === 'paired' ? byText(a.until, b.until) || byText(a.pairing, b.pairing) : 0,
      ),
      ...local.map(
        (agent): HomeAgent => ({
          kind: 'local',
          agent,
          all: keptLocal(agent)?.all === true,
          kept: keptLocal(agent) !== undefined,
        }),
      ),
    ],
    known: known.sort((a, b) => byText(a.name, b.name) || byText(a.kind, b.kind)),
    browser: { ...(more.typed === '' ? {} : { typed: more.typed }), own: parts.own },
    ...(up && osCheck !== undefined && (osCheck.on || osCheck.available)
      ? { check: { on: osCheck.on, available: osCheck.available, asking: parts.osAsking } }
      : {}),
    version: more.version,
  };
}

// ---- the icon's badge ----------------------------------------------------------------------------------------------

/** The badge while an agent works and nothing waits. */
export const BADGE_DOT = '•';

/** What the icon's badge says: how many asks wait for the person, else a dot while an agent works, else nothing.
 * Undefined while the worker has not heard the relay yet since it started: the badge stays as it was. */
export function badgeText(state: HomeState): string | undefined {
  if (state.link === 'starting') return undefined;
  const waiting = state.asks.filter(({ standing }) => standing !== 'failed').length;
  if (waiting > 0) return String(waiting);
  return state.working.length > 0 ? BADGE_DOT : '';
}

// ---- who may ask, and what each click does -------------------------------------------------------------------------

/** Whether an address is this page's (`page`, its full address), with or without a query or a fragment. */
export const atPage = (url: string | undefined, page: string): boolean =>
  url !== undefined && url.split(/[?#]/)[0] === page;

/** Where a message of the home page comes from: its tab, or `panel`, the side panel, whose sender has no tab. Undefined,
 * and the message is dropped, when it comes from another extension (`extension` is this one's id), from any other
 * page (a web page's script, another page of ours), from a frame, or from a tab an agent's debugger drives now
 * (`driven`). Which tabs an agent owns or had is read from storage, so a message from a tab waits for that check too
 * (home-door.ts). */
export function homeSender(
  sender: MessageSender,
  own: { extension: string; page: string; driven: ReadonlySet<number> },
): number | 'panel' | undefined {
  if (sender.id !== own.extension || !atPage(sender.url, own.page) || (sender.frameId ?? 0) !== 0) return undefined;
  if (sender.tab === undefined) return 'panel';
  const tabId = sender.tab.id;
  return tabId === undefined || own.driven.has(tabId) ? undefined : tabId;
}

/** What the person asked with a click on the home page. */
export type HomeAction =
  /** `until`: the end of the ask the person saw, which tells it from a later one of the same agent and site. */
  | { kind: 'homeAnswer'; pairing: string; site: string; until: string; allow: boolean }
  | { kind: 'homeStop'; pairing: string }
  | { kind: 'homeStopAll' }
  | { kind: 'homeForget'; what: 'key' | 'local'; which: string }
  | { kind: 'homeCheck'; on: boolean }
  | { kind: 'homeName'; name: string };

/** A message of the home page: it asks for its state (`home`), or for what the person clicked. */
export type HomeMessage = { kind: 'home' } | HomeAction;

/** A message as the page sends it, each part checked; undefined for any other. */
export function homeMessage(message: unknown): HomeMessage | undefined {
  if (typeof message !== 'object' || message === null) return undefined;
  const { kind, pairing, site, until, allow, what, which, on, name } = message as Record<string, unknown>;
  switch (kind) {
    case 'home':
    case 'homeStopAll':
      return { kind };
    case 'homeAnswer':
      return typeof pairing === 'string' &&
        typeof site === 'string' &&
        typeof until === 'string' &&
        typeof allow === 'boolean'
        ? { kind, pairing, site, until, allow }
        : undefined;
    case 'homeStop':
      return typeof pairing === 'string' ? { kind, pairing } : undefined;
    case 'homeForget':
      return (what === 'key' || what === 'local') && typeof which === 'string' ? { kind, what, which } : undefined;
    case 'homeCheck':
      return typeof on === 'boolean' ? { kind, on } : undefined;
    case 'homeName':
      return typeof name === 'string' ? { kind, name } : undefined;
    default:
      return undefined;
  }
}

/** What the background does for a click, in order: each is what the icon's menu or a first change's card does. */
export type HomeStep =
  | { answer: { pairing: string; site: string; until: string; allow: boolean } }
  | { send: Extract<ExtensionMessage, { event: 'pairEnd' }> }
  | { forgetKey: string }
  | { forgetLocal: string }
  | { check: boolean }
  | { name: string };

/** How a click ended, as the page hears it: `done`; `gone`, what it was about had ended or was answered already; or
 * `down`, the relay is not connected. Nothing is done but for `done`. */
export type HomeResult = 'done' | 'gone' | 'down';

/** The plan of a click, read against how things stand now and never against what the page showed: an ask answered
 * elsewhere, a pairing that ended under the click or an agent forgotten already gives nothing to do. */
export function homePlan(action: HomeAction, state: HomeState): HomeStep[] | Exclude<HomeResult, 'done'> {
  if (action.kind === 'homeName') return [{ name: action.name }];
  if (action.kind === 'homeForget') {
    const { what, which } = action;
    if (
      !state.known.some((each) => (each.kind === 'key' ? each.fingerprint : each.name) === which && each.kind === what)
    )
      return 'gone';
    return [what === 'key' ? { forgetKey: which } : { forgetLocal: which }];
  }
  if (state.link !== 'up') return 'down';
  if (action.kind === 'homeCheck') {
    const { check } = state;
    return check === undefined || check.asking || check.on === action.on ? 'gone' : [{ check: action.on }];
  }
  if (action.kind === 'homeAnswer') {
    const { pairing, site, until, allow } = action;
    const open = state.asks.some(
      (ask) => ask.pairing === pairing && ask.site === site && ask.until === until && ask.standing === 'open',
    );
    return open ? [{ answer: { pairing, site, until, allow } }] : 'gone';
  }
  const ids = pairingsOf(state).filter((id) => action.kind === 'homeStopAll' || id === action.pairing);
  return ids.length === 0 ? 'gone' : ids.map((id) => ({ send: { event: 'pairEnd', id } }));
}

const pairingsOf = (state: HomeState): string[] =>
  state.working.flatMap((each) => (each.kind === 'paired' ? [each.pairing] : []));
