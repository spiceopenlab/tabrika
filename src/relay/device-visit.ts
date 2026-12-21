// One connection of a device the person added, once it says it was (0.22.0): what device-visits.ts, device-links.ts and
// device-home.ts share of it, and the few rules each of them reads. The passkey's answers are checked by
// extension/src/webauthn.ts, over the texts of extension/src/device-allow.ts.
import { randomBytes } from 'node:crypto';
import type { Signing } from '../../extension/src/device-allow.ts';
import type { Passkey } from '../../extension/src/webauthn.ts';
import type { Browser } from './browser.ts';
import type { LinkLook } from './device-look.ts';
import type { HeldDevice, Home } from './devices.ts';
import type { DeviceConnection } from './home-room.ts';
import { madeSince } from './made-since.ts';

/** The first extension that takes an Allow from a device, and the requests about one. */
const ALLOWS_SINCE = '0.22.0';
export const takesDevices = (browser: Browser): boolean =>
  browser.install !== '' && madeSince(browser.version, ALLOWS_SINCE);

/** The first extension whose agents' first changes the device that allowed them may answer, and the requests about one. */
const WRITES_SINCE = '0.23.0';
export const answersWrites = (browser: Browser): boolean =>
  browser.install !== '' && madeSince(browser.version, WRITES_SINCE);

/** What a browser says of itself to a device: what it is called there, never with its account, and whether the device
 * may allow an agent it does not know. */
export interface Facts {
  name: string;
  newAgents: boolean;
}

/** What the browsers of a device said of themselves to it: on a connection of its, or asked for one that has none. */
export interface Said {
  readonly facts: ReadonlyMap<Browser, Facts>;
}

/** A device as the list holds it now, with its home. */
export interface Placed {
  home: Home;
  device: HeldDevice;
}

export class Visit {
  readonly connection: DeviceConnection;
  readonly room: string;
  /** The hash of its channel's handshake, and the passkey that signed in on it. */
  h = '';
  credential = '';
  /** What each browser profile of its device said of itself to it: those that may take its Allow. */
  readonly facts = new Map<Browser, Facts>();
  /** The links open on it, by id, the oldest first. */
  readonly looks = new Map<string, LinkLook>();
  /** The last `home` it was told, and when; whether it may be another now; `ready` once its browsers answered: none is
   * told before. */
  told: string | undefined;
  toldAt = Number.NEGATIVE_INFINITY;
  dirty = false;
  ready = false;
  /** How many answers of its passkey did not hold. */
  wrong = 0;
  /** The address it last gave for its notifications was not taken (0.24.0, device-notices.ts). */
  refused = false;
  private readonly ids = new Map<string, string>();

  constructor(connection: DeviceConnection, room: string) {
    this.connection = connection;
    this.room = room;
  }

  /** This connection's own name of a browser profile, drawn for it: never its install id. */
  idOf(install: string): string {
    const known = this.ids.get(install);
    if (known !== undefined) return known;
    const id = randomBytes(16).toString('base64url');
    this.ids.set(install, id);
    return id;
  }
}

/** The passkey of a device, as its answers are checked. */
export const keyOf = ({ alg, key, count = 0 }: HeldDevice): Passkey => ({ alg, key, count });

/** Whether a count that held is above the one kept now: another answer may have been taken meanwhile. */
export const isLater = (count: number, { count: kept = 0 }: HeldDevice): boolean =>
  (count === 0 && kept === 0) || count > kept;

/** The channel a device signs in, as this computer knows it. */
export const signingOf = ({ h, room, credential }: Visit, { host, key }: Home): Signing => ({
  ...{ host, room, key, h, credential },
});

export const partsOf = (value: unknown): Record<string, unknown> =>
  typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : {};
