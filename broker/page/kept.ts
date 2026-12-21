// What the hub's page keeps in its browser (0.22.0): in the tab, an agent's link the person opened, until the computer
// took it; and for good, where the person's computers are, so that a device that was added finds its own, and which of
// them the person switched its notifications off for (0.24.0). Nothing of an agent, a browser or a person is kept.
// Everything read back is checked again: another page of this hub may have written there.
import { fromBase64url } from '../../extension/src/bytes.ts';
import { isCredential } from '../../extension/src/device-knock.ts';
import { type RemoteLink, remoteFragment } from '../../extension/src/pairing.ts';

/** Where the tab keeps a link, `<id>#<part>`: here.ts, which imports nothing, writes it under this name. */
export const LINK_KEPT = 'tabrika-link';
export const HOMES_KEPT = 'tabrika-homes';
/** The rooms of the computers whose notifications the person switched off in this browser, the last one first. */
export const NOTICES_OFF_KEPT = 'tabrika-notices-off';
const HOMES_MAX = 10;

/** One of the person's computers on this hub: its room, its key there, and the passkey this device was added with. */
export interface Home {
  room: string;
  key: string;
  credential: string;
}

/** A browser's own storage; each call may throw where it keeps nothing for this page. */
export interface Shelf {
  getItem(name: string): string | null;
  setItem(name: string, text: string): void;
  removeItem(name: string): void;
}

const [ROOM_BYTES, KEY_BYTES] = [16, 32];

function homeIn(value: unknown): Home | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const { room, key, credential } = value as Record<string, unknown>;
  if (fromBase64url(room)?.length !== ROOM_BYTES || fromBase64url(key)?.length !== KEY_BYTES) return undefined;
  return isCredential(credential) ? { room: room as string, key: key as string, credential } : undefined;
}

export class Kept {
  readonly #tab: Shelf;
  readonly #browser: Shelf;

  /** The tab's storage, and the browser's. */
  constructor(tab: Shelf, browser: Shelf) {
    this.#tab = tab;
    this.#browser = browser;
  }

  /** The link this tab opened; undefined with none, or one that is not whole. */
  link(): RemoteLink | undefined {
    const [, id, part] = /^([A-Za-z0-9_-]{22})#(.+)$/.exec(this.#read(this.#tab, LINK_KEPT)) ?? [];
    const said = part === undefined ? undefined : remoteFragment(part);
    return id === undefined || said === undefined ? undefined : { id, ...said };
  }

  forgetLink(): void {
    try {
      this.#tab.removeItem(LINK_KEPT);
    } catch {}
  }

  /** The computers this device was added to, the last one first. */
  homes(): Home[] {
    let all: unknown;
    try {
      all = JSON.parse(this.#read(this.#browser, HOMES_KEPT));
    } catch {
      return [];
    }
    if (!Array.isArray(all)) return [];
    return all
      .slice(0, HOMES_MAX)
      .map(homeIn)
      .filter((home) => home !== undefined);
  }

  /** Keeps a computer, first. One it had with the same room had another passkey, which this one takes the place of. */
  keep(home: Home): void {
    this.#write([home, ...this.homes().filter(({ room }) => room !== home.room)]);
  }

  forget({ room }: Home): void {
    this.#write(this.homes().filter((each) => each.room !== room));
  }

  /** Whether the person switched off the notifications of that computer in this browser, on this page or another. */
  noticesOff(room: string): boolean {
    return this.#offs().includes(room);
  }

  /** Keeps what the person switched them to: no page makes them anew by itself for a computer they switched off. */
  wantNotices(room: string, on: boolean): void {
    const others = this.#offs().filter((each) => each !== room);
    const offs = on ? others : [room, ...others].slice(0, HOMES_MAX);
    try {
      if (offs.length === 0) this.#browser.removeItem(NOTICES_OFF_KEPT);
      else this.#browser.setItem(NOTICES_OFF_KEPT, JSON.stringify(offs));
    } catch {}
  }

  #offs(): string[] {
    let all: unknown;
    try {
      all = JSON.parse(this.#read(this.#browser, NOTICES_OFF_KEPT));
    } catch {
      return [];
    }
    if (!Array.isArray(all)) return [];
    return all.filter((room): room is string => fromBase64url(room)?.length === ROOM_BYTES).slice(0, HOMES_MAX);
  }

  #read(from: Shelf, name: string): string {
    try {
      return from.getItem(name) ?? '';
    } catch {
      return ''; // a browser that keeps nothing for this page
    }
  }

  #write(homes: readonly Home[]): void {
    try {
      if (homes.length === 0) this.#browser.removeItem(HOMES_KEPT);
      else this.#browser.setItem(HOMES_KEPT, JSON.stringify(homes.slice(0, HOMES_MAX)));
    } catch {}
  }
}
