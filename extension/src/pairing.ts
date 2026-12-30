// Pairing links and the swap that keeps a meeting point's page from loading (0.13.0), the consent page's states, words
// and choices (a remote link's card, 0.12.0, the card before an agent's first change on a site, 0.13.0, and the check
// at Allow, 0.13.1, among them), the local agents and the tools in a folder (0.28.0) the person allowed, or every agent
// of this computer at once (0.30.0), and the End, Forget and check items of the icon's menu. No browser call here, so
// the tests run it in Node, and the consent page loads the built file as it is (page/pair-page.ts).
import type { Asker, KeyVerdict, OsCheck, PairGrant, PairingItem, PairPrompt, Site } from './protocol.ts';

/** A pairing link of a relay on this computer: `http://127.0.0.1:<port>/pair/<id>#<code>`. */
const LINK = /^http:\/\/(?:127\.0\.0\.1|localhost):(\d{1,5})\/pair\/([A-Za-z0-9_-]{22})#([A-Za-z0-9_-]{43})$/;

/** A remote link: `https://<hub>/pair/<id>#<code>.<agent>.<seconds>.<sites>`, the hub being a meeting point the person
 * deployed and saved (on the home page, or by `tabrika meeting-point`): Tabrika names none of its own. The agent's name,
 * the pairing's length and its sites (0.11.0) ride in the fragment, which no server sees, and are bound into the first
 * connection's key: a link edited to show another name, length or site never pairs. The fragment reads as its first
 * three dot-separated fields, and the rest as the sites, an IPv6 address among them in brackets (0.18.0); a link of the
 * older form has no sites part. */
const REMOTE = /^https:\/\/([A-Za-z0-9.-]+)\/pair\/([A-Za-z0-9_-]{22})(?:\?here=1)?#([^#]+)$/;
/** What "Allow from this device", the button of a hub's link page, adds to the link's address (0.22.0): broker/src/files.ts
 * serves its next page at this very query. It is the same link still, and a browser with Tabrika never needs that page. */
const HERE = '?here=1';
const FRAGMENT = /^([A-Za-z0-9_-]{43})\.([A-Za-z0-9_-]{1,64})\.(\d{2,6})(?:\.([A-Za-z0-9.:,_[\]-]{1,2100}))?$/;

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
  /** The hosts of the hubs the person saved, as the relay said them; none takes no remote link. */
  hubs?: readonly string[] | undefined;
}

/** A link the extension takes: a local one of its relay, or a remote one (`remote` set, with its sites part as it
 * stands when it has one). */
export interface OpenedLink {
  id: string;
  code: string;
  remote?: { agent: string; forMs: number; host: string; sites?: string };
}

/** The link's id and code when the tab shows a pairing link of this extension's relay, or a remote link of a
 * hub the person saved, in a tab of the person that no debugger drives; else undefined, and the extension does nothing. */
export function pairingLinkIn({ url, port, agentTab, attached, hubs = [] }: LinkCheck): OpenedLink | undefined {
  if (port === undefined || agentTab || attached) return undefined;
  const [, linkPort, id, code] = LINK.exec(url) ?? [];
  if (id !== undefined && code !== undefined) return Number(linkPort) === port ? { id, code } : undefined;
  const [, named, remoteId, fragment] = REMOTE.exec(url) ?? [];
  const host = hubs.find((each) => each === named?.toLowerCase());
  if (host === undefined) return undefined;
  const parts = fragment === undefined ? undefined : remoteFragment(fragment);
  if (remoteId === undefined || parts === undefined) return undefined;
  const { agent, forMs, sites } = parts;
  return {
    id: remoteId,
    code: parts.code,
    remote: { agent, forMs, host, ...(sites === undefined ? {} : { sites }) },
  };
}

/** The consent page's address in the extension's folder; the background passes its full address
 * (`chrome.runtime.getURL`). */
export const CONSENT_PAGE = '/page/pair.html';

/** A navigation, as `webNavigation.onBeforeNavigate` says it: its tab, its frame (0 for the tab's own page), the
 * address it goes to, its fragment included, and `prerender` for a page the browser loads ahead, unseen, in place of the
 * tab the person is on. */
export interface Navigation {
  tabId: number;
  frameId: number;
  url: string;
  documentLifecycle?: string | undefined;
}

/** Where a remote link's tab goes instead of its meeting point (0.13.0): the consent page (`page`), carrying the meeting
 * point, the link's path and its fragment as parameters, and the meeting point's address it stood for (`address`). */
export interface Swap {
  tabId: number;
  url: string;
  address: string;
}

/** A navigation of a tab's own page to `https://<a hub the person saved>/pair/…` (0.13.0), on or off in this profile,
 * seen before it starts (`webNavigation.onBeforeNavigate`): the tab goes to the consent page instead, so the hub's page
 * never commits and its script never runs; its server may still see the request. Nothing for a frame, a page loaded ahead
 * (its tab is the one the person is on), another path or host, an address with a port, a user, any query but `HERE`, or
 * no fragment: the swap after the page loaded stays the way for those, as before 0.13.0. The consent page is not
 * web-accessible, so no web page sends a tab there with parameters of its own; `swappedLink` reads them back and
 * `pairingLinkIn` checks them as it checks a link the tab loaded. */
export function meetingPointSwap(
  details: Navigation,
  hubs: readonly string[],
  page: string = CONSENT_PAGE,
): Swap | undefined {
  if (details.frameId !== 0 || details.documentLifecycle === 'prerender') return undefined;
  let parsed: URL;
  try {
    parsed = new URL(details.url);
  } catch {
    return undefined;
  }
  if (parsed.protocol !== 'https:' || !hubs.includes(parsed.hostname)) return undefined;
  if (parsed.port !== '' || parsed.username !== '' || parsed.password !== '') return undefined;
  if (!parsed.pathname.startsWith('/pair/') || parsed.hash.length < 2) return undefined;
  if (parsed.search !== '' && parsed.search !== HERE) return undefined;
  const params = new URLSearchParams({
    meetingPoint: parsed.hostname,
    path: parsed.pathname,
    fragment: parsed.hash.slice(1),
  });
  // the address as the tab would show it, which the swap after the load passes over (allow-tabs.ts)
  const address = `https://${parsed.hostname}${parsed.pathname}${parsed.search}`;
  return { tabId: details.tabId, url: `${page}?${params}`, address };
}

/** Whether a message comes from the consent page (`page`, its full address), with or without a query or a fragment.
 * Chrome keeps the address a page loaded with as the sender's, even after the page drops its query
 * (`history.replaceState`): a card the swap opened (`meetingPointSwap`) still names the link it carried. */
