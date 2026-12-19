// Pairing links, the words of the consent page, the local agents the person allowed, and the End and Forget items of
// the icon's menu. No browser call here, so the tests run it in Node.
import type { PairingItem } from './protocol.ts';

/** A pairing link of a relay on this computer: `http://127.0.0.1:<port>/pair/<id>#<code>`. */
const LINK = /^http:\/\/(?:127\.0\.0\.1|localhost):(\d{1,5})\/pair\/([A-Za-z0-9_-]{22})#([A-Za-z0-9_-]{43})$/;

/** A remote link: `https://<meeting point>/pair/<id>#<code>.<agent>.<seconds>`, the meeting point being the one the
 * person deployed and saved (`tabrika meeting-point`): Tabrika names none of its own. The agent's name and the
 * pairing's length ride in the fragment, which no server sees, and are bound into the first connection's key: a link
 * edited to show another name or length never pairs. */
const REMOTE = /^https:\/\/([A-Za-z0-9.-]+)\/pair\/([A-Za-z0-9_-]{22})#([^#]+)$/;
const FRAGMENT = /^([A-Za-z0-9_-]{43})\.([A-Za-z0-9_-]{1,64})\.(\d{2,6})$/;

/** A remote pairing's link, as the agent makes it and the browser reads it. */
export interface RemoteLink {
  id: string;
  code: string;
  agent: string;
  /** How long it lasts once allowed: whole seconds, from 1 minute to 7 days. */
  forMs: number;
}

/** The code, agent and length a remote link's fragment holds; undefined when it is not one. */
export function remoteFragment(fragment: string): Omit<RemoteLink, 'id'> | undefined {
  const [, code, agent, seconds] = FRAGMENT.exec(fragment) ?? [];
  if (code === undefined || agent === undefined || seconds === undefined) return undefined;
  const forMs = Number(seconds) * 1000;
  if (forMs < 60_000 || forMs > 7 * 24 * 60 * 60_000) return undefined;
  return { code, agent, forMs };
}

/** A remote link's address. */
export function remoteLinkText({ id, code, agent, forMs }: RemoteLink, host: string): string {
  return `https://${host}/pair/${id}#${code}.${agent}.${Math.round(forMs / 1000)}`;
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

/** A link the extension takes: a local one of its relay, or a remote one (`remote` set). */
export interface OpenedLink {
  id: string;
  code: string;
  remote?: { agent: string; forMs: number; host: string };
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
  return { id: remoteId, code: parts.code, remote: { agent: parts.agent, forMs: parts.forMs, host: meetingPoint } };
}

/** The menu id of a pairing's End item. */
export const END_ITEM = 'tabrika-end:';

/** Chrome's limit on items at the top of an icon's menu (contextMenus.ACTION_MENU_TOP_LEVEL_LIMIT). */
const TOP_LEVEL_LIMIT = 6;

export interface MenuItem {
  id: string;
  title: string;
  parentId?: string;
}

/** The icon menu's items: one End per pairing, soonest end first; past Chrome's limit they go under one parent item. */
export function endItems(list: readonly PairingItem[], now = new Date()): MenuItem[] {
  const items = flatEnds(list, now);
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

/** The icon menu's items: one End per pairing, soonest end first, then one Forget per local agent the person allowed,
 * by name. Past Chrome's limit of 6 at the top, a kind goes under one parent item. */
export function menuItems(list: readonly PairingItem[], local: LocalAgents, now = new Date()): MenuItem[] {
  const ends = flatEnds(list, now);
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
  if (ends.length + forgets.length <= TOP_LEVEL_LIMIT) return [...ends, ...forgets];
  if (forgets.length === 0) return endParent();
  if (ends.length + 1 <= TOP_LEVEL_LIMIT) return [...ends, ...forgetParent()];
  if (forgets.length + 1 <= TOP_LEVEL_LIMIT) return [...endParent(), ...forgets];
  return [...endParent(), ...forgetParent()];
}

/** The End items, soonest end first, none under a parent. */
function flatEnds(list: readonly PairingItem[], now: Date): MenuItem[] {
  return [...list]
    .sort((a, b) => a.until.localeCompare(b.until))
    .map(({ id, agent, until }) => ({
      id: `${END_ITEM}${id}`,
      title: `End ${agent}'s access and close its tabs (until ${whenText(until, now)})`,
    }));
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
 * the next step (`connecting` or `check` after Allow) or how it ended, shows at once. The page runs this very code
 * (extension/page/pairing.d.ts). */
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
