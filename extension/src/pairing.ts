// Pairing links, the consent page's states, words and choices, the local agents the person allowed, and the End and
// Forget items of the icon's menu. No browser call here, so the tests run it in Node, and the consent page loads the
// built file as it is (page/pair-page.ts).
import type { PairGrant, PairingItem, PairPrompt, Site } from './protocol.ts';

/** A pairing link of a relay on this computer: `http://127.0.0.1:<port>/pair/<id>#<code>`. */
const LINK = /^http:\/\/(?:127\.0\.0\.1|localhost):(\d{1,5})\/pair\/([A-Za-z0-9_-]{22})#([A-Za-z0-9_-]{43})$/;

/** A remote link: `https://<meeting point>/pair/<id>#<code>.<agent>.<seconds>.<sites>`, the meeting point being the one
 * the person deployed and saved (`tabrika meeting-point`): Tabrika names none of its own. The agent's name, the
 * pairing's length and its sites (0.11.0) ride in the fragment, which no server sees, and are bound into the first
 * connection's key: a link edited to show another name, length or site never pairs. The fragment reads as its first
 * three dot-separated fields, and the rest as the sites; a link of the older form has no sites part. */
const REMOTE = /^https:\/\/([A-Za-z0-9.-]+)\/pair\/([A-Za-z0-9_-]{22})#([^#]+)$/;
const FRAGMENT = /^([A-Za-z0-9_-]{43})\.([A-Za-z0-9_-]{1,64})\.(\d{2,6})(?:\.([A-Za-z0-9.:,_-]{1,2100}))?$/;

/** A remote pairing's link, as the agent makes it and the browser reads it. */
export interface RemoteLink {
  id: string;
  code: string;
  agent: string;
  /** How long it lasts once allowed: whole seconds, from 1 minute to 7 days. */
  forMs: number;
  /** The fragment's sites part as it stands: `r:<host>` for Read and `w:<host>` for Write, sorted by host, comma
   * separated, which the relay reads and binds into the first connection's key (0.11.0); absent from a link of the
   * older form. */
  sites?: string;
}

/** The code, agent, length and sites part a remote link's fragment holds; undefined when it is not one. */
export function remoteFragment(fragment: string): Omit<RemoteLink, 'id'> | undefined {
  const [, code, agent, seconds, sites] = FRAGMENT.exec(fragment) ?? [];
  if (code === undefined || agent === undefined || seconds === undefined) return undefined;
  const forMs = Number(seconds) * 1000;
  if (forMs < 60_000 || forMs > 7 * 24 * 60 * 60_000) return undefined;
  return { code, agent, forMs, ...(sites === undefined ? {} : { sites }) };
}

/** A remote link's address. */
export function remoteLinkText({ id, code, agent, forMs, sites }: RemoteLink, host: string): string {
  const part = sites === undefined || sites === '' ? '' : `.${sites}`;
  return `https://${host}/pair/${id}#${code}.${agent}.${Math.round(forMs / 1000)}${part}`;
}

export interface LinkCheck {
  /** The tab's address, its fragment included. */
  url: string;
  /** The port of the relay this extension is linked to; undefined before the relay said it. */
  port: number | undefined;
  /** The tab is an agent's, or an agent's page opened it. */
  agentTab: boolean;
  /** A debugger is attached to the tab (an agent's, or DevTools). */
  attached: boolean;
  /** The meeting point the person saved, as the relay said it; undefined takes no remote link. */
  meetingPoint?: string | undefined;
}

/** A link the extension takes: a local one of its relay, or a remote one (`remote` set, with its sites part as it
 * stands when it has one). */
export interface OpenedLink {
  id: string;
  code: string;
  remote?: { agent: string; forMs: number; host: string; sites?: string };
}

/** The link's id and code when the tab shows a pairing link of this extension's relay, or a remote link of the person's
 * own meeting point, in a tab of the person that no debugger drives; else undefined, and the extension does nothing. */
export function pairingLinkIn({ url, port, agentTab, attached, meetingPoint }: LinkCheck): OpenedLink | undefined {
  if (port === undefined || agentTab || attached) return undefined;
  const [, linkPort, id, code] = LINK.exec(url) ?? [];
  if (id !== undefined && code !== undefined) return Number(linkPort) === port ? { id, code } : undefined;
  const [, host, remoteId, fragment] = REMOTE.exec(url) ?? [];
  if (meetingPoint === undefined || host?.toLowerCase() !== meetingPoint) return undefined;
  const parts = fragment === undefined ? undefined : remoteFragment(fragment);
  if (remoteId === undefined || parts === undefined) return undefined;
  const { agent, forMs, sites } = parts;
  return {
    id: remoteId,
    code: parts.code,
    remote: { agent, forMs, host: meetingPoint, ...(sites === undefined ? {} : { sites }) },
  };
}

