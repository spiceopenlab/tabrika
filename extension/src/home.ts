// Tabrika's home page (page/home.html, 0.19.0), the same in the browser's side panel and in a tab: what it is given,
// who may ask for it, the plan of each click, and the icon's badge. No browser call here, so the tests run it in Node.
// home-door.ts takes the page's messages and background.ts runs the plans, through the functions of the icon's menu and
// of a first change's card: the page can do nothing they cannot. Its words are home-view.ts's.
import type { InviteEnd } from './device-invite.ts';
import type { HeldGrant } from './grant-rules.ts';
import { LOCAL_HUB } from './hubs.ts';
import type { KnownAgent } from './known-agents.ts';
import { askerId, askerName, type LocalAgents, type MessageSender, sameAsker } from './pairing.ts';
import type { Asker, ExtensionMessage, HubChange, OsCheck, PairingItem, Site } from './protocol.ts';

// ---- what the page is given ----------------------------------------------------------------------------------------

/** How an ask stands: `open`, waiting for the person; an Allow of it that the computer is asked about (`confirming`),
 * that waits for the relay (`holding`), or that the computer cannot confirm now (`unavailable`); or `failed`, not
 * confirmed: it stays at Read, and can be answered no more (first-write.ts). */
export type AskStanding = 'open' | 'confirming' | 'holding' | 'unavailable' | 'failed';

/** A hub the person saved (0.20.0), and whether it is on in this profile. An older relay's one hub has no id (`''`). */
export interface HomeHub {
  id: string;
  name: string;
  host: string;
  on: boolean;
}

/** An agent's first change on a site, waiting for the person until `until` (ISO 8601); `hub`: the id of the hub its
 * agent came through, none for one on this computer. */
export interface HomeAsk {
  pairing: string;
  agent: string;
  site: string;
  until: string;
  standing: AskStanding;
  hub?: string;
}

/** An agent at work: a live pairing, with its sites, its end and those whose first change was allowed; or a local agent
 * with a tab it drives now, which has no pairing (`kept`: the person allowed its name, its tool and folder, or every
 * agent of this computer, and has not stopped it, so it has a Stop; `asker`, 0.28.0: the tool and folder it works for,
 * when it told them); `hub`, as in `HomeAsk`; `device` (0.22.0): the device that allowed it, by its passkey's id, and its
 * name then. */
export type HomeAgent =
  | {
      kind: 'paired';
      pairing: string;
      agent: string;
      until: string;
      sites: Site[];
      allowed: string[];
      hub?: string;
      device?: { credential: string; name: string };
    }
  | { kind: 'local'; agent: string; all: boolean; kept: boolean; asker?: Asker };

/** An agent the person allowed before: a known key, with the hub it was first allowed through (the first saved one when
 * that is not known, or is gone); a tool in a folder of this computer (0.28.0), named by both; or a name on this
 * computer (`all`: with every tab; `stopped`: the person stopped it since, and it asks again). */
export type HomeKnown =
  | { kind: 'key'; fingerprint: string; name: string; since: string; hub?: string }
  | { kind: 'asker'; name: string; asker: Asker }
  | { kind: 'local'; name: string; all: boolean; stopped?: true };

/** A phone or another browser added to a hub that is on here (0.21.0). `here`: whether this profile holds it, was not
 * asked yet, or said no. `addedIn`: the browser it was added in, as the relay names it, and `used` (0.22.0): when it was
 * last used, the day it was added until then; both absent while the relay's list is not known. `lost`: its hub no longer
 * knows this computer. `asking`: the relay was asked to change something of it. */
export interface HomeDevice {
  hub: string;
  credential: string;
  name: string;
  email: string;
  shared: boolean;
  added: string;
  used?: string;
  addedIn?: string;
  lost: boolean;
  here: 'yes' | 'ask' | 'no';
  asking?: 'trust' | 'remove';
}

/** Whether a hub's devices may allow an agent this profile does not know (0.22.0): one for each hub a device of which is
 * held here. `asking`: the computer's check of switching it on is asked. */
export interface HomeSwitch {
  hub: string;
  on: boolean;
  asking?: true;
}