export function fromConsentPage(url: string | undefined, page: string = CONSENT_PAGE): boolean {
  return url !== undefined && url.split(/[?#]/)[0] === page;
}

/** Who sent a message, as `chrome.runtime.onMessage` says it. */
export interface MessageSender {
  id?: string | undefined;
  url?: string | undefined;
  /** The page's frame in its tab: 0 for the tab's own page. */
  frameId?: number | undefined;
  tab?: { id?: number | undefined } | undefined;
}

/** The tab a message from the extension's own consent page comes from; undefined, and the message is dropped, when it
 * comes from another extension (`extension` is this one's id), from no tab, from a frame, from any other page (a web
 * page's script), or from a tab an agent's debugger drives now (`driven`). Which tabs an agent owns or had is read from
 * storage, so each click checks those too before it counts (background.ts, `mayAnswerIn`). */
export function ownPageTab(
  sender: MessageSender,
  own: { extension: string; page: string; driven: ReadonlySet<number> },
): number | undefined {
  const tabId = sender.tab?.id;
  if (sender.id !== own.extension || tabId === undefined || (sender.frameId ?? 0) !== 0) return undefined;
  return fromConsentPage(sender.url, own.page) && !own.driven.has(tabId) ? tabId : undefined;
}

/** The remote link a consent page's address carries after the swap (`meetingPointSwap`), as the meeting point's address
 * it stood for; undefined for any other address, the consent page's own with no parameters included. */
export function swappedLink(url: string, page: string = CONSENT_PAGE): string | undefined {
  if (!url.startsWith(`${page}?`) || url.includes('#')) return undefined;
  const params = new URLSearchParams(url.slice(page.length + 1));
  const host = params.get('meetingPoint');
  const path = params.get('path');
  const fragment = params.get('fragment');
  if (host === null || path === null || fragment === null) return undefined;
  if (!/^[A-Za-z0-9.-]+$/.test(host) || !/^\/pair\/[^?#\s]*$/.test(path) || !/^[^#\s]+$/.test(fragment)) {
    return undefined;
  }
  return `https://${host}${path}#${fragment}`;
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
  /** A tick box (the check at Allow, 0.13.1), ticked when `checked`. */
  type?: 'checkbox';
  checked?: boolean;
}

/** The menu id of the item that opens Chrome's settings for Tabrika, shown while it lacks site access On all sites. */
export const ACCESS_ITEM = 'tabrika-access';
/** The menu id of the item that opens the home page in a tab (0.19.0). */
export const HOME_ITEM = 'tabrika-home';
/** The menu id of the greyed item shown while no agent is paired. */
export const EMPTY_ITEM = 'tabrika-none';

/** What the icon's menu says besides the pairings and the local agents: each pairing's open tabs, by pairing id,
 * whether the extension lacks site access On all sites (0.11.0), the known agents, each by its key's fingerprint and
 * the name the person saved it under (0.12.0), and the check at Allow as the relay last said it (0.13.1). `home`: the
 * item that opens the home page goes on top (0.19.0). `askers`: the tools and folders the person allowed (0.28.0);
 * `every`: they allowed every agent of this computer (0.30.0). */
export interface MenuState {
  home?: boolean;
  tabs?: Readonly<Record<string, number>>;
  noAccess?: boolean;
  known?: readonly { fingerprint: string; name: string }[];
  osCheck?: OsCheck;
  askers?: readonly Asker[];
  every?: boolean;
}

/** The menu id of the check at Allow's tick box (0.13.1). */
export const OS_CHECK_ITEM = 'tabrika-os-check';
/** Its words, which the consent page names when the computer cannot ask. */
export const OS_CHECK_TITLE = 'Ask Touch ID or Windows Hello at Allow';

/** The check at Allow's tick box: shown while the check is on, or while the computer can ask (never on a computer that
 * cannot, which Linux never can); ticked while on. */
export function osCheckItem(osCheck: OsCheck | undefined): MenuItem | undefined {
  if (osCheck === undefined || (osCheck.on !== true && osCheck.available !== true)) return undefined;
  return { id: OS_CHECK_ITEM, title: OS_CHECK_TITLE, type: 'checkbox', checked: osCheck.on === true };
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
/** The menu id of the Forget item of a tool in a folder (0.28.0): this, then its `askerId`. */
export const ASKER_ITEM = 'tabrika-forget-asker:';
/** The menu id of a known agent's Forget item (0.12.0): this, then its key's fingerprint. */
export const KNOWN_ITEM = 'tabrika-forget-key:';
/** What the menu and every page call the hub of this computer's own agents (0.31.0; hubs.ts, `LOCAL_HUB`). */
export const THIS_COMPUTER = 'This computer';
/** The menu id of the item that switches that hub off (0.30.0), there while it is on. */
export const EVERY_ITEM = 'tabrika-forget-every';
/** Its words, which the consent page names once the person switched it on there. */
const EVERY_BACK = `Switch off ${THIS_COMPUTER}: each agent asks first`;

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

// ---- a tool in a folder (0.28.0) -------------------------------------------------------------------------------------

/** The tools the command tells apart (src/cli/asker.ts). Any other word is no tool: the person is asked by name. */
export const TOOLS = ['Claude Code', 'Codex'] as const;
export type Tool = (typeof TOOLS)[number];

/** The longest path of a folder, a Mac's own limit: a longer one is asked by name. */
const FOLDER_MAX = 1024;
/** A whole path: a Mac's, a Windows drive's, or a shared folder's. */
const WHOLE_PATH = /^(?:\/|[A-Za-z]:\\|\\\\)/;
/** What stands for bytes that are no text, and what ends a path: two folders with either could read as one. */
const NO_PATH = /[\0\ufffd\p{Cs}]/u;

/** The asker a program or the storage gives, its two parts checked and nothing else kept; undefined for anything else,
 * which is then asked by name. */
export function askerIn(given: unknown): Asker | undefined {
  if (typeof given !== 'object' || given === null) return undefined;
  const { tool, folder } = given as { tool?: unknown; folder?: unknown };
  if (typeof tool !== 'string' || !(TOOLS as readonly string[]).includes(tool)) return undefined;
  if (typeof folder !== 'string' || folder.length > FOLDER_MAX) return undefined;
  return WHOLE_PATH.test(folder) && !NO_PATH.test(folder) ? { tool, folder } : undefined;
}

/** One text for each asker, which no other has, and no agent's name. */
export const askerId = ({ tool, folder }: Asker): string => JSON.stringify([tool, folder]);
export const sameAsker = (a: Asker | undefined, b: Asker | undefined): boolean =>
  a === undefined || b === undefined ? a === b : askerId(a) === askerId(b);

/** The askers kept in storage, the one used last at the end; anything else is dropped, and so is one kept twice. */
export function askersIn(stored: unknown): Asker[] {
  if (!Array.isArray(stored)) return [];
  const kept = (stored as unknown[]).flatMap((each) => askerIn(each) ?? []);
  return kept.filter((each, at) => kept.findIndex((other) => sameAsker(other, each)) === at);
}

/** What a path may hold that no page shows as it is: control characters, direction marks, characters with no shape of
 * their own, and spaces other than the plain one; and a plain one beside another, or at a name's end. */
const HIDDEN =
  /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}\u2800]|[^\S ]| (?=[ /\\]|$)|(?<=[ /\\]) /gu;

/** A path as a page or a terminal shows it: whole, with what it could hide written as its code, so that no folder reads
 * as another. */
export const shownPath = (folder: string): string =>
  folder.replace(HIDDEN, (one) => `[U+${(one.codePointAt(0) ?? 0).toString(16).toUpperCase().padStart(4, '0')}]`);

const partsOf = (shown: string): { parts: string[]; mark: string } => {
  const mark = shown.startsWith('/') ? '/' : '\\';
  return { parts: shown.split(mark), mark };
};

/** A folder's own name, the last of its path. */
export function folderName(folder: string): string {
  const shown = shownPath(folder);
  return partsOf(shown).parts.at(-1) || shown;
}

/** A path within `max` characters, for a list: its first folder, then as many of its last ones as fit, the very last
 * always whole. */
export function shortPath(folder: string, max: number): string {
  const shown = shownPath(folder);
  if (shown.length <= max) return shown;
  const { parts, mark } = partsOf(shown);
  const head = parts.slice(0, parts[0] === '' ? (parts[1] === '' ? 3 : 2) : 1);
  let tail = parts.at(-1) ?? '';
  const short = (): string => [...head, '…', tail].join(mark);
  if (short().length > max) return `…${mark}${tail}`;
  for (const part of parts.slice(head.length, -1).reverse()) {
    const before = tail;
    tail = `${part}${mark}${tail}`;
    if (short().length <= max) continue;
    tail = before;
    break;
  }
  return short();
}

/** An asker in a few words: "Claude Code in my-project". */
export const askerName = ({ tool, folder }: Asker): string => `${tool} in ${folderName(folder)}`;

/** The icon menu's items: the home page's (0.19.0), the site access item while the extension lacks it, one End per
 * pairing, soonest end first, or a greyed "No agent is paired", then the one that switches This computer off while it
 * is on (0.30.0), one Forget per tool and folder they allowed (0.28.0), one per local agent they allowed, by name, and
 * one per known agent, by name (0.12.0), and last the check at Allow's tick box while it shows (0.13.1). Past Chrome's
 * limit of 6 at the top, a kind goes under one parent item. */
export function menuItems(
  list: readonly PairingItem[],
  local: LocalAgents,
  now = new Date(),
  state: MenuState = {},
): MenuItem[] {
  const fixed: MenuItem[] = [
    ...(state.home === true ? [{ id: HOME_ITEM, title: 'Open Tabrika' }] : []),
    ...(state.noAccess === true
      ? [{ id: ACCESS_ITEM, title: 'Tabrika needs site access On all sites: open its settings' }]
      : []),
    ...(list.length === 0 ? [{ id: EMPTY_ITEM, title: 'No agent is paired', enabled: false as const }] : []),
  ];
  const check = osCheckItem(state.osCheck);
  const left = TOP_LEVEL_LIMIT - fixed.length - (check === undefined ? 0 : 1);
  const every = state.every === true;
  const here = [...(every ? [{ id: EVERY_ITEM, title: EVERY_BACK }] : []), ...askerItems(state.askers ?? [], every)];
  return [
    ...fixed,
    ...pairingItems(list, here, local, state.known ?? [], now, state.tabs ?? {}, left),
    ...(check === undefined ? [] : [check]),
  ];
}

/** The End and Forget items within `limit` at the top. */
function pairingItems(
  list: readonly PairingItem[],
  here: readonly MenuItem[],
  local: LocalAgents,
  known: readonly { fingerprint: string; name: string }[],
  now: Date,
  tabs: Readonly<Record<string, number>>,
  limit: number,
): MenuItem[] {
  const ends = flatEnds(list, now, tabs);
  const forgets = [
    ...here,
    ...Object.keys(local)
      .sort()
      .map((agent) => ({
        id: `${FORGET_ITEM}${agent}`,
        title: `Forget ${agent}${local[agent]?.all ? ' (all tabs)' : ''}: it asks again before it uses this browser`,
      })),
    ...[...known]
      .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
      .map(({ fingerprint, name }) => ({
        id: `${KNOWN_ITEM}${fingerprint}`,
        title: `Forget ${name} (ends its access now)`,
      })),
  ];
  const under = (items: MenuItem[], parentId: string, title: string): MenuItem[] =>
    items.length === 0 ? [] : [{ id: parentId, title }, ...items.map((item) => ({ ...item, parentId }))];
  const endParent = (): MenuItem[] => under(ends, `${END_ITEM}all`, "End an agent's access");
  const forgetTitle = known.length === 0 ? 'Forget an agent on this computer' : 'Forget an agent';
  const forgetParent = (): MenuItem[] => under(forgets, FORGET_PARENT, forgetTitle);
  if (ends.length + forgets.length <= limit) return [...ends, ...forgets];
  if (forgets.length === 0) return endParent();
  if (ends.length + 1 <= limit) return [...ends, ...forgetParent()];
  if (forgets.length + 1 <= limit) return [...endParent(), ...forgets];
  return [...endParent(), ...forgetParent()];
}

/** The Forget items of the tools and folders the person allowed (0.28.0), by name, the whole path beside a name two of
 * them have. One forgotten while they allow every agent of this computer (`every`) does not ask again until they do not. */
function askerItems(askers: readonly Asker[], every: boolean): MenuItem[] {
  const names = askers.map(askerName);
  return askers
    .map((asker, at) => {
      const name = names[at] ?? '';
      const twice = names.filter((each) => each === name).length > 1;
      return { id: `${ASKER_ITEM}${askerId(asker)}`, name: twice ? `${name} (${shownPath(asker.folder)})` : name };
    })
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    .map(({ id, name }) => ({
      id,
      title: `Forget ${name}${every ? '' : ': it asks again before it uses this browser'}`,
    }));
}

/** The End items, soonest end first, none under a parent: "End my-agent: crm.example.com (read), mail.example.com
 * (change) · until 10:45 · closes 2 tabs", each host whole, never cut, since a cut would hide which subdomain a site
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
              .map(({ host, write }) => `${host} (${write ? 'change' : 'read'})`)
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

/** The `askerId` of a clicked Forget item of a tool in a folder (0.28.0), or undefined for any other item. */
export function forgotAsker(menuItemId: string | number): string | undefined {
  const id = String(menuItemId);
  return id.startsWith(ASKER_ITEM) ? id.slice(ASKER_ITEM.length) : undefined;
}

/** The fingerprint of a clicked known agent's Forget item (0.12.0), or undefined for any other item. */
export function forgotKey(menuItemId: string | number): string | undefined {
  const id = String(menuItemId);
  if (!id.startsWith(KNOWN_ITEM)) return undefined;
  const fingerprint = id.slice(KNOWN_ITEM.length);
  return /^[A-Za-z0-9_-]{43}$/.test(fingerprint) ? fingerprint : undefined;
}

/** What Allow gives a paired agent, as the consent page says it: never a product's name, whatever the browser and the
 * length. */
export function askText(agent: string, until: string | undefined, now = new Date()): string {
  const end = until === undefined ? 'its end' : whenText(until, now);
  return (
    `If you allow it, ${agent} can do in this profile what you can, on every site you are signed in to, until ${end}. ` +
    'What it does shows as yours. It works in background tabs, in a collapsed tab group, and its tabs close when its access ends.'
  );
}

/** Whether the consent page, sending the person's click, keeps saying so when it hears a state of its tab: only while
 * the state is the one the page showed at the click (`sentFrom`), which the click has not moved on yet. Any other state,
 * the next step (a card that moved on) or how it ended, shows at once. The page runs it through `pageState`. */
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
// The consent page of a link that names its sites (0.11.0): the sites as the agent asked, each with one pick (Off, Read,
// or Change on a site asked Write), and a menu of lengths. Whatever the person picks, the page sends the same or fewer
// sites with the same or less access, and a length from the menu; the relay checks it again. Under each site set to
// Change, a tick, off at first, skips the second question at the agent's first change there (0.19.0).

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
/** The lengths on the page's menu; the agent's own is added when it is none of these. */
export const LENGTHS_MS: readonly number[] = [15 * MINUTE, HOUR, 8 * HOUR, DAY, 7 * DAY];
/** The length an agent asks when it names none. */
const ASKED_DEFAULT_MS = HOUR;

/** Sites in host order (code point order, the same on every computer). */
const byHost = (a: { host: string }, b: { host: string }): number => (a.host < b.host ? -1 : a.host > b.host ? 1 : 0);

/** What Read and Change give, in the page's words. Write is Change in everything the person sees. */
export const READ_WORDS = 'With Read, it opens and reads pages: forms and saves are blocked.';
export const CHANGE_WORDS = "With Change, it can act as you there and read the site's sign-in cookies.";
/** What the row of a site on this computer or a private network says (0.18.0). */
export const OWN_NETWORK_WORDS = 'It is on this computer or your own network.';
/** The tick under a site set to Change (0.19.0), before the site's name. */
export const SKIP_WORDS = 'Skip the second question at its first change on';

/** The hosts of this computer or a private network, by the name alone, as the browser's rules read them (grant-rules.ts
 * `LOCAL_ADDRESSES`): a name with no dot, one under a local suffix, a private IPv4 or IPv6 address. */
const OWN_NETWORK = new RegExp(
  `^(?:${[
    '[^.[]+',
    '(?:.+\\.)?(?:localhost|local|lan|internal|home\\.arpa|localhost\\.localdomain)',
    '(?:0|10|127)\\.[0-9.]+|192\\.168\\.[0-9.]+|172\\.(?:1[6-9]|2[0-9]|3[01])\\.[0-9.]+|169\\.254\\.[0-9.]+',
    '100\\.(?:6[4-9]|[7-9][0-9]|1[01][0-9]|12[0-7])\\.[0-9.]+',
    '\\[(?:::1?|::ffff:[0-9a-f:.]+|f[cd][0-9a-f]{2}:[0-9a-f:.]*|fe[89ab][0-9a-f]:[0-9a-f:.]*)\\]',
  ].join('|')})$`,
);
export const onOwnNetwork = (host: string): boolean => OWN_NETWORK.test(host);

/** What the agent asked: its sites, and the length it asked (`askedForMs`, none from an older relay); and whether the
 * relay takes the tick that skips the second question (`writeNow`, 0.19.0: never from an older relay). */
export interface GrantAsk {
  sites: readonly Site[];
  askedForMs?: number | undefined;
  writeNow?: boolean | undefined;
}

/** The person's pick for one asked site: kept or not, and Write or Read; `writeNow` (0.19.0) once its tick skips the
 * second question. */
export interface SiteChoice {
  host: string;
  kept: boolean;
  write: boolean;
  writeNow?: boolean;
}

/** One asked site's pick, as the page offers it. */
export type SiteAccess = 'off' | 'read' | 'change';

const accessOf = (choice: SiteChoice | undefined): SiteAccess =>
  choice?.kept !== true ? 'off' : choice.write ? 'change' : 'read';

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

export const validLength = (ms: unknown): ms is number =>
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

/** The page's first picks: every site with the access asked and no tick, and the agent's length. */
export function firstChoice(ask: GrantAsk): GrantChoice {
  return {
    sites: [...ask.sites].sort(byHost).map(({ host, write }) => ({ host, kept: true, write })),
    forMs: askedLength(ask),
  };
}

/** What Allow sends for the person's picks: the kept sites the agent asked, Write only where it asked Write, and a
 * length on the menu; undefined (Allow off) when no site is kept or the length is not on the menu. A site the agent
 * did not ask is never in it. The sites ticked to skip the second question go in `writeNow` (0.19.0), only those kept
 * at Write, and only when the relay offered the tick. */
export function narrow(ask: GrantAsk, choice: GrantChoice): PairGrant | undefined {
  if (!lengthMenu(ask.askedForMs).some(({ ms }) => ms === choice.forMs)) return undefined;
  const sites: Site[] = [];
  const writeNow: string[] = [];
  for (const asked of [...ask.sites].sort(byHost)) {
    if (sites.some(({ host }) => host === asked.host)) continue;
    const picked = choice.sites.find(({ host }) => host === asked.host);
    if (picked?.kept !== true) continue;
    const write = asked.write && picked.write === true;
    sites.push({ host: asked.host, write });
    if (write && ask.writeNow === true && picked.writeNow === true) writeNow.push(asked.host);
  }
  if (sites.length === 0) return undefined;
  return { sites, forMs: choice.forMs, ...(writeNow.length === 0 ? {} : { writeNow }) };
}

/** What the background forwards of the grant a page sent: the grant itself, only when each of its sites was asked,
 * once, with Write only where asked Write, its length is on the menu, and each site ticked to skip the second question
 * is one it keeps at Write, of a relay that offered the tick; else undefined, and nothing is sent. */
export function grantFrom(ask: GrantAsk, sent: unknown): PairGrant | undefined {
  if (typeof sent !== 'object' || sent === null) return undefined;
  const { sites, forMs, writeNow } = sent as { sites?: unknown; forMs?: unknown; writeNow?: unknown };
  if (!Array.isArray(sites) || typeof forMs !== 'number') return undefined;
  const picked: SiteChoice[] = [];
  for (const site of sites as unknown[]) {
    if (typeof site !== 'object' || site === null) return undefined;
    const { host, write } = site as { host?: unknown; write?: unknown };
    if (typeof host !== 'string' || typeof write !== 'boolean') return undefined;
    if (picked.some((each) => each.host === host)) return undefined;
    picked.push({ host, kept: true, write });
  }
  if (writeNow !== undefined) {
    if (ask.writeNow !== true || !Array.isArray(writeNow)) return undefined;
    for (const ticked of writeNow as unknown[]) {
      const site = picked.find(({ host }) => host === ticked);
      if (site?.write !== true || site.writeNow === true) return undefined;
      site.writeNow = true;
    }
  }
  const grant = narrow(ask, { sites: picked, forMs });
  if (grant === undefined || grant.sites.length !== picked.length) return undefined;
  const same = grant.sites.every(({ host, write }) => picked.find((each) => each.host === host)?.write === write);
  return same ? grant : undefined;
}

/** What the person changed from the agent's ask, said once anything changed: "You changed the agent's ask: 1 site
 * off, 1 lowered to Read, 15 minutes instead of 1 hour"; undefined while the picks are the ask. */
export function changeText(ask: GrantAsk, choice: GrantChoice): string | undefined {
  let off = 0;
  let lowered = 0;
  for (const asked of ask.sites) {
    const picked = choice.sites.find(({ host }) => host === asked.host);
    if (picked?.kept !== true) off += 1;
    else if (asked.write && !picked.write) lowered += 1;
  }
  const changes: string[] = [];
  if (off > 0) changes.push(`${off} site${off === 1 ? '' : 's'} off`);
  if (lowered > 0) changes.push(`${lowered} lowered to Read`);
  const asked = askedLength(ask);
  if (choice.forMs !== asked) changes.push(`${lengthText(choice.forMs)} instead of ${lengthText(asked)}`);
  return changes.length === 0 ? undefined : `You changed the agent's ask: ${changes.join(', ')}`;
}

/** The longest host a sentence shows whole: a longer one shows its end, which says whose site it is, and its row above
 * shows it all. */
const HOST_SHOWN = 48;
/** How many hosts a sentence names before it counts the rest. */
const HOSTS_SHOWN = 3;

/** Hosts in a sentence: "crm.example.com", "a.example and b.example", "a.example, b.example and 9 more". */
export function hostsText(hosts: readonly string[]): string {
  const named = hosts.map((host) => (host.length > HOST_SHOWN ? `…${host.slice(1 - HOST_SHOWN)}` : host));
  if (named.length === 1) return named[0] ?? '';
  const shown = named.length > HOSTS_SHOWN ? named.slice(0, HOSTS_SHOWN - 1) : named.slice(0, -1);
  const last = named.length > HOSTS_SHOWN ? `${named.length - shown.length} more` : (named.at(-1) ?? '');
  return `${shown.join(', ')} and ${last}`;
}

const hostsOf = (sites: readonly Site[], write: boolean): string[] =>
  [...sites]
    .sort(byHost)
    .filter((site) => site.write === write)
    .map(({ host }) => host);

/** What an agent does on its sites, in a sentence's start: "Changes crm.example.com, reads docs.example.com"; its first
 * word apart (`does`), which the page shows strong. */
export function doesText(sites: readonly Site[]): { does: string; text: string } {
  const changed = hostsOf(sites, true);
  const read = hostsOf(sites, false);
  if (changed.length === 0) return { does: 'Reads', text: hostsText(read) };
  return { does: 'Changes', text: `${hostsText(changed)}${read.length === 0 ? '' : `, reads ${hostsText(read)}`}` };
}

/** The sentence beside Allow (0.19.0): what Allow gives for the picks as they stand, where and for how long, with the
 * sites whose second question it skips; with the check at Allow on, that its one question covers them; and that the
 * person is asked again on the others it may change. */
function allowText(grant: PairGrant, prompt: PagePrompt): { does: string; text: string } {
  const { does, text } = doesText(grant.sites);
  const skipped = grant.writeNow ?? [];
  const asked = hostsOf(grant.sites, true).filter((host) => !skipped.includes(host));
  return {
    does,
    text: [
      `${text}.`,
      ...(skipped.length === 0 ? [] : [`No second question on ${hostsText(skipped)}.`]),
      ...(skipped.length === 0 || prompt.osCheck !== true ? [] : ["Your computer's check at Allow covers that too."]),
      ...(asked.length === 0
        ? []
        : [`You are asked once more at its first change${skipped.length === 0 ? '' : ` on ${hostsText(asked)}`}.`]),
      `In ${profileText(prompt.browser)}, for ${lengthText(grant.forMs)}.`,
    ].join(' '),
  };
}

/** The states a relay before 0.12.0 sent for a remote link's number check: the page draws none of them, and says the
 * link cannot be used instead (`unknown`, with `RETIRED_WHY`). */
const RETIRED = ['connecting', 'check', 'mismatch'] as const;
type Retired = (typeof RETIRED)[number];
const retired = (state: string): state is Retired => (RETIRED as readonly string[]).includes(state);
const RETIRED_WHY = 'This link was made by an older Tabrika. Ask the agent for a new link.';

/** What the consent page shows: a state the relay or the extension sent for its tab (but the retired number check's),
 * or one of the page's own (`loading` before the first, `sending` while an answer is on its way, `relay-down` when
 * nothing answers). */
export type PageShown = Exclude<PairPrompt['state'], Retired> | 'loading' | 'sending' | 'relay-down';

/** What the extension passes the page for its tab: the relay's prompt as the extension checked it (`vouchedPrompt`);
 * on a card with a name field, the names this profile saved already, whose look-alikes the field refuses (`taken`);
 * while the tick of 0.19.0 is offered, whether the check at Allow is on (`osCheck`); once allowed, the sites whose
 * second question the person's own tick skips (`skipped`), and those whose first change they answered since
 * (`answered`, 0.23.0); for a link the relay never heard of (`unknown`), the hub it is of, which is off in this
 * profile (`hubOff`, 0.20.0), in words of one bounded line; and, on a local agent's ask (0.30.0), whether the page may
 * offer to allow every agent of this computer (`every`: `offered`), and that this is what let the agent in (`given`), with
 * the person's own tabs or without (`given-tabs`, 0.32.0). */
export type PagePrompt = PairPrompt & {
  every?: 'offered' | 'given' | 'given-tabs';
  taken?: string[];
  osCheck?: boolean;
  skipped?: string[];
  answered?: string[];
  hubOff?: { name: string; host: string };
};

/** The `why` of a remote link stopped because a sixth link waited at once in this profile. */
export const TOO_MANY = 'too many links';

/** How long a state that offers Allow shows before Allow turns on (a card that turned known, a code that matched), and
 * a local agent's ask before its buttons answer: the habit click, or a click meant for something else, lands on
 * nothing. */
export const ARM_MS = 1500;

/** A remote link's card states (0.12.0) the person can still answer. */
const CARD_OPEN: readonly string[] = [
  'waiting-agent',
  'known',
  'known-code',
  'new',
  'older',
  'name-clash',
  'code-wrong',
];
/** The states with the sites and the length: an ask, and the card's states that can be allowed. */
const GRANT_STATES: readonly PageShown[] = [
  'ask',
  'waiting-agent',
  'known',
  'known-code',
  'new',
  'older',
  'code-wrong',
];
/** The card states with the code field. */
const CODE_STATES: readonly PageShown[] = ['known-code', 'new', 'older', 'code-wrong'];

/** The consent page's state. */
export interface PageModel {
  shown: PageShown;
  /** What the extension last said for the page's tab. */
  prompt?: PagePrompt | undefined;
  /** The person's picks, on a link that names its sites. */
  choice?: GrantChoice | undefined;
  /** While `sending`: the state the answer was sent from, which the page leaves once the relay moves on; and, for a
   * Refuse, `refusing`: the page stays `sending` until the link ended. */
  from?: PageShown | undefined;
  refusing?: boolean | undefined;
  /** What offers Allow now (`offerOf`), and when Allow turns on: `ARM_MS` after it first offered it (ms since the
   * epoch). */
  offer?: string | undefined;
  armsAt?: number | undefined;
  /** The code field as the person typed it, and the code sent while the relay checks it. */
  typed?: string | undefined;
  checking?: string | undefined;
  /** The name field: what it holds, the card it belongs to, why it is refused, and whether the page checked it. */
  name?: string | undefined;
  nameFor?: string | undefined;
  nameWhy?: string | undefined;
  nameChecked?: boolean | undefined;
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
  'stopped',
  'restarted',
  'answer-refused',
  'no-sites',
  'no-access',
  'code-locked',
  'signature-bad',
  'failed',
];
/** The states with Refuse. */
const ASKING: readonly string[] = ['ask', 'local', 'local-all', 'first-write', ...CARD_OPEN];
/** The states with Cancel: a remote link that waits for its meeting point. */
const CANCELLING: readonly PageShown[] = ['meeting-point-down'];
/** The states the check at Allow puts over a page while nothing is recorded (0.13.1): the computer asks, or cannot. */
const OS_OVER: readonly PageShown[] = ['confirming', 'unavailable'];
/** What a page says while the computer asks (0.13.1). */
const CONFIRMING = 'Confirm on your computer with Touch ID or Windows Hello…';
/** What a page says when the computer cannot ask now (0.13.1). */
const UNAVAILABLE = "Your computer can't confirm right now.";

export const namesSites = <P extends PairPrompt>(prompt: P | undefined): prompt is P & { sites: Site[] } =>
  prompt !== undefined && Array.isArray(prompt.sites) && prompt.sites.length > 0;

/** The ask in a prompt that names its sites. */
export const askOf = (prompt: PairPrompt & { sites: Site[] }): GrantAsk => ({
  sites: prompt.sites,
  askedForMs: prompt.askedForMs,
  writeNow: prompt.writeNow,
});

const sameAsk = (before: PairPrompt | undefined, now: PairPrompt): boolean =>
  before?.link === now.link &&
  before.askedForMs === now.askedForMs &&
  JSON.stringify(before.sites ?? []) === JSON.stringify(now.sites ?? []);

/** What offers Allow in a prompt: a local agent's ask, a known agent's card, the card before an agent's first change on
 * a site (0.13.0), or a code's card once the relay took the typed code; undefined while nothing does. */
function offerOf(prompt: PairPrompt, state: PageShown): string | undefined {
  if (state === 'local' || state === 'local-all' || state === 'known') return state;
  if (state === 'first-write') return `${state}:${prompt.site ?? ''}`;
  return CODE_STATES.includes(state) && prompt.card?.matched === true ? `${state}:matched` : undefined;
}

/** The card a name field belongs to: a new key's, and again once the person said "This is a different agent"; undefined
 * for a card with none. */
function nameFieldOf(prompt: PairPrompt, state: PageShown): string | undefined {
  if (state !== 'new' && state !== 'code-wrong') return undefined;
  const card = prompt.card;
  if (state === 'code-wrong' && (card?.name !== undefined || card?.noKey === true)) return undefined;
  return `${prompt.link}:${card?.clashWith === undefined ? 'new' : 'different'}`;
}

/** The page once the extension says `prompt` for its tab, at `now` (ms since the epoch); `null`: the extension or the
 * relay restarted and lost the link, which the page says instead of waiting for good. The person's picks stay while the
 * same ask is read again, and so do the typed code and name while the same card is; an answer on its way stays
 * `sending` until the relay moves past the state it was sent from (a Refuse, until the link ended). */
export function pageState(
  prompt: PagePrompt | null,
  model: PageModel = PAGE_START,
  now: number = Date.now(),
): PageModel {
  if (prompt === null) {
    return model.prompt !== undefined && !PAGE_FINAL.includes(model.shown) ? { ...model, shown: 'restarted' } : model;
  }
  const state: PageShown = retired(prompt.state) ? 'unknown' : prompt.state;
  const next: PagePrompt = state === prompt.state ? prompt : { ...prompt, state: 'unknown', why: RETIRED_WHY };
  const choice =
    GRANT_STATES.includes(state) && namesSites(next)
      ? sameAsk(model.prompt, next) && model.choice !== undefined
        ? model.choice
        : firstChoice(askOf(next))
      : model.choice;
  if (model.shown === 'sending') {
    const waits = keepsSending(model.from, state) || (model.refusing === true && !PAGE_FINAL.includes(state));
    if (waits) return { ...model, prompt: next, choice };
  }
  const sameLink = model.prompt?.link === next.link;
  // While the computer asks, or cannot ask (0.13.1), the typed code, the name and the picks stay for the card it covers,
  // which comes back once the person turns the check off; its Allow turns on `ARM_MS` after it is back.
  if (OS_OVER.includes(state) && sameLink) {
    return {
      shown: state,
      prompt: next,
      choice,
      ...(model.typed === undefined ? {} : { typed: model.typed }),
      ...(model.nameFor === undefined
        ? {}
        : { name: model.name, nameFor: model.nameFor, nameWhy: model.nameWhy, nameChecked: model.nameChecked }),
    };
  }
  const before = sameLink ? model.prompt?.card : undefined;
  const card = next.card;
  const offer = offerOf(next, state);
  const armsAt = offer === undefined ? undefined : sameLink && offer === model.offer ? model.armsAt : now + ARM_MS;
  const answered =
    !sameLink || state !== model.shown || card?.matched === true || card?.triesLeft !== before?.triesLeft;
  const wrongAgain = state === 'code-wrong' && (model.shown !== 'code-wrong' || card?.triesLeft !== before?.triesLeft);
  const typed = CODE_STATES.includes(state) && sameLink && !wrongAgain ? model.typed : undefined;
  const nameFor = nameFieldOf(next, state);
  const keepName = nameFor !== undefined && nameFor === model.nameFor;
  return {
    shown: state,
    prompt: next,
    choice,
    ...(offer === undefined ? {} : { offer, armsAt }),
    ...(typed === undefined ? {} : { typed }),
    ...(answered || model.checking === undefined ? {} : { checking: model.checking }),
    ...(nameFor === undefined
      ? {}
      : keepName
        ? { name: model.name, nameFor, nameWhy: model.nameWhy, nameChecked: model.nameChecked }
        : { name: card?.clashWith === undefined ? defaultName(card?.calls ?? next.agent ?? '') : '', nameFor }),
  };
}

/** A change the person makes on the page: a site's access, its tick that skips the second question (0.19.0) or the
 * length; or the name a new agent is saved under, with why it is refused (the page checks it with known-agents.ts,
 * `nameFree`, against the saved names it was given). */
export type PageChange =
  | { kind: 'access'; host: string; access: SiteAccess }
  | { kind: 'skip'; host: string; skip: boolean }
  | { kind: 'length'; forMs: number }
  | { kind: 'name'; name: string; why?: string | undefined };

/** The page after the person picks a site's access (Change only on a site asked Write), ticks or unticks its second
 * question (only while it is set to Change and the relay offers the tick), picks a length on the menu, or types a new
 * agent's name where its card has the field; anything else changes nothing. A site set to anything else loses its tick:
 * set back to Change, it starts with none. */
export function choose(model: PageModel, change: PageChange): PageModel {
  if (change.kind === 'name') {
    if (model.nameFor === undefined || !CARD_OPEN.includes(model.shown)) return model;
    return { ...model, name: change.name, nameWhy: change.why, nameChecked: true };
  }
  const { prompt, choice } = model;
  if (!GRANT_STATES.includes(model.shown) || choice === undefined || !namesSites(prompt)) return model;
  const ask = askOf(prompt);
  if (change.kind === 'length') {
    const { forMs } = change;
    const onMenu = lengthMenu(ask.askedForMs).some(({ ms }) => ms === forMs);
    return onMenu ? { ...model, choice: { ...choice, forMs } } : model;
  }
  const { host } = change;
  const asked = ask.sites.find((site) => site.host === host);
  const now = accessOf(choice.sites.find((site) => site.host === host));
  if (asked === undefined) return model;
  let picked: SiteChoice;
  if (change.kind === 'skip') {
    if (ask.writeNow !== true || now !== 'change') return model;
    picked = { host, kept: true, write: true, ...(change.skip ? { writeNow: true } : {}) };
  } else {
    const { access } = change;
    if (access === now || (access === 'change' && !asked.write)) return model;
    picked = { host, kept: access !== 'off', write: access === 'change' };
  }
  return { ...model, choice: { ...choice, sites: choice.sites.map((site) => (site.host === host ? picked : site)) } };
}

/** What the page sends the extension's background: the person's answer (Allow, on a remote link's card, with the code
 * typed and a new agent's name), a typed code to check, "This is a different agent", or Cancel. */
export type PageMessage =
  | { kind: 'pairAnswer'; allow: boolean; grant?: PairGrant; typed?: string; name?: string }
  | { kind: 'pairEvery' }
  | { kind: 'pairCode'; typed: string }
  | { kind: 'pairDifferent' }
  | { kind: 'pairCancel' }
  | { kind: 'pairHub' };

/** The page after a click, and what it sends, if anything. */
export interface PageStep {
  model: PageModel;
  send?: PageMessage;
}

const sending = (model: PageModel, send: PageMessage): PageStep => ({
  model: { ...model, shown: 'sending', from: model.shown, refusing: send.kind === 'pairAnswer' && !send.allow },
  send,
});

/** A typed code: its six digits, spaces dropped (`123 456` is `123456`); undefined while it is not six digits. */
export function typedCode(text: string): string | undefined {
  const digits = text.replace(/\s+/g, '');
  return /^[0-9]{6}$/.test(digits) ? digits : undefined;
}

/** What Allow sends on a remote link's card, or undefined while the card does not offer it: the sites and length kept,
 * the typed code on a code's card, and a new agent's name once the page checked it. */
function cardAllow(
  model: PageModel,
  prompt: PagePrompt,
): Omit<PageMessage & { kind: 'pairAnswer' }, 'kind' | 'allow'> | undefined {
  const card = cardFor(prompt);
  if (card === undefined || !card.offers) return undefined;
  const grant = namesSites(prompt) && model.choice !== undefined ? narrow(askOf(prompt), model.choice) : undefined;
  if (namesSites(prompt) && grant === undefined) return undefined;
  const typed = card.code === undefined ? undefined : typedCode(model.typed ?? '');
  if (card.code !== undefined && typed === undefined) return undefined;
  const name = card.name === undefined ? undefined : model.name;
  if (card.name !== undefined && (model.nameChecked !== true || model.nameWhy !== undefined || !name)) return undefined;
  return {
    ...(grant === undefined ? {} : { grant }),
    ...(typed === undefined ? {} : { typed }),
    ...(name === undefined ? {} : { name }),
  };
}

/** Allow: the answer goes once, with the sites and length kept on a link that names its sites (on a remote link's card,
 * the typed code and a new agent's name too), and the page is `sending`, so a second click sends nothing; nothing while
 * the state does not offer it, no site is kept, or a new agent's name is refused. */
export function onAllow(model: PageModel): PageStep {
  const { shown, prompt, choice } = model;
  if (shown === 'local' || shown === 'local-all' || shown === 'first-write') {
    return sending(model, { kind: 'pairAnswer', allow: true });
  }
  if (shown === 'ask') {
    if (!namesSites(prompt)) return sending(model, { kind: 'pairAnswer', allow: true });
    const grant = choice === undefined ? undefined : narrow(askOf(prompt), choice);
    return grant === undefined ? { model } : sending(model, { kind: 'pairAnswer', allow: true, grant });
  }
  if (!CARD_OPEN.includes(shown) || prompt === undefined) return { model };
  const answer = cardAllow(model, prompt);
  return answer === undefined ? { model } : sending(model, { kind: 'pairAnswer', allow: true, ...answer });
}

/** "Allow every agent on this computer" (0.30.0), on a local agent's ask whose page offers it: it goes once, as Allow. */
export function onEvery(model: PageModel): PageStep {
  return (model.shown === 'local' || model.shown === 'local-all') && model.prompt?.every === 'offered'
    ? sending(model, { kind: 'pairEvery' })
    : { model };
}

/** Refuse: the answer goes once, and the page waits for how the link ended. */
export function onRefuse(model: PageModel): PageStep {
  return ASKING.includes(model.shown) ? sending(model, { kind: 'pairAnswer', allow: false }) : { model };
}

/** Cancel, while a remote link waits for its meeting point: it goes once. */
export function onCancel(model: PageModel): PageStep {
  return CANCELLING.includes(model.shown) ? sending(model, { kind: 'pairCancel' }) : { model };
}

/** Opens the home page on the hub this page says is off: as often as it is clicked, since it answers nothing. */
export function onHub(model: PageModel): PageStep {
  const off = model.shown === 'unknown' && model.prompt?.hubOff !== undefined;
  return off ? { model, send: { kind: 'pairHub' } } : { model };
}

/** The person typed in a card's code field: once it holds six digits, they go once for the relay to check, and the field
 * waits for its answer; nothing once the code matched or while one is checked. */
export function onCode(model: PageModel, text: string): PageStep {
  const card = model.prompt === undefined || !CARD_OPEN.includes(model.shown) ? undefined : cardFor(model.prompt);
  if (card?.code === undefined || card.code.matched || model.checking !== undefined) return { model };
  const typed = typedCode(text);
  const next = { ...model, typed: text };
  return typed === undefined
    ? { model: next }
    : { model: { ...next, checking: typed }, send: { kind: 'pairCode', typed } };
}

/** "This is a different agent", on the red card of a key not saved whose name looks like a saved agent's: it goes once,
 * and the relay sends the card again as a new key's. Never on the red card of an agent that showed no key. */
export function onDifferent(model: PageModel): PageStep {
  const card = model.shown === 'name-clash' && model.prompt !== undefined ? cardFor(model.prompt) : undefined;
  return card?.different === undefined ? { model } : sending(model, { kind: 'pairDifferent' });
}

/** One asked site as the page shows it. */
export interface SiteRow {
  host: string;
  access: SiteAccess;
  /** Whether the row offers Change: only a site asked Write. */
  askedChange: boolean;
  /** Where the site is, when that is this computer or a private network. */
  note?: string;
  /** Under a site set to Change, while the relay takes it (0.19.0): the tick that skips the second question, its words
   * before the host. */
  skip?: { text: string; ticked: boolean };
}

/** Everything the page draws for its state. Absent parts and buttons are hidden. */
export interface PageView {
  title: string;
  /** The whole path of the folder asked about, on a line of its own under the title (0.28.0): it wraps, is never cut, and
   * reads from left to right whatever is in it. */
  path?: string;
  /** A paragraph under the title. */
  lead?: string;
  /** The reason Tabrika gives, as it gives it. */
  why?: string;
  /** A coloured box under the title, with a strong first line when it has one: the warning of a new key and of a first
   * change, the red of a look-alike name, the green of an Allow. */
  notice?: { tone: 'success' | 'warning' | 'danger'; head?: string; text: string };
  /** A remote link's card (0.12.0): the name its link gives (`calls itself …`) beside the one saved; the code field (its
   * label, what is typed, the line under it, and `locked` once it matched or while it is checked); the name field (what
   * it holds, why it is refused, the saved names it is checked against, `unchecked` until the page checked what it
   * holds). */
  calls?: string;
  code?: { label: string; value: string; note?: string; matched: boolean; locked: boolean };
  name?: { value: string; why?: string; taken: string[]; unchecked: boolean };
  /** The sites, their access and the length, on a link that names its sites: `words`, what the picks on offer give;
   * `length`, the length picked; `changed`, what the person changed from the ask; `summary`, the sentence beside Allow
   * (0.19.0), what it gives as the picks stand, its first word apart; none while Allow would give nothing. */
  choice?: {
    sites: SiteRow[];
    words: string;
    lengths: LengthOption[];
    forMs: number;
    length: string;
    changed?: string;
    summary?: { does: string; text: string };
  };
  detail: string;
  /** Why Allow is off. */
  hint?: string;
  /** The answer is on its way. */
  status?: string;
  allow?: string;
  refuse?: string;
  /** The button that allows every agent of this computer (0.30.0), on a local agent's ask, and what it gives. It turns on
   * and off with Allow. */
  every?: { press: string; text: string };
  /** "This is a different agent", on a look-alike name's red card. */
  different?: string;
  cancel?: boolean;
  /** The button that opens the home page on the link's hub, which is off here. */
  hub?: string;
  /** Allow does nothing: the state does not offer it yet, it was offered under `ARM_MS` ago, no site is kept. */
  allowOff: boolean;
  /** Refuse does nothing yet: a local agent's ask shown under `ARM_MS` ago. */
  refuseOff?: boolean;
  /** When an `ARM_MS` wait ends (ms since the epoch): the page draws again then. */
  wakeAt?: number;
  /** Where the focus goes as the state shows: the code field, while it waits for the code. */
  focus?: 'code';
  /** Every choice and button is locked while the answer is on its way. */
  locked: boolean;
}

/** The browser and its profile, as the window shows them: a profile with no account is said so. */
export function profileText(browser: string | undefined): string {
  if (browser === undefined) return 'this browser';
  return browser.replace(/\(profile [0-9a-f]{4}\)$/, '(a profile with no account)');
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** A day in the computer's own calendar: "19 Dec", with the year when it is not this one ("19 Dec 2025"). */
export function sinceText(iso: string, now = new Date()): string {
  const when = new Date(iso);
  if (Number.isNaN(when.getTime())) return 'before';
  const day = `${when.getDate()} ${MONTHS[when.getMonth()]}`;
  return when.getFullYear() === now.getFullYear() ? day : `${day} ${when.getFullYear()}`;
}

/** The name a new agent's name field starts with: its link's name before the first `-`, capitalised (`Printer` for
 * `printer-bot`). */
export function defaultName(calls: string): string {
  const head = calls.split('-')[0] ?? '';
  return head.charAt(0).toUpperCase() + head.slice(1);
}

/** A remote link's card, as `cardFor` draws it. */
export type CardShown =
  | 'waiting-agent'
  | 'known'
  | 'known-code'
  | 'new'
  | 'older'
  | 'name-clash'
  | 'code-locked'
  | 'signature-bad'
  | 'stopped';

/** What a remote link's card shows of its agent, and what it offers. `shows`: the card drawn (`code-wrong` is drawn as
 * the card the code was typed on); `tone`: its colour; `calls`: "calls itself …"; `code`: the code field, its label and
 * the line under it; `name`: the name field and the name it starts with; `choice`: the sites show, with the length;
 * `allow`: Allow shows; `offers`: it can turn on (a known agent, or a code that matched); `different`:
 * the button that says the agent is another one. */
export interface CardView {
  shows: CardShown;
  tone: 'card' | 'warning' | 'danger';
  title: string;
  calls?: string;
  lead?: string;
  code?: { label: string; matched: boolean; note?: string };
  name?: { first: string };
  choice?: true;
  detail: string;
  hint?: string;
  allow: boolean;
  offers: boolean;
  refuse: boolean;
  different?: string;
}

const tries = (left: number | undefined): string =>
  left === undefined ? '' : left === 1 ? ' 1 try left.' : ` ${left} tries left.`;

/** What a remote link's card shows for the prompt the extension checked (`vouchedPrompt`), at `now`; undefined for a
 * state that is not a card's. A card never shows a saved name the extension did not vouch for (`known` or `known-code`
 * without one is drawn as a failed check); a new key warns; a look-alike name is red, with no Allow. */
export function cardFor(prompt: PairPrompt, now = new Date()): CardView | undefined {
  const card = prompt.card;
  const calls = card?.calls ?? prompt.agent ?? 'The agent';
  const saved = card?.name;
  const browser = profileText(prompt.browser);
  const through = prompt.host ?? 'your hub';
  const remote = (who: string): string =>
    `In ${browser}. ${who} works from another computer, through ${through}. Nothing is shared until you click Allow; ` +
    'Refuse, or closing this tab, gives it nothing.';
  const matched = card?.matched === true;
  const wrong = prompt.state === 'code-wrong';
  const note = matched
    ? '✓ The code matches'
    : wrong
      ? `That code doesn't match. Check the code in the agent's message.${tries(card?.triesLeft)}`
      : undefined;
  const code = (who: string): NonNullable<CardView['code']> => ({
    label: `The code ${who} shows`,
    matched,
    ...(note === undefined ? {} : { note }),
  });
  const besides = (name: string): { calls?: string } => (name === calls ? {} : { calls: `calls itself ${calls}` });
  const ended = (
    shows: CardShown,
    title: string,
    detail = 'Nothing was paired. Ask the agent for a new link.',
  ): CardView => ({ shows, tone: 'card', title, detail, allow: false, offers: false, refuse: false });
  const failed = (): CardView => ended('signature-bad', "This link's agent failed its check.");
  const codeHint = 'Type the code to turn on Allow';
  const shows = wrong ? (saved !== undefined ? 'known-code' : card?.noKey === true ? 'older' : 'new') : prompt.state;
  switch (shows) {
    case 'waiting-agent':
      return {
        shows,
        tone: 'card',
        title: `Waiting for ${calls} to connect…`,
        choice: true,
        detail:
          `In ${browser}. ${calls} works from another computer, through ${through}. Keep this tab open: nothing is ` +
          'shared until you click Allow, and Refuse ends it.',
        hint: `Allow turns on once ${calls} has connected and shown who it is`,
        allow: true,
        offers: false,
        refuse: true,
      };
    case 'known': {
      if (saved === undefined) return failed();
      const day = card?.since === undefined || card.since === '' ? '' : `, on ${sinceText(card.since, now)}`;
      return {
        shows,
        tone: 'card',
        title: `${saved} wants to use your browser`,
        ...besides(saved),
        lead: `You allowed it before${day}.`,
        choice: true,
        detail: remote(saved),
        allow: true,
        offers: true,
        refuse: true,
      };
    }
    case 'known-code':
      if (saved === undefined) return failed();
      return {
        shows,
        tone: 'card',
        title: `${saved} is known, but needs its code once more.`,
        ...besides(saved),
        lead: 'Type the code it shows.',
        code: code(saved),
        choice: true,
        detail: remote(saved),
        hint: codeHint,
        allow: true,
        offers: matched,
        refuse: true,
      };
    case 'new':
      return {
        shows,
        tone: 'warning',
        title: 'An agent this profile has never paired with',
        calls: `calls itself ${calls}`,
        lead: `Allow only if you asked for this link and ${calls} showed you this code.`,
        code: code(calls),
        name: { first: card?.clashWith === undefined ? defaultName(calls) : '' },
        choice: true,
        detail: remote(calls),
        hint: codeHint,
        allow: true,
        offers: matched,
        refuse: true,
      };
    case 'older':
      return {
        shows,
        tone: 'card',
        title: `${calls} did not show who it is.`,
        lead: 'It may be an older Tabrika: ask its owner to update it.',
        code: code(calls),
        choice: true,
        detail: remote(calls),
        hint: codeHint,
        allow: true,
        offers: matched,
        refuse: true,
      };
    case 'name-clash': {
      const other = card?.clashWith ?? calls;
      const clash = {
        shows,
        tone: 'danger',
        calls: `calls itself ${calls}`,
        detail: '',
        allow: false,
        offers: false,
      } as const;
      return card?.noKey === true
        ? {
            ...clash,
            title: `This is not the ${other} you know: it did not show its key.`,
            lead: `If ${other} is on an older Tabrika, update it, then ask for a new link.`,
            refuse: true,
          }
        : {
            ...clash,
            title: `This is not the ${other} you know.`,
            lead:
              `Only if ${other} was set up again or moved to a new computer: right-click the Tabrika icon, choose ` +
              `Forget ${other}, then ask ${other} for a new link. If you don't know why, press Refuse.`,
            refuse: true,
            different: 'This is a different agent',
          };
    }
    case 'code-locked':
      return ended(shows, 'Three wrong codes.');
    case 'signature-bad':
      return failed();
    case 'stopped':
      return prompt.why === TOO_MANY
        ? ended(shows, 'Too many links at once.', 'Close one, then ask the agent for a new link.')
        : ended(shows, `${calls} never connected.`);
    default:
      return undefined;
  }
}

/** What this extension itself said of a remote link's agent: the verdict on the key it proved (`signExporter`), or that
 * it showed none and the saved agent its link's name looks like (`nameCheck`); and whether the person said it is a
 * different agent than the saved one it looks like (`pairDifferent`). */
export interface Vouched {
  verdict?: KeyVerdict | undefined;
  noKey?: boolean | undefined;
  looksLike?: string | undefined;
  different?: boolean | undefined;
}

/** The relay's prompt for a remote link's card, as the page may show it, from what this extension vouched for that link
 * and the name the link itself gives (`calls`, from its address): a saved name only from this profile's own verdict,
 * a known card for a key it did not vouch for drawn as a failed check (the extension then refuses the link), the red
 * card for a look-alike name whatever the relay says, unless the person said it is a different agent. Any other state
 * is as the relay sent it. */
export function vouchedPrompt(prompt: PairPrompt, vouched: Vouched | undefined, calls?: string): PairPrompt {
  const cardStates: readonly string[] = [...CARD_OPEN, 'code-locked', 'signature-bad', 'stopped'];
  if (!cardStates.includes(prompt.state)) return prompt;
  const relay = prompt.card;
  const base = {
    calls: calls ?? relay?.calls ?? prompt.agent ?? '',
    ...(relay?.triesLeft === undefined ? {} : { triesLeft: relay.triesLeft }),
    ...(relay?.matched === true ? { matched: true } : {}),
  };
  const verdict = vouched?.verdict;
  const named =
    prompt.state === 'known' ||
    prompt.state === 'known-code' ||
    (prompt.state === 'code-wrong' && relay?.name !== undefined);
  if (named) {
    return verdict?.kind === 'saved'
      ? { ...prompt, card: { ...base, name: verdict.name, since: verdict.since } }
      : { ...prompt, state: 'signature-bad', card: { calls: base.calls } };
  }
  const noKey = vouched === undefined ? relay?.noKey === true : vouched.noKey === true;
  const clash = verdict?.kind === 'clash' ? verdict.name : noKey ? vouched?.looksLike : undefined;
  if (prompt.state === 'older' || (prompt.state === 'code-wrong' && noKey)) {
    return clash === undefined
      ? { ...prompt, card: { ...base, noKey: true } }
      : { ...prompt, state: 'name-clash', card: { calls: base.calls, clashWith: clash, noKey: true } };
  }
  if (prompt.state === 'new' || prompt.state === 'code-wrong') {
    if (clash !== undefined && vouched?.different !== true) {
      return { ...prompt, state: 'name-clash', card: { calls: base.calls, clashWith: clash } };
    }
    const clashWith = clash ?? relay?.clashWith;
    return { ...prompt, card: { ...base, ...(clashWith === undefined ? {} : { clashWith }) } };
  }
  if (prompt.state === 'name-clash') {
    const clashWith = clash ?? relay?.clashWith ?? base.calls;
    return { ...prompt, card: { calls: base.calls, clashWith, ...(noKey ? { noKey: true } : {}) } };
  }
  return { ...prompt, card: { calls: base.calls } };
}

/** What the background forwards of a page's Allow on a remote link's card: the grant (only within the ask, `grantFrom`)
 * and the typed code, only when the card offers Allow; `named` when the card saves a new agent under a name, which the
 * background checks against the saved agents itself. Undefined: nothing is sent. */
export function cardAllowed(
  prompt: PagePrompt,
  sent: { grant?: unknown; typed?: unknown },
): { grant?: PairGrant; typed?: string; named: boolean } | undefined {
  const card = CARD_OPEN.includes(prompt.state) ? cardFor(prompt) : undefined;
  if (card === undefined || !card.offers) return undefined;
  const grant = namesSites(prompt) ? grantFrom(askOf(prompt), sent.grant) : undefined;
  if (namesSites(prompt) && grant === undefined) return undefined;
  const typed = card.code === undefined || typeof sent.typed !== 'string' ? undefined : typedCode(sent.typed);
  if (card.code !== undefined && typed === undefined) return undefined;
  return {
    ...(grant === undefined ? {} : { grant }),
    ...(typed === undefined ? {} : { typed }),
    named: card.name !== undefined,
  };
}

/** Whether a card takes a typed code to check now: it has the code field and the code has not matched. */
export function takesCode(prompt: PairPrompt): boolean {
  const card = CARD_OPEN.includes(prompt.state) ? cardFor(prompt) : undefined;
  return card?.code !== undefined && !card.code.matched;
}

/** Whether a card offers "This is a different agent". */
export function offersDifferent(prompt: PairPrompt): boolean {
  return prompt.state === 'name-clash' && cardFor(prompt)?.different !== undefined;
}

/** Whether a state is a remote link's card that can still be answered (Refuse included). */
export const cardOpen = (state: PairPrompt['state']): boolean => CARD_OPEN.includes(state);

/** The page's words and parts for its state, at `now`. */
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
  const arming = model.armsAt !== undefined && now.getTime() < model.armsAt;
  const asking = (view: PageView): PageView => ({ ...view, allow: 'Allow', refuse: 'Refuse' });
  const armed = (view: PageView): PageView =>
    arming && model.armsAt !== undefined ? { ...view, allowOff: true, refuseOff: true, wakeAt: model.armsAt } : view;
  // The card before an agent's first change on a site (0.13.0), and how it ended.
  const change = (at: string): PageView | undefined =>
    firstWriteView(model.shown, { agent, browser, site: at, until, by: prompt?.by }, arming ? model.armsAt : undefined);
  const site = prompt?.site;
  if (site !== undefined) {
    const written = change(site);
    if (written !== undefined) return written;
  }
  // the button beside a local agent's Allow (0.30.0), and how the page ends once it was clicked, here or on another page
  const offering = (view: PageView): PageView => (prompt?.every === 'offered' ? { ...view, every: EVERY } : view);
  if (model.shown === 'allowed' && (prompt?.every === 'given' || prompt?.every === 'given-tabs'))
    return everyView(browser, prompt.every === 'given-tabs');
  const asked = local && prompt?.asker !== undefined ? askerView(model.shown, prompt.asker, browser) : undefined;
  if (asked !== undefined) return model.shown === 'local' ? armed(offering(asking(asked))) : asked;
  switch (model.shown) {
    case 'loading':
      return said('Checking this link…', '');
    case 'ask':
      if (namesSites(prompt) && model.choice !== undefined) return siteAsk(prompt, model.choice);
      return asking({
        ...said(`Let ${agent} use ${browser}?`, olderAskDetail(agent, host)),
        lead: askText(agent, prompt?.until, now),
      });
    case 'meeting-point-down':
      return {
        ...said(
          'The hub does not answer',
          `Tabrika cannot reach ${host ?? 'your hub'} and keeps trying. Nothing is shared. If it lasts, ask ` +
            'the agent for a new link later.',
        ),
        cancel: true,
      };
    case 'waiting-agent':
    case 'known':
    case 'known-code':
    case 'new':
    case 'older':
    case 'name-clash':
    case 'code-wrong':
    case 'code-locked':
    case 'signature-bad':
    case 'stopped':
      return cardPage(model, model.shown, now);
    // a card with no site names none: it is drawn, and answered, as any first-write card; `holding` (0.13.1) is its
    // Allow waiting for the relay
    case 'first-write':
    case 'holding':
      return change('this site') ?? said('Checking this link…', '');
    // The check at Allow (0.13.1), over a link's page.
    case 'confirming':
      return said(CONFIRMING, 'Nothing is shared until you do.');
    case 'failed':
      return said('Not confirmed. Nothing was paired.', 'Ask the agent for a new link.');
    case 'unavailable':
      return said(UNAVAILABLE, `To pair without it: right-click the Tabrika icon and untick ${OS_CHECK_TITLE}.`);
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
      return armed(
        offering(
          asking(
            said(
              `A program on this computer wants to use your browser as ${agent}`,
              'Allow only if you started it yourself. Refuse, or closing this tab, gives it nothing; with no answer in 2 ' +
                'minutes it gets nothing either.',
            ),
          ),
        ),
      );
    case 'local-all':
      return armed(
        offering(
          asking(
            said(
              `A program on this computer wants to use your browser as ${agent}, and to see all your tabs, ` +
                'not only its own',
              'Allow only if you started it yourself and it needs your own tabs. Refuse, or closing this tab, gives it ' +
                'nothing; with no answer in 2 minutes it gets nothing either.',
            ),
          ),
        ),
      );
    case 'allowed': {
      if (local) {
        return said(
          `${agent} can now use ${browser}`,
          `It asks nothing again. To have it ask again, right-click the Tabrika icon and choose Forget ${agent}. You ` +
            'can close this tab.',
        );
      }
      const who = prompt?.card?.name ?? agent;
      return namesSites(prompt)
        ? {
            ...said(
              `${who} can start`,
              'End it any time from the Tabrika icon: right-click it and choose End. You can close this tab.',
            ),
            lead: `In ${browser}, until ${until}.`,
            notice: { tone: 'success', head: 'Allowed', text: allowedText(prompt) },
          }
        : said(
            `${who} can now use ${browser}`,
            `Until ${until}. To end it sooner, right-click the Tabrika icon and choose End. You can close this tab.`,
          );
    }
    case 'refused':
      return said(`Refused: ${agent} got nothing.`, 'You can close this tab.');
    case 'answer-refused':
      return {
        ...said('Tabrika did not take this answer', 'Nothing was paired. Ask the agent for a new link.'),
        ...(prompt?.why === undefined ? {} : { why: prompt.why }),
      };
    case 'used':
      if (prompt?.by !== undefined)
        return said(
          `Already answered from ${prompt.by}`,
          'You can close this tab. If that was not you, right-click the Tabrika icon and choose End, then remove that ' +
            "device on Tabrika's page.",
        );
      return said(
        'This link was already answered',
        'A link works once. If you did not answer it, right-click the Tabrika icon and choose End, or run tabrika ' +
          'pairings in a terminal.',
      );
    case 'expired':
      return local
        ? said('Not allowed', `Nobody answered in 2 minutes, so ${agent} got nothing. It can ask again in 10 minutes.`)
        : said('This link has ended. Ask the agent for a new link.', 'Nothing was paired. You can close this tab.');
    case 'unknown':
      if (prompt?.hubOff !== undefined) return hubOffView(prompt.hubOff);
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

/** The page of a tool in a folder (0.28.0), asked about in place of an agent's name, and how it ended; undefined for a
 * state it does not draw. */
function askerView(shown: PageShown, asker: Asker, browser: string): PageView | undefined {
  const { tool, folder } = asker;
  const name = folderName(folder);
  const view = (title: string, detail: string): PageView => ({ ...said(title, detail), path: shownPath(folder) });
  switch (shown) {
    case 'local':
      return view(
        `${tool} wants to use your browser, in ${name}`,
        `Allow covers every ${tool} session in this folder until you forget it. It never covers your own tabs.`,
      );
    case 'allowed':
      return view(
        `${tool} can now use ${browser}, in ${name}`,
        `No ${tool} session asks again in this folder. To take that back, right-click the Tabrika icon and choose ` +
          `Forget ${askerName(asker)}. You can close this tab.`,
      );
    case 'refused':
      return view(`Refused: ${askerName(asker)} got nothing.`, 'You can close this tab.');
    case 'expired':
      return view(
        'Not allowed',
        `Nobody answered in 2 minutes, so ${askerName(asker)} got nothing. It can ask again in 10 minutes.`,
      );
    case 'restarted':
      return view(
        'Tabrika restarted',
        `${askerName(asker)} got nothing. It asks again when it next connects; you can close this tab.`,
      );
    default:
      return undefined;
  }
}

/** The words of the one Allow for every agent of this computer (0.30.0): its button, and all that it gives. It switches
 * on their hub, which the page names. */
const EVERY_PRESS = 'Allow every agent on this computer';
const EVERY = {
  press: EVERY_PRESS,
  text:
    `"${EVERY_PRESS}" switches on ${THIS_COMPUTER} on Tabrika's page. It lets in every program on this computer that ` +
    'uses Tabrika, now and later, in any folder and in the tabs you opened too, without asking you again. An agent you ' +
    'stopped still asks.',
};

/** The page of a local agent let in by it; `tabs`: with the person's own tabs. */
function everyView(browser: string, tabs: boolean): PageView {
  const can = tabs
    ? 'its agents work in any folder, and in the tabs you opened, without asking you again. An agent you stopped still asks.'
    : 'its agents work in any folder without asking you again. One you stopped, or that wants the tabs you opened, still asks.';
  return said(
    `Every agent on this computer can now use ${browser}`,
    `${THIS_COMPUTER} is on: ${can} To switch it off, click the Tabrika icon, or right-click it and choose ` +
      `"${EVERY_BACK}". You can close this tab.`,
  );
}

/** A link of a hub the person saved and that is off in this profile (0.20.0). */
function hubOffView({ name, host }: { name: string; host: string }): PageView {
  return {
    ...said(
      `This link is from ${name} (${host}), which is off in this browser`,
      'You can close this tab. To use the link here, switch the hub on, then open the link again.',
    ),
    lead:
      `Nothing was paired, and ${name} was told nothing. Switched on, its agents may ask to use this browser: you still ` +
      'answer each link, and choose its sites.',
    hub: 'Open this hub',
  };
}

/** What an Allow gave (0.19.0): what the agent does on its sites, and the sites it is asked about once more, those at
 * Change whose second question the person's own tick does not skip, nor was answered since. */
function allowedText(prompt: PagePrompt & { sites: Site[] }): string {
  const { does, text } = doesText(prompt.sites);
  const changed = hostsOf(prompt.sites, true);
  const waiting = changed.filter((host) => prompt.answered?.includes(host) !== true);
  const skipped = waiting.filter((host) => prompt.skipped?.includes(host) === true);
  const asked = waiting.filter((host) => !skipped.includes(host));
  return [
    `${does} ${text}. It works in background tabs.`,
    ...(skipped.length === 0 ? [] : [`No second question on ${hostsText(skipped)}.`]),
    ...(asked.length === 0 ? [] : [`You are asked once more at its first change on ${hostsText(asked)}.`]),
  ].join(' ');
}

/** A remote link's card, with what the person typed and picked: Allow turns on only once the card offers it, `ARM_MS`
 * after it first did, with a site kept and a new agent's name the page checked. */
function cardPage(model: PageModel, state: CardShown | 'code-wrong', now: Date): PageView {
  const prompt: PagePrompt = { ...(model.prompt ?? { tabId: -1, link: '' }), state };
  const card = cardFor(prompt, now) ?? cardFor({ ...prompt, state: 'signature-bad' }, now);
  if (card === undefined) return said('Checking this link…', '');
  const checking = model.checking !== undefined;
  const chosen =
    card.choice === true && namesSites(prompt) && model.choice !== undefined
      ? siteChoice(prompt, model.choice)
      : undefined;
  const answer = card.allow ? cardAllow(model, prompt) : undefined;
  const arming = model.armsAt !== undefined && now.getTime() < model.armsAt;
  const nameWrong = card.name !== undefined && (model.nameWhy !== undefined || !model.name);
  const hint =
    !card.allow || answer !== undefined
      ? undefined
      : !card.offers
        ? card.hint
        : chosen?.allowed === false
          ? PICK_ONE
          : nameWrong
            ? 'Pick another name to turn on Allow'
            : card.hint;
  return {
    title: card.title,
    ...(card.calls === undefined ? {} : { calls: card.calls }),
    ...(card.lead === undefined
      ? {}
      : card.tone === 'card'
        ? { lead: card.lead }
        : { notice: { tone: card.tone, text: card.lead } }),
    ...(card.code === undefined
      ? {}
      : {
          code: {
            label: card.code.label,
            value: model.typed ?? '',
            matched: card.code.matched,
            locked: card.code.matched || checking,
            ...(checking
              ? { note: 'Checking the code…' }
              : card.code.note === undefined
                ? {}
                : { note: card.code.note }),
          },
        }),
    ...(card.name === undefined
      ? {}
      : {
          name: {
            value: model.name ?? card.name.first,
            taken: model.prompt?.taken ?? [],
            unchecked: model.nameChecked !== true,
            ...(model.nameWhy === undefined ? {} : { why: model.nameWhy }),
          },
        }),
    ...(chosen === undefined ? {} : { choice: chosen.view }),
    detail: card.detail,
    ...(hint === undefined ? {} : { hint }),
    ...(card.allow ? { allow: 'Allow' } : {}),
    ...(card.refuse ? { refuse: 'Refuse' } : {}),
    ...(card.different === undefined ? {} : { different: card.different }),
    allowOff: answer === undefined || arming,
    ...(arming && answer !== undefined && model.armsAt !== undefined ? { wakeAt: model.armsAt } : {}),
    ...(card.code !== undefined && !card.code.matched ? { focus: 'code' as const } : {}),
    locked: false,
  };
}

/** The card before an agent's first change on a site (0.13.0), from a click on its notification, and how it ended:
 * Allow turns on `ARM_MS` after the card shows (`armsAt` while it waits). `by` (0.23.0): the device it was answered on.
 * Undefined for a state it does not draw. */
function firstWriteView(
  shown: PageShown,
  {
    agent,
    browser,
    site,
    until,
    by,
  }: { agent: string; browser: string; site: string; until: string; by: string | undefined },
  armsAt: number | undefined,
): PageView | undefined {
  switch (shown) {
    case 'first-write':
      return {
        ...said(`${agent} wants to change ${site}`, ''),
        lead: `In ${browser}. Until now it could only look.`,
        notice: {
          tone: 'warning',
          head: `It could then act as you there until ${until}`,
          text: 'It could save, edit and delete. Without an answer in 5 minutes, it stays read-only and asks again later.',
        },
        allow: 'Allow changes',
        refuse: 'Keep it read-only',
        allowOff: armsAt !== undefined,
        ...(armsAt === undefined ? {} : { wakeAt: armsAt }),
      };
    case 'allowed':
      if (by !== undefined)
        return said(
          `Answered from ${by}`,
          `${agent} can now change things on ${site}, until its access ends at ${until}. You can close this tab. If ` +
            "that was not you, right-click the Tabrika icon and choose End, then remove that device on Tabrika's page.",
        );
      return said(
        `${agent} can now change things on ${site}.`,
        `Until its access ends at ${until}. You can close this tab.`,
      );
    case 'refused':
      if (by !== undefined)
        return said(
          `Answered from ${by}`,
          `${agent} can still only look at ${site}. It was told. You can close this tab.`,
        );
      return said(`${agent} can still only look at ${site}.`, 'It was told. You can close this tab.');
    case 'expired':
      return said(
        `No answer, so ${agent} can still only look at ${site}.`,
        'It was told, and asks again the next time it tries to change something there. You can close this tab.',
      );
    case 'unknown':
      return said(`${agent}'s access has ended.`, 'Nothing changed. You can close this tab.');
    case 'confirming':
      return said(CONFIRMING, 'Nothing changes until you do.');
    case 'failed':
      return said(
        `Not confirmed, so ${agent} can still only look at ${site}.`,
        'Nothing changed. It can ask again the next time it tries to change something there. You can close this tab.',
      );
    case 'unavailable':
      return said(
        UNAVAILABLE,
        `To allow it without that: right-click the Tabrika icon and untick ${OS_CHECK_TITLE}. This card then asks again.`,
      );
    case 'holding':
      return said(
        'Waiting for Tabrika to answer…',
        'Your Allow goes once it does, and nothing changes until then. If this stays, check that Tabrika runs ' +
          '(tabrika status in a terminal).',
      );
    default:
      return undefined;
  }
}

/** The line under an ask that names no sites (an older agent's, while the relay still takes one). */
function olderAskDetail(agent: string, host: string | undefined): string {
  return host === undefined
    ? 'Nothing happens until you click Allow. Refuse, or closing this tab, gives it nothing.'
    : `${agent} works from another computer, through ${host}. Nothing happens until you click Allow; Refuse, or ` +
        'closing this tab, gives it nothing.';
}

/** A page with a title and a line under it, and no button. */
function said(title: string, detail: string): PageView {
  return { title, detail, allowOff: false, locked: false };
}

/** Why Allow is off while every site is off. */
const PICK_ONE = 'Turn on at least one site, or Refuse';

/** The sites with the person's picks, the length menu, what changed, and the sentence beside Allow; `allowed`: what
 * Allow would send holds a site. */
function siteChoice(
  prompt: PagePrompt & { sites: Site[] },
  choice: GrantChoice,
): { view: NonNullable<PageView['choice']>; allowed: boolean } {
  const ask = askOf(prompt);
  const sites = [...ask.sites].sort(byHost).map(({ host, write }): SiteRow => {
    const picked = choice.sites.find((each) => each.host === host);
    const access = accessOf(picked);
    return {
      host,
      access,
      askedChange: write,
      ...(onOwnNetwork(host) ? { note: OWN_NETWORK_WORDS } : {}),
      ...(access === 'change' && ask.writeNow === true
        ? { skip: { text: SKIP_WORDS, ticked: picked?.writeNow === true } }
        : {}),
    };
  });
  const changed = changeText(ask, choice);
  const grant = narrow(ask, choice);
  return {
    view: {
      sites,
      words: ask.sites.some(({ write }) => write) ? `${CHANGE_WORDS} ${READ_WORDS}` : READ_WORDS,
      lengths: lengthMenu(ask.askedForMs),
      forMs: choice.forMs,
      length: lengthText(choice.forMs),
      ...(changed === undefined ? {} : { changed }),
      ...(grant === undefined ? {} : { summary: allowText(grant, prompt) }),
    },
    allowed: grant !== undefined,
  };
}

/** The ask of a link that names its sites: the sites with the person's picks, the length menu, and what changed. */
function siteAsk(prompt: PagePrompt & { sites: Site[] }, choice: GrantChoice): PageView {
  const agent = prompt.agent ?? 'The agent';
  const { view, allowed } = siteChoice(prompt, choice);
  const detail =
    prompt.host === undefined
      ? 'It works in background tabs in a collapsed tab group, which close when its pairing ends. Nothing happens until you ' +
        'click Allow; Refuse, or closing this tab, gives it nothing.'
      : `${agent} works from another computer, through ${prompt.host}. Nothing happens until you click Allow; Refuse, ` +
        'or closing this tab, gives it nothing.';
  return {
    title: `${agent} wants to use your browser`,
    choice: view,
    detail,
    ...(allowed ? {} : { hint: PICK_ONE }),
    allow: 'Allow',
    refuse: 'Refuse',
    allowOff: !allowed,
    locked: false,
  };
}