/** The menu id of a pairing's End item. */
export const END_ITEM = 'tabrika-end:';

/** Chrome's limit on items at the top of an icon's menu (contextMenus.ACTION_MENU_TOP_LEVEL_LIMIT). */
const TOP_LEVEL_LIMIT = 6;

export interface MenuItem {
  id: string;
  title: string;
  parentId?: string;
  /** False: shown greyed, and does nothing. */
  enabled?: false;
}

/** The menu id of the item that opens Chrome's settings for Tabrika, shown while it lacks site access On all sites. */
export const ACCESS_ITEM = 'tabrika-access';
/** The menu id of the greyed item shown while no agent is paired. */
export const EMPTY_ITEM = 'tabrika-none';

/** What the icon's menu says besides the pairings and the local agents: each pairing's open tabs, by pairing id, and
 * whether the extension lacks site access On all sites (0.11.0). */
export interface MenuState {
  tabs?: Readonly<Record<string, number>>;
  noAccess?: boolean;
}

/** The icon menu's items: one End per pairing, soonest end first; past Chrome's limit they go under one parent item. */
export function endItems(list: readonly PairingItem[], now = new Date(), tabs: MenuState['tabs'] = {}): MenuItem[] {
  const items = flatEnds(list, now, tabs);
  if (items.length <= TOP_LEVEL_LIMIT) return items;
  const parentId = `${END_ITEM}all`;
  return [{ id: parentId, title: "End an agent's access" }, ...items.map((item) => ({ ...item, parentId }))];
}

/** The menu id of a local agent's Forget item. */
export const FORGET_ITEM = 'tabrika-forget:';
/** The menu id of the parent of the Forget items, past Chrome's limit: no agent's Forget item has it. */
const FORGET_PARENT = 'tabrika-forget-all';

/** The local agent names the person allowed in this profile, each with whether it may see every tab (`tabs=all`). */
export type LocalAgents = Record<string, { all: boolean }>;

const AGENT_NAME = /^[A-Za-z0-9_-]{1,64}$/;
/** Names an object already answers to: never an agent's (the relay refuses them too). */
const RESERVED = new Set(['__proto__', 'constructor', 'prototype', 'hasOwnProperty', 'toString', 'valueOf']);

/** Whether a name is one an agent may have. */
export const isAgentName = (name: string): boolean => AGENT_NAME.test(name) && !RESERVED.has(name);

/** The local agents kept in storage, each name and flag checked; anything else is dropped. */
export function localAgentsIn(stored: unknown): LocalAgents {
  const kept: LocalAgents = {};
  if (typeof stored !== 'object' || stored === null) return kept;
  for (const [agent, value] of Object.entries(stored)) {
    if (!isAgentName(agent) || typeof value !== 'object' || value === null) continue;
    kept[agent] = { all: (value as { all?: unknown }).all === true };
  }
  return kept;
}

/** Whether the person allowed this local agent name already, with every tab when `all` asks for it. */
export function localAllowed(local: LocalAgents, agent: string, all: boolean): boolean {
  const kept = Object.hasOwn(local, agent) ? local[agent] : undefined;
  return kept !== undefined && (!all || kept.all);
}

/** The icon menu's items: the site access item while the extension lacks it, one End per pairing, soonest end first,
 * or a greyed "No agent is paired", then one Forget per local agent the person allowed, by name. Past Chrome's limit of
 * 6 at the top, a kind goes under one parent item. */
export function menuItems(
  list: readonly PairingItem[],
  local: LocalAgents,
  now = new Date(),
  state: MenuState = {},
): MenuItem[] {
  const fixed: MenuItem[] = [
    ...(state.noAccess === true
      ? [{ id: ACCESS_ITEM, title: 'Tabrika needs site access On all sites: open its settings' }]
      : []),
    ...(list.length === 0 ? [{ id: EMPTY_ITEM, title: 'No agent is paired', enabled: false as const }] : []),
  ];
  return [...fixed, ...pairingItems(list, local, now, state.tabs ?? {}, TOP_LEVEL_LIMIT - fixed.length)];
}