/** The devices of the hubs on here; `how`: the relay is older than 0.21.0 and has none, or cannot read its list now;
 * `allow` (0.22.0): a device of this relay's may allow an agent, and `newAgents` says which hub's a new one. */
export interface HomeDevices {
  list: HomeDevice[];
  how?: 'older' | 'unread';
  allow?: true;
  newAgents?: HomeSwitch[];
}

/** The invite that adds a device, one at a time in a profile (0.21.0): the computer's check is asked (`asking`); it
 * stands (`open`), with its link, when it ends (ISO 8601), how many devices wait for their code, the one to look at,
 * the wrong codes left and why the last saving failed; a device is being saved; or how it ended. */
export type HomeAdding = { hub: string; hubName: string } & (
  | { step: 'asking' }
  | {
      step: 'open';
      link: string;
      until: string;
      waiting: number;
      triesLeft: number;
      device?: { knock: string; name: string; email: string };
      failed?: string;
    }
  | { step: 'saving'; name: string }
  | { step: 'added'; name: string }
  | { step: 'over'; end: InviteEnd }
);

/** What the home page shows. While the relay is not connected (`link`), no ask and no agent at work is in it: the last
 * list is not how things stand; `hubs`, the hubs saved, oldest first, are then the last it named. `older`: the relay is
 * older than 0.20.0, and changes none of them; `unread`: it cannot read its list of them now. */
