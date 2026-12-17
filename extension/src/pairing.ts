// Pairing links and the End items of the icon's menu (ws#14736). No browser call here, so the tests run it in Node.
import type { PairingItem } from './protocol.ts';

/** A pairing link of a relay on this computer: `http://127.0.0.1:<port>/pair/<id>#<code>`. */
const LINK = /^http:\/\/(?:127\.0\.0\.1|localhost):(\d{1,5})\/pair\/([A-Za-z0-9_-]{22})#([A-Za-z0-9_-]{43})$/;

export interface LinkCheck {
  /** The tab's address, its fragment included. */
  url: string;
  /** The port of the relay this extension is linked to; undefined before the relay said it. */
  port: number | undefined;
  /** The tab is an agent's, or an agent's page opened it. */
  agentTab: boolean;
  /** A debugger is attached to the tab (an agent's, or DevTools). */
  attached: boolean;
}

/** The link's id and code when the tab shows a pairing link of this extension's relay, in a tab of the person that no
 * debugger drives; else undefined, and the extension does nothing with it. */
export function pairingLinkIn({ url, port, agentTab, attached }: LinkCheck): { id: string; code: string } | undefined {
  if (port === undefined || agentTab || attached) return undefined;
  const [, linkPort, id, code] = LINK.exec(url) ?? [];
  if (id === undefined || code === undefined || Number(linkPort) !== port) return undefined;
  return { id, code };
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
  const items = [...list]
    .sort((a, b) => a.until.localeCompare(b.until))
    .map(({ id, agent, until }) => ({
      id: `${END_ITEM}${id}`,
      title: `End ${agent}'s access and close its tabs (until ${whenText(until, now)})`,
    }));
  if (items.length <= TOP_LEVEL_LIMIT) return items;
  const parentId = `${END_ITEM}all`;
  return [{ id: parentId, title: "End an agent's access" }, ...items.map((item) => ({ ...item, parentId }))];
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