/** The End and Forget items within `limit` at the top. */
function pairingItems(
  list: readonly PairingItem[],
  local: LocalAgents,
  now: Date,
  tabs: Readonly<Record<string, number>>,
  limit: number,
): MenuItem[] {
  const ends = flatEnds(list, now, tabs);
  const forgets = Object.keys(local)
    .sort()
    .map((agent) => ({
      id: `${FORGET_ITEM}${agent}`,
      title: `Forget ${agent}${local[agent]?.all ? ' (all tabs)' : ''}: it asks again before it uses this browser`,
    }));
  const under = (items: MenuItem[], parentId: string, title: string): MenuItem[] =>
    items.length === 0 ? [] : [{ id: parentId, title }, ...items.map((item) => ({ ...item, parentId }))];
  const endParent = (): MenuItem[] => under(ends, `${END_ITEM}all`, "End an agent's access");
  const forgetParent = (): MenuItem[] => under(forgets, FORGET_PARENT, 'Forget an agent on this computer');
  if (ends.length + forgets.length <= limit) return [...ends, ...forgets];
  if (forgets.length === 0) return endParent();
  if (ends.length + 1 <= limit) return [...ends, ...forgetParent()];
  if (forgets.length + 1 <= limit) return [...endParent(), ...forgets];
  return [...endParent(), ...forgetParent()];
}

/** The End items, soonest end first, none under a parent: "End my-agent: crm.example.com (read), mail.example.com
 * (write) · until 10:45 · closes 2 tabs", each host whole, never cut, since a cut would hide which subdomain a site
 * covers (Chrome's menu shortens a long item by itself). */
function flatEnds(list: readonly PairingItem[], now: Date, tabs: Readonly<Record<string, number>>): MenuItem[] {
  return [...list]
    .sort((a, b) => a.until.localeCompare(b.until))
    .map(({ id, agent, until, sites }) => {
      const count = Object.hasOwn(tabs, id) ? (tabs[id] ?? 0) : 0;
      const named =
        sites === undefined || sites.length === 0
          ? ''
          : `: ${[...sites]
              .sort(byHost)
              .map(({ host, write }) => `${host} (${write ? 'write' : 'read'})`)
              .join(', ')}`;
      return {
        id: `${END_ITEM}${id}`,
        title: `End ${agent}${named} · until ${whenText(until, now)} · closes ${count} tab${count === 1 ? '' : 's'}`,
      };
    });
}

/** The local agent of a clicked Forget item, or undefined for any other item. */
export function forgotBy(menuItemId: string | number): string | undefined {
  const id = String(menuItemId);
  if (!id.startsWith(FORGET_ITEM)) return undefined;
  const agent = id.slice(FORGET_ITEM.length);
  return isAgentName(agent) ? agent : undefined;
}

/** What Allow gives a paired agent, as the consent page says it: never a product's name, whatever the browser and the
 * length. */
export function askText(agent: string, until: string | undefined, now = new Date()): string {
  const end = until === undefined ? 'its end' : whenText(until, now);
  return (
    `If you allow it, ${agent} can do in this profile what you can, on every site you are signed in to, until ${end}. ` +
    'What it does shows as yours. It works in background tabs, in the 🪟 group, and its tabs close when its access ends.'
  );
}

/** Whether the consent page, sending the person's click, keeps saying so when it hears a state of its tab: only while
 * the state is the one the page showed at the click (`sentFrom`), which the click has not moved on yet. Any other state,
 * the next step (`connecting` or `check` after Allow) or how it ended, shows at once. The page runs it through
 * `pageState`. */
export function keepsSending(sentFrom: string | undefined, next: string): boolean {
  return sentFrom !== undefined && next === sentFrom;
}

/** The pairing id of a clicked End item, or undefined for any other item. */
export function endedBy(menuItemId: string | number): string | undefined {
  const id = String(menuItemId);
  if (!id.startsWith(END_ITEM)) return undefined;
  const pairing = id.slice(END_ITEM.length);
  return /^[A-Za-z0-9_-]{22}$/.test(pairing) ? pairing : undefined;
}

/** A time in the computer's own clock and words: "18:30" today, "Fri 18:30" on another day. */
export function whenText(iso: string, now = new Date()): string {
  const when = new Date(iso);
  if (Number.isNaN(when.getTime())) return iso;
  const time = when.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false });
  return when.toDateString() === now.toDateString()
    ? time
    : `${when.toLocaleDateString([], { weekday: 'short' })} ${time}`;
}