export interface HomeState {
  link: 'starting' | 'up' | 'down';
  hubs: HomeHub[];
  older?: true;
  unread?: true;
  asks: HomeAsk[];
  working: HomeAgent[];
  known: HomeKnown[];
  /** "This computer" is on (hubs.ts, `LOCAL_HUB`): every agent of it is allowed (0.30.0). Absent while it is off, and
   * never a hub of `hubs`. */
  every?: true;
  /** And each of them may use the person's own tabs too (0.32.0): absent while `every` is. */
  ownTabs?: true;
  /** Absent while no hub is saved. */
  devices?: HomeDevices;
  adding?: HomeAdding;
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
  /** The agents of this computer connected now that see every tab (0.32.0): at work, in a tab of the person's or none. */
  seeing?: readonly string[];
  local: LocalAgents;
  /** The tools and folders the person allowed (0.28.0), the names they stopped since, and the tool and folder a name asked
   * with last; each absent for none. */
  askers?: readonly Asker[];
  stopped?: readonly string[];
  askerOf?: (agent: string) => Asker | undefined;
  /** Every agent of this computer is allowed (0.30.0): its hub is on. */
  every?: boolean;
  /** With the person's own tabs (0.32.0); it counts while `every` does. */
  ownTabs?: boolean;
  saved: readonly Pick<KnownAgent, 'fingerprint' | 'name' | 'since' | 'hub'>[];
  hubs: HomeHub[];
  devices: HomeDevices;
  adding: HomeAdding | undefined;
  /** The relay is older than 0.20.0, and said no list of hubs; or it could not read its list. */
  older: boolean;
  unread: boolean;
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
  const { link, osCheck, hubs } = parts;
  const { now } = more;
  const up = link === 'up';
  const listed = (id: string | undefined): { hub?: string } =>
    id !== undefined && hubs.some((hub) => hub.id === id) ? { hub: id } : {};
  // an older relay names no hub, but only a remote pairing has a fingerprint
  const hubOf = ({ hub, fingerprint }: PairingItem): { hub?: string } =>
    listed(hub ?? (parts.older && fingerprint !== undefined ? hubs[0]?.id : undefined));
  const live = up ? parts.pairings.filter(({ until }) => !(Date.parse(until) <= now)) : [];
  const asks = live.flatMap((item): HomeAsk[] => {
    const { id, agent } = item;
    return (parts.grants.find((grant) => grant.id === id)?.writeAsks ?? [])
      .filter((ask) => ask.answer === undefined && ask.at + more.askMs > now)
      .map(({ site, at }) => ({
        pairing: id,
        agent,
        site,
        until: new Date(at + more.askMs).toISOString(),
        standing: parts.standing(id, site) ?? 'open',
        ...hubOf(item),
      }));
  });
  const paired = live.map((item): HomeAgent => {
    const { id, agent, until, sites = [], device } = item;
    return {
      kind: 'paired',
      pairing: id,
      agent,
      until,
      sites: [...sites].sort((a, b) => byText(a.host, b.host)),
      allowed: [...(parts.grants.find((grant) => grant.id === id)?.writeAllowed ?? [])],
      ...hubOf(item),
      ...(device === undefined ? {} : { device: { credential: device.credential, name: device.name } }),
    };
  });
  // a pairing that just ended still owns its tabs while they close: its agent is not one of this computer's
  const ofPairings = new Set([...parts.pairings, ...parts.grants].map(({ agent }) => agent));
  const { askers = [], stopped = [], every = false, seeing = [] } = parts;
  const here = new Set([...parts.atWork, ...seeing]);
  const local = up ? [...here].filter((agent) => !ofPairings.has(agent)).sort(byText) : [];
  const ownTabs = every && parts.ownTabs === true;
  const keptLocal = (agent: string): { all: boolean } | undefined =>
    Object.hasOwn(parts.local, agent) ? parts.local[agent] : undefined;
  const known: HomeKnown[] = [
    ...parts.saved.map(({ fingerprint, name, since, hub }): HomeKnown => {
      const through = listed(hub);
      return { kind: 'key', fingerprint, name, since, ...(through.hub === undefined ? listed(hubs[0]?.id) : through) };
    }),
    ...askers.map((asker): HomeKnown => ({ kind: 'asker', name: askerName(asker), asker })),
    ...Object.entries(parts.local).map(
      ([name, { all }]): HomeKnown => ({
        kind: 'local',
        name,
        all,
        ...(stopped.includes(name) ? { stopped: true } : {}),
      }),
    ),
  ];
  return {
    link,
    hubs,
    ...(up && parts.older ? { older: true } : {}),
    ...(up && parts.unread ? { unread: true } : {}),
    asks: asks.sort((a, b) => byText(a.until, b.until) || byText(a.pairing, b.pairing) || byText(a.site, b.site)),
    working: [
      ...paired.sort((a, b) =>
        a.kind === 'paired' && b.kind === 'paired' ? byText(a.until, b.until) || byText(a.pairing, b.pairing) : 0,
      ),
      ...local.map((agent): HomeAgent => {
        const asker = parts.askerOf?.(agent);
        const byAsker = askers.some((each) => sameAsker(each, asker));
        return {
          kind: 'local',
          agent,
          all: keptLocal(agent)?.all === true || seeing.includes(agent),
          kept: !stopped.includes(agent) && (every || byAsker || keptLocal(agent) !== undefined),
          ...(asker === undefined ? {} : { asker }),
        };
      }),
    ],
    known: known.sort((a, b) => byText(a.name, b.name) || byText(a.kind, b.kind)),
    ...(every ? { every: true } : {}),
    ...(ownTabs ? { ownTabs: true } : {}),
    ...(hubs.length === 0 ? {} : { devices: parts.devices }),
    ...(parts.adding === undefined ? {} : { adding: parts.adding }),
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
  /** One agent of this computer (0.28.0): it must ask again, whatever its tool and folder may do. */
  | { kind: 'homeStopLocal'; agent: string }
  /** Every agent at work in this profile, those of this computer too. */
  | { kind: 'homeStopAll' }
  /** Switches a hub on or off in this profile (0.20.0), this computer's own too (0.31.0): that allows every agent of it,
   * or takes that back. */
  | { kind: 'homeHub'; hub: string; on: boolean }
  /** Gives every agent of this computer the person's own tabs too, or takes them back (0.32.0). */
  | { kind: 'homeOwnTabs'; on: boolean }
  /** `which`: a known agent's key's fingerprint, a tool and folder's `askerId` (pairing.ts), or a name. */
  | { kind: 'homeForget'; what: HomeKnown['kind']; which: string }
  | { kind: 'homeCheck'; on: boolean }
  | { kind: 'homeName'; name: string };

/** A change of the hubs saved, as the person asked it in a dialog of the page (0.20.0): a hub by its id, never by its
 * place. The relay makes it, for every browser of this computer. */
export type HubAction =
  | { kind: 'hubAdd'; name: string; host: string }
  | { kind: 'hubRename'; hub: string; name: string }
  | { kind: 'hubRemove'; hub: string };

/** What the person asked about the phones and other browsers of a hub (0.21.0), a device by its passkey's id. */
export type DeviceAction =
  /** Add a device, or Try again. */
  | { kind: 'deviceInvite'; hub: string }
  /** Add this device: the code typed, and the device the page showed beside it, if any. */
  | { kind: 'deviceAdd'; hub: string; code: string; knock?: string }
  /** Cancel, and Close once it ended. */
  | { kind: 'deviceClose'; hub: string }
  | { kind: 'deviceTrust' | 'deviceNotHere'; hub: string; credential: string }
  /** Remove; with `stop` (0.22.0) the agents it allowed stop too, in every browser of this computer. */
  | { kind: 'deviceRemove'; hub: string; credential: string; stop?: boolean }
  /** Whether that hub's devices may allow an agent this profile does not know (0.22.0). */
  | { kind: 'deviceNewAgents'; hub: string; on: boolean };

/** A message of the home page: it asks for its state (`home`), or for what the person clicked. */
export type HomeMessage = { kind: 'home' } | HomeAction | HubAction | DeviceAction;

/** A message as the page sends it, each part checked; undefined for any other. */
export function homeMessage(message: unknown): HomeMessage | undefined {
  if (typeof message !== 'object' || message === null) return undefined;
  const parts = message as Record<string, unknown>;
  const { kind, pairing, site, until, allow, what, which, on, name, hub, host, code, knock, credential, stop, agent } =
    parts;
  switch (kind) {
    case 'home':
    case 'homeStopAll':
      return { kind };
    case 'homeHub':
    case 'deviceNewAgents':
      return typeof hub === 'string' && typeof on === 'boolean' ? { kind, hub, on } : undefined;
    case 'hubAdd':
      return typeof name === 'string' && typeof host === 'string' ? { kind, name, host } : undefined;
    case 'hubRename':
      return typeof hub === 'string' && typeof name === 'string' ? { kind, hub, name } : undefined;
    case 'hubRemove':
      return typeof hub === 'string' ? { kind, hub } : undefined;
    case 'deviceInvite':
    case 'deviceClose':
      return typeof hub === 'string' ? { kind, hub } : undefined;
    case 'deviceAdd':
      if (typeof hub !== 'string' || typeof code !== 'string') return undefined;
      if (knock !== undefined && typeof knock !== 'string') return undefined;
      return { kind, hub, code, ...(knock === undefined ? {} : { knock }) };
    case 'deviceTrust':
    case 'deviceNotHere':
      return typeof hub === 'string' && typeof credential === 'string' ? { kind, hub, credential } : undefined;
    case 'deviceRemove':
      if (typeof hub !== 'string' || typeof credential !== 'string') return undefined;
      if (stop !== undefined && typeof stop !== 'boolean') return undefined;
      return { kind, hub, credential, ...(stop === undefined ? {} : { stop }) };
    case 'homeAnswer':
      return typeof pairing === 'string' &&
        typeof site === 'string' &&
        typeof until === 'string' &&
        typeof allow === 'boolean'
        ? { kind, pairing, site, until, allow }
        : undefined;
    case 'homeStop':
      return typeof pairing === 'string' ? { kind, pairing } : undefined;
    case 'homeStopLocal':
      return typeof agent === 'string' ? { kind, agent } : undefined;
    case 'homeForget':
      return (what === 'key' || what === 'asker' || what === 'local') && typeof which === 'string'
        ? { kind, what, which }
        : undefined;
    case 'homeCheck':
    case 'homeOwnTabs':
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
  | { forgetAsker: string }
  | { forgetLocal: string }
  | { stopLocal: string }
  | { every: boolean }
  | { ownTabs: boolean }
  | { check: boolean }
  | { hub: string; on: boolean }
  | { name: string };

/** How a click ended, as the page hears it: `done`; `gone`, what it was about had ended or was answered already; or
 * `down`, the relay is not connected; a change of the hubs also with `why` the relay did not make it, in one sentence.
 * Nothing is done but for `done`. */
export type HomeResult = 'done' | 'gone' | 'down';
export type HubResult = HomeResult | { why: string };
/** How a click about a device ended (0.21.0): a code also as not whole yet (`partial`), as no device's (`wrong`), or as
 * another device's than the page showed (`look`), which the person reads before the next click. */
export type DeviceResult = HubResult | 'partial' | 'wrong' | 'look';

/** What tells an agent allowed before from every other of its kind: what its Forget names. */
export const whichOf = (each: HomeKnown): string =>
  each.kind === 'key' ? each.fingerprint : each.kind === 'asker' ? askerId(each.asker) : each.name;

/** The plan of a click, read against how things stand now and never against what the page showed: an ask answered
 * elsewhere, a pairing that ended under the click or an agent forgotten already gives nothing to do. */
export function homePlan(action: HomeAction, state: HomeState): HomeStep[] | Exclude<HomeResult, 'done'> {
  if (action.kind === 'homeName') return [{ name: action.name }];
  if (action.kind === 'homeForget') {
    const { what, which } = action;
    if (!state.known.some((each) => each.kind === what && whichOf(each) === which)) return 'gone';
    if (what === 'asker') return [{ forgetAsker: which }];
    return [what === 'key' ? { forgetKey: which } : { forgetLocal: which }];
  }
  // this browser keeps which hubs are on itself, whether the relay is there or not
  if (action.kind === 'homeHub') {
    const { hub, on } = action;
    if (hub === LOCAL_HUB) return (state.every === true) === on ? 'gone' : [{ every: on }];
    if (!state.hubs.some((each) => each.id === hub && hub !== '' && each.on !== on)) return 'gone';
    // off here first, so that no link of it is taken any more; then each of its pairings ends, as at its Stop
    return [{ hub, on }, ...(on ? [] : stopSteps(pairingsOf(state).filter((each) => each.hub === hub)))];
  }
  if (action.kind === 'homeOwnTabs') {
    const { on } = action;
    return state.every !== true || (state.ownTabs === true) === on ? 'gone' : [{ ownTabs: on }];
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
  if (action.kind === 'homeStop') {
    const steps = stopSteps(pairingsOf(state).filter(({ pairing }) => pairing === action.pairing));
    return steps.length === 0 ? 'gone' : steps;
  }
  // an agent of this computer has no pairing to end: its connections do, and it must ask again
  const local = state.working.flatMap((each): HomeStep[] =>
    each.kind === 'local' && each.kept ? [{ stopLocal: each.agent }] : [],
  );
  if (action.kind === 'homeStopLocal') {
    const steps = local.filter((step) => 'stopLocal' in step && step.stopLocal === action.agent);
    return steps.length === 0 ? 'gone' : steps;
  }
  const steps = [...stopSteps(pairingsOf(state)), ...local];
  return steps.length === 0 ? 'gone' : steps;
}

type Paired = Extract<HomeAgent, { kind: 'paired' }>;
const pairingsOf = ({ working }: HomeState): Paired[] => working.filter((each) => each.kind === 'paired');
const stopSteps = (pairings: readonly Paired[]): HomeStep[] =>
  pairings.map(({ pairing }) => ({ send: { event: 'pairEnd', id: pairing } }));

/** What the relay is asked for a change of the hubs, read against how things stand now: a hub gone meanwhile gives
 * nothing to ask, and neither does an older relay, which has no answer for it, or one that cannot read its list. */
export function hubChangeOf(action: HubAction, state: HomeState): HubChange | Exclude<HomeResult, 'done'> {
  if (state.link !== 'up') return 'down';
  if (state.older === true || state.unread === true) return 'gone';
  if (action.kind === 'hubAdd') return { add: { name: action.name, host: action.host } };
  const { hub: id } = action;
  if (!state.hubs.some((each) => each.id === id)) return 'gone';
  return action.kind === 'hubRename' ? { rename: { id, name: action.name } } : { remove: { id } };
}