/** A new install id: 128 random bits, base64url (22 characters). */
export function newInstallId(random: (bytes: Uint8Array<ArrayBuffer>) => Uint8Array<ArrayBuffer>): string {
  const bytes = random(new Uint8Array(16));
  let text = '';
  for (const byte of bytes) text += String.fromCharCode(byte);
  return btoa(text).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

// ---- the grant page ------------------------------------------------------------------------------------------------
// The consent page of a link that names its sites (0.11.0): the sites as the agent asked, each ticked, a Write site
// with a menu that lowers it to Read, and a menu of lengths. Whatever the person picks, the page sends the same or
// fewer sites with the same or less access, and a length from the menu; the relay checks it again.

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
/** The lengths on the page's menu; the agent's own is added when it is none of these. */
export const LENGTHS_MS: readonly number[] = [15 * MINUTE, HOUR, 8 * HOUR, DAY, 7 * DAY];
/** The length an agent asks when it names none. */
const ASKED_DEFAULT_MS = HOUR;

/** Sites in host order (code point order, the same on every computer). */
const byHost = (a: { host: string }, b: { host: string }): number => (a.host < b.host ? -1 : a.host > b.host ? 1 : 0);

/** What Read and Write give, in the page's words. */
export const READ_WORDS = 'Opens and reads pages; forms and saves are blocked';
export const WRITE_WORDS = 'Also sends forms and saves changes';

/** What the agent asked: its sites, and the length it asked (`askedForMs`, none from an older relay). */
export interface GrantAsk {
  sites: readonly Site[];
  askedForMs?: number | undefined;
}

/** The person's pick for one asked site: ticked or not, and Write or Read. */
export interface SiteChoice {
  host: string;
  kept: boolean;
  write: boolean;
}

/** The person's picks on the page: one per asked site, and the length picked from the menu. */
export interface GrantChoice {
  sites: SiteChoice[];
  forMs: number;
}

/** A length on the page's menu. `text` says it, with "(asked)" on the agent's own. */
export interface LengthOption {
  ms: number;
  text: string;
  asked: boolean;
}

const validLength = (ms: unknown): ms is number =>
  typeof ms === 'number' && Number.isInteger(ms) && ms >= MINUTE && ms <= 7 * DAY;

/** The length the agent asked, or the default an agent asks when it names none. */
const askedLength = (ask: GrantAsk): number => (validLength(ask.askedForMs) ? ask.askedForMs : ASKED_DEFAULT_MS);

/** A length in words: "15 minutes", "1 hour", "2 days"; an odd one in the largest unit it divides into. */
export function lengthText(ms: number): string {
  const count = (n: number, unit: string): string => `${n} ${unit}${n === 1 ? '' : 's'}`;
  if (ms % DAY === 0) return count(ms / DAY, 'day');
  if (ms % HOUR === 0) return count(ms / HOUR, 'hour');
  if (ms % MINUTE === 0) return count(ms / MINUTE, 'minute');
  return count(Math.round(ms / 1000), 'second');
}

/** The page's menu of lengths, shortest first: the five lengths and the agent's own, which is marked asked. */
export function lengthMenu(askedForMs: number | undefined): LengthOption[] {
  const asked = validLength(askedForMs) ? askedForMs : undefined;
  const lengths = [...new Set([...LENGTHS_MS, ...(asked === undefined ? [] : [asked])])].sort((a, b) => a - b);
  return lengths.map((ms) => ({ ms, text: `${lengthText(ms)}${ms === asked ? ' (asked)' : ''}`, asked: ms === asked }));
}

/** The page's first picks: every site ticked with the access asked, and the agent's length. */
export function firstChoice(ask: GrantAsk): GrantChoice {
  return {
    sites: [...ask.sites].sort(byHost).map(({ host, write }) => ({ host, kept: true, write })),
    forMs: askedLength(ask),
  };
}

/** What Allow sends for the person's picks: the ticked sites the agent asked, Write only where it asked Write, and a
 * length on the menu; undefined (Allow off) when no site is ticked or the length is not on the menu. A site the agent
 * did not ask is never in it. */
export function narrow(ask: GrantAsk, choice: GrantChoice): PairGrant | undefined {
  if (!lengthMenu(ask.askedForMs).some(({ ms }) => ms === choice.forMs)) return undefined;
  const sites: Site[] = [];
  for (const asked of [...ask.sites].sort(byHost)) {
    if (sites.some(({ host }) => host === asked.host)) continue;
    const picked = choice.sites.find(({ host }) => host === asked.host);
    if (picked?.kept !== true) continue;
    sites.push({ host: asked.host, write: asked.write && picked.write === true });
  }
  return sites.length === 0 ? undefined : { sites, forMs: choice.forMs };
}

/** What the background forwards of the grant a page sent: the grant itself, only when each of its sites was asked,
 * once, with Write only where asked Write, and its length is on the menu; else undefined, and nothing is sent. */
export function grantFrom(ask: GrantAsk, sent: unknown): PairGrant | undefined {
  if (typeof sent !== 'object' || sent === null) return undefined;
  const { sites, forMs } = sent as { sites?: unknown; forMs?: unknown };
  if (!Array.isArray(sites) || typeof forMs !== 'number') return undefined;
  const picked: SiteChoice[] = [];
  for (const site of sites as unknown[]) {
    if (typeof site !== 'object' || site === null) return undefined;
    const { host, write } = site as { host?: unknown; write?: unknown };
    if (typeof host !== 'string' || typeof write !== 'boolean') return undefined;
    if (picked.some((each) => each.host === host)) return undefined;
    picked.push({ host, kept: true, write });
  }
  const grant = narrow(ask, { sites: picked, forMs });
  if (grant === undefined || grant.sites.length !== picked.length) return undefined;
  const same = grant.sites.every(({ host, write }) => picked.find((each) => each.host === host)?.write === write);
  return same ? grant : undefined;
}

/** What the person changed from the agent's ask, said once anything changed: "You changed the agent's ask: 1 site
 * removed, 1 lowered to Read, 15 minutes instead of 1 hour"; undefined while the picks are the ask. */
export function changeText(ask: GrantAsk, choice: GrantChoice): string | undefined {
  let removed = 0;
  let lowered = 0;
  for (const asked of ask.sites) {
    const picked = choice.sites.find(({ host }) => host === asked.host);
    if (picked?.kept !== true) removed += 1;
    else if (asked.write && !picked.write) lowered += 1;
  }
  const changes: string[] = [];
  if (removed > 0) changes.push(`${removed} site${removed === 1 ? '' : 's'} removed`);
  if (lowered > 0) changes.push(`${lowered} lowered to Read`);
  const asked = askedLength(ask);
  if (choice.forMs !== asked) changes.push(`${lengthText(choice.forMs)} instead of ${lengthText(asked)}`);
  return changes.length === 0 ? undefined : `You changed the agent's ask: ${changes.join(', ')}`;
}

/** Sites in words: "crm.example.com (read) and mail.example.com (write)". */
export function sitesWords(sites: readonly Site[]): string {
  const each = [...sites].sort(byHost).map(({ host, write }) => `${host} (${write ? 'write' : 'read'})`);
  return each.length <= 1 ? (each[0] ?? '') : `${each.slice(0, -1).join(', ')} and ${each.at(-1)}`;
}

/** What the consent page shows: a state the relay or the extension sent for its tab, or one of the page's own
 * (`loading` before the first, `sending` while an answer is on its way, `relay-down` when nothing answers). */
export type PageShown = PairPrompt['state'] | 'loading' | 'sending' | 'relay-down';

/** The consent page's state. */
export interface PageModel {
  shown: PageShown;
  /** What the extension last said for the page's tab. */
  prompt?: PairPrompt | undefined;
  /** The person's picks, on a link that names its sites. */
  choice?: GrantChoice | undefined;
  /** While `sending`: the state the answer was sent from, which the page leaves once the relay moves on. */
  from?: PageShown | undefined;
}

/** The page before the extension said anything. */
export const PAGE_START: PageModel = { shown: 'loading' };

/** The states the relay moves on no more: the page stops reading. */
export const PAGE_FINAL: readonly PageShown[] = [
  'allowed',
  'refused',
  'used',
  'expired',
  'unknown',
  'mismatch',
  'stopped',
  'restarted',
  'answer-refused',
  'no-sites',
  'no-access',
];
/** The states with Allow and Refuse (Same number and Different for the number check). */
const ASKING: readonly PageShown[] = ['ask', 'check', 'local', 'local-all'];
/** The states with Cancel: a remote link allowed, waiting for its agent or for the number check. */
const CANCELLING: readonly PageShown[] = ['connecting', 'check', 'meeting-point-down'];

const namesSites = (prompt: PairPrompt | undefined): prompt is PairPrompt & { sites: Site[] } =>
  Array.isArray(prompt?.sites) && prompt.sites.length > 0;

const askOf = (prompt: PairPrompt & { sites: Site[] }): GrantAsk => ({
  sites: prompt.sites,
  askedForMs: prompt.askedForMs,
});

const sameAsk = (before: PairPrompt | undefined, now: PairPrompt): boolean =>
  before?.link === now.link &&
  before.askedForMs === now.askedForMs &&
  JSON.stringify(before.sites ?? []) === JSON.stringify(now.sites ?? []);

/** The page once the extension says `prompt` for its tab; `null`: the extension or the relay restarted and lost the
 * link, which the page says instead of waiting for good. The person's picks stay while the same ask is read again; an
 * answer on its way stays `sending` until the relay moves past the state it was sent from. */
export function pageState(prompt: PairPrompt | null, model: PageModel = PAGE_START): PageModel {
  if (prompt === null) {
    return model.prompt !== undefined && !PAGE_FINAL.includes(model.shown) ? { ...model, shown: 'restarted' } : model;
  }
  const choice =
    prompt.state === 'ask' && namesSites(prompt)
      ? sameAsk(model.prompt, prompt) && model.choice !== undefined
        ? model.choice
        : firstChoice(askOf(prompt))
      : model.choice;
  if (model.shown === 'sending' && keepsSending(model.from, prompt.state)) return { ...model, prompt, choice };
  return { shown: prompt.state, prompt, choice };
}

/** A change the person makes on the page. */
export type PageChange =
  | { kind: 'kept'; host: string; kept: boolean }
  | { kind: 'write'; host: string; write: boolean }
  | { kind: 'length'; forMs: number };

/** The page after the person ticks or unticks a site, lowers or raises it back (Write only on a site asked Write), or
 * picks a length on the menu; anything else changes nothing. */
export function choose(model: PageModel, change: PageChange): PageModel {
  const { prompt, choice } = model;
  if (model.shown !== 'ask' || choice === undefined || !namesSites(prompt)) return model;
  const ask = askOf(prompt);
  if (change.kind === 'length') {
    const { forMs } = change;
    const onMenu = lengthMenu(ask.askedForMs).some(({ ms }) => ms === forMs);
    return onMenu ? { ...model, choice: { ...choice, forMs } } : model;
  }
  const { host } = change;
  const asked = ask.sites.find((site) => site.host === host);
  if (asked === undefined || (change.kind === 'write' && !asked.write)) return model;
  const picked: Partial<SiteChoice> = change.kind === 'kept' ? { kept: change.kept } : { write: change.write };
  const sites = choice.sites.map((site) => (site.host === host ? { ...site, ...picked } : site));
  return { ...model, choice: { ...choice, sites } };
}

/** What the page sends the extension's background: the person's answer, number check or Cancel. */
export type PageMessage =
  | { kind: 'pairAnswer'; allow: boolean; grant?: PairGrant }
  | { kind: 'pairConfirm'; same: boolean }
  | { kind: 'pairCancel' };

/** The page after a click, and what it sends, if anything. */
export interface PageStep {
  model: PageModel;
  send?: PageMessage;
}

const sending = (model: PageModel, send: PageMessage): PageStep => ({
  model: { ...model, shown: 'sending', from: model.shown },
  send,
});

/** Allow (Same number in the number check): the answer goes once, with the sites and length kept on a link that names
 * its sites, and the page is `sending`, so a second click sends nothing; nothing while no site is ticked. */
export function onAllow(model: PageModel): PageStep {
  const { shown, prompt, choice } = model;
  if (shown === 'check') return sending(model, { kind: 'pairConfirm', same: true });
  if (shown === 'local' || shown === 'local-all') return sending(model, { kind: 'pairAnswer', allow: true });
  if (shown !== 'ask') return { model };
  if (!namesSites(prompt)) return sending(model, { kind: 'pairAnswer', allow: true });
  const grant = choice === undefined ? undefined : narrow(askOf(prompt), choice);
  return grant === undefined ? { model } : sending(model, { kind: 'pairAnswer', allow: true, grant });
}

/** Refuse (Different in the number check): the answer goes once. */
export function onRefuse(model: PageModel): PageStep {
  if (model.shown === 'check') return sending(model, { kind: 'pairConfirm', same: false });
  return ASKING.includes(model.shown) ? sending(model, { kind: 'pairAnswer', allow: false }) : { model };
}

/** Cancel, while a remote link waits for its agent or for the number check: it goes once. */
export function onCancel(model: PageModel): PageStep {
  return CANCELLING.includes(model.shown) ? sending(model, { kind: 'pairCancel' }) : { model };
}

/** One asked site as the page shows it. */
export interface SiteRow {
  host: string;
  kept: boolean;
  /** Write as picked; only a site asked Write (`askedWrite`) has the menu. */
  write: boolean;
  askedWrite: boolean;
  /** What its access gives, in words. */
  words: string;
}

/** Everything the page draws for its state. Absent buttons are hidden. */
export interface PageView {
  title: string;
  /** A paragraph under the title. */
  lead?: string;
  /** The reason Tabrika gives, as it gives it. */
  why?: string;
  /** The number to compare with the agent's. */
  number?: string;
  /** The sites, their access and the length, on a link that names its sites. */
  choice?: { sites: SiteRow[]; lengths: LengthOption[]; forMs: number; summary?: string };
  detail: string;
  /** Why Allow is off. */
  hint?: string;
  /** The answer is on its way. */
  status?: string;
  allow?: string;
  refuse?: string;
  cancel?: boolean;
  /** Allow does nothing: no site is ticked. */
  allowOff: boolean;
  /** Every choice and button is locked while the answer is on its way. */
  locked: boolean;
}

/** The browser and its profile, as the window shows them: a profile with no account is said so. */
export function profileText(browser: string | undefined): string {
  if (browser === undefined) return 'this browser';
  return browser.replace(/\(profile [0-9a-f]{4}\)$/, '(a profile with no account)');
}

/** The page's words and parts for its state. */
export function pageView(model: PageModel, now = new Date()): PageView {
  if (model.shown === 'sending') {
    const from = model.from;
    const base =
      from === undefined || from === 'sending'
        ? said('Sending your answer…', '')
        : pageView({ ...model, shown: from }, now);
    return { ...base, status: 'Sending your answer…', locked: true };
  }
  const prompt = model.prompt;
  const agent = prompt?.agent ?? 'The agent';
  const browser = profileText(prompt?.browser);
  const until = prompt?.until === undefined ? 'its end' : whenText(prompt.until, now);
  const host = prompt?.host;
  const local = prompt?.local === true;
  const asking = (view: PageView): PageView => ({ ...view, allow: 'Allow', refuse: 'Refuse' });
  switch (model.shown) {
    case 'loading':
      return said('Checking this link…', '');
    case 'ask':
      if (namesSites(prompt) && model.choice !== undefined) return siteAsk(prompt, model.choice);
      return asking({
        ...said(`Let ${agent} use ${browser}?`, olderAskDetail(agent, host)),
        lead: askText(agent, prompt?.until, now),
      });
    case 'connecting':
      return {
        ...said(
          `Waiting for ${agent}`,
          `It connects from its computer through ${host ?? 'the meeting point'}. Keep this tab open: next you ` +
            'compare a number with the one it shows. Nothing is shared yet. Cancel ends it.',
        ),
        cancel: true,
      };
    case 'check':
      return {
        ...said(
          `Does ${agent} show this number?`,
          `Ask ${agent} for its number, where you got the link, and compare every digit. Click Same number only if ` +
            'they all match. Nothing is shared until you do.',
        ),
        number: prompt?.check ?? '',
        allow: 'Same number',
        refuse: 'Different',
        cancel: true,
      };
    case 'mismatch':
      return said(
        'Not paired',
        'The numbers differed, so something may sit between you and the agent. Nothing was shared.',
      );
    case 'meeting-point-down':
      return {
        ...said(
          'The meeting point does not answer',
          `Tabrika cannot reach ${host ?? 'the meeting point'} and keeps trying. Nothing is shared. If it lasts, ask ` +
            'the agent for a new link later.',
        ),
        cancel: true,
      };
    case 'stopped':
      return said(
        `${agent} stopped. Nothing was shared.`,
        'It stopped connecting before the number check. You can close this tab.',
      );
    case 'restarted':
      return local
        ? said(
            'Tabrika restarted',
            `${agent} got nothing. It asks again when it next connects; you can close this tab.`,
          )
        : said(
            'Tabrika restarted. Ask the agent for a new link.',
            'This page lost its link when Tabrika restarted. Nothing more happens here; you can close this tab.',
          );
    case 'local':
      return asking(
        said(
          `A program on this computer wants to use your browser as ${agent}`,
          'Allow only if you started it yourself. Refuse, or closing this tab, gives it nothing; with no answer in 2 ' +
            'minutes it gets nothing either.',
        ),
      );
    case 'local-all':
      return asking(
        said(
          `A program on this computer wants to use your browser as ${agent}, and to see all your tabs, ` +
            'not only its own',
          'Allow only if you started it yourself and it needs your own tabs. Refuse, or closing this tab, gives it ' +
            'nothing; with no answer in 2 minutes it gets nothing either.',
        ),
      );
    case 'allowed':
      if (local) {
        return said(
          `${agent} can now use ${browser}`,
          `It asks nothing again. To have it ask again, right-click the Tabrika icon and choose Forget ${agent}. You ` +
            'can close this tab.',
        );
      }
      return namesSites(prompt)
        ? said(
            `${agent} can use ${sitesWords(prompt.sites)} until ${until}.`,
            'End it any time from the Tabrika icon: right-click it and choose End. You can close this tab.',
          )
        : said(
            `${agent} can now use ${browser}`,
            `Until ${until}. To end it sooner, right-click the Tabrika icon and choose End. You can close this tab.`,
          );
    case 'refused':
      return said(`Refused: ${agent} got nothing.`, 'You can close this tab.');
    case 'answer-refused':
      return {
        ...said('Tabrika did not take this answer', 'Nothing was paired. Ask the agent for a new link.'),
        ...(prompt?.why === undefined ? {} : { why: prompt.why }),
      };
    case 'used':
      return said(
        'This link was already answered',
        'A link works once. If you did not answer it, right-click the Tabrika icon and choose End, or run tabrika ' +
          'pairings in a terminal.',
      );
    case 'expired':
      return local
        ? said(
            'Not allowed',
            `Nobody answered in 2 minutes, so ${agent} got nothing. It asks again when it next connects.`,
          )
        : said('This link has ended. Ask the agent for a new link.', 'Nothing was paired. You can close this tab.');
    case 'unknown':
      return prompt?.why === undefined
        ? said('Tabrika does not know this link', 'It may be for another computer, or mistyped. Nothing was paired.')
        : { ...said("This link can't be used", 'Nothing was paired.'), why: prompt.why };
    case 'no-sites':
      return said(
        'This link does not say which sites the agent needs. Ask the agent for a new link.',
        'Nothing was paired. You can close this tab.',
      );
    case 'no-access':
      return {
        ...said('Tabrika needs site access On all sites', 'Nothing was paired. Open the link again once it is set.'),
        lead:
          "In Chrome's extension settings, open Tabrika and set Site access to On all sites. Or right-click the " +
          'Tabrika icon and choose "Tabrika needs site access On all sites".',
      };
    case 'relay-down':
      return said(
        'Tabrika does not answer',
        'Nothing was paired. Check that Tabrika runs (tabrika status in a terminal), then open the link again.',
      );
  }
}

/** The line under an ask that names no sites (an older agent's, while the relay still takes one). */
function olderAskDetail(agent: string, host: string | undefined): string {
  return host === undefined
    ? 'Nothing happens until you click Allow. Refuse, or closing this tab, gives it nothing.'
    : `${agent} works from another computer, through ${host}. After Allow you compare a number with the one ` +
        `${agent} shows, and nothing is shared until they match. Refuse, or closing this tab, gives it nothing.`;
}

/** A page with a title and a line under it, and no button. */
function said(title: string, detail: string): PageView {
  return { title, detail, allowOff: false, locked: false };
}

/** The ask of a link that names its sites: the sites with the person's picks, the length menu, and what changed. */
function siteAsk(prompt: PairPrompt & { sites: Site[] }, choice: GrantChoice): PageView {
  const ask = askOf(prompt);
  const agent = prompt.agent ?? 'The agent';
  const browser = profileText(prompt.browser);
  const sites = [...ask.sites].sort(byHost).map((asked): SiteRow => {
    const picked = choice.sites.find(({ host }) => host === asked.host);
    const write = asked.write && picked?.write === true;
    return {
      host: asked.host,
      kept: picked?.kept === true,
      write,
      askedWrite: asked.write,
      words: write ? WRITE_WORDS : READ_WORDS,
    };
  });
  const summary = changeText(ask, choice);
  const allowed = narrow(ask, choice) !== undefined;
  const detail =
    prompt.host === undefined
      ? `In ${browser}. It works in background tabs in the 🪟 group, which close when its pairing ends. Nothing ` +
        'happens until you click Allow; Refuse, or closing this tab, gives it nothing.'
      : `In ${browser}. ${agent} works from another computer, through ${prompt.host}. After Allow you compare a ` +
        `number with the one ${agent} shows, and nothing is shared until they match. Refuse, or closing this tab, ` +
        'gives it nothing.';
  return {
    title: `${agent} asks to use your sign-ins on these sites`,
    choice: {
      sites,
      lengths: lengthMenu(ask.askedForMs),
      forMs: choice.forMs,
      ...(summary === undefined ? {} : { summary }),
    },
    detail,
    ...(allowed ? {} : { hint: 'Tick at least one site, or Refuse' }),
    allow: 'Allow',
    refuse: 'Refuse',
    allowOff: !allowed,
    locked: false,
  };
}
