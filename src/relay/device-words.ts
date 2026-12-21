// What a person reads of the devices of their hubs (0.21.0): why a change was not made, why an invite ended, and what the
// computer's own prompt asks. Each is one plain sentence that says who does what next, and none repeats a word of a hub's
// or a device's but the names the person knows them by.
import { DEVICES_MAX } from './devices.ts';
import type { HomeHub } from './home-hub.ts';
import { MeetingPointError } from './remote.ts';

/** A change that was not made; its message is the sentence for the person. */
export class DeviceError extends Error {}

/** Where a hub's owner reads how to set its server up. */
const HOW = 'broker/README.md says how';

export const UNREAD_WHY = 'Tabrika cannot read its list of devices on this computer now, so it changed nothing.';
export const NOT_SAVED_WHY = 'Tabrika could not save the change on this computer.';
export const UNKNOWN_WHY = 'Tabrika did not understand that change.';
export const BUSY_WHY = 'Other changes are waiting: answer the prompt on your computer first.';
export const ASKING_WHY = 'This is being asked already: answer the prompt on your computer first.';
export const STOPPED_WHY = 'It was stopped before your computer confirmed it.';
export const NOT_CONFIRMED_WHY = 'Your computer did not confirm it, so nothing was changed.';
export const CANNOT_ASK_WHY =
  'Your computer cannot ask Touch ID, its password or Windows Hello now, and this always asks: nothing was changed.';
export const NO_INVITE_WHY = 'No invite is open in this browser for that hub.';
export const NO_KNOCK_WHY = 'That device no longer waits: open the link on it again.';
export const KNOWN_WHY = 'That device was added already.';
export const NO_DEVICE_WHY = 'That device is not in the list any more.';
export const LATE_WHY = 'The 5 minutes passed, so no device was added.';
export const FLOOD_WHY = 'Too many devices tried this code, so it was stopped and no device was added.';
export const REPLACED_WHY = 'Another browser started adding a device to this hub, so this one stopped.';
export const REMOVED_WHY = 'The last device of this hub was removed, so this one stopped too: add it again.';
export const HUB_GONE_WHY = 'That hub is not saved any more, so no device was added.';
export const FULL_WHY = `This hub has ${DEVICES_MAX} devices already, the most Tabrika keeps: remove one first.`;
export const MANY_BROWSERS_WHY = 'Too many browsers hold that device: remove it, then add it again.';
export const CLOSED_WHY = 'The hub closed this invite, so no device was added: start again.';
export const lostWhy = (hub: string): string =>
  `${hub} no longer knows this computer: remove its devices here, then add them again.`;
export const silentWhy = (hub: string): string => `${hub} did not answer: try again, or ask its owner.`;
export const busyWhy = (hub: string): string => `${hub} is busy: wait a minute, then try again.`;
export const failedWhy = (hub: string): string => `${hub} had a problem: try again in a minute, or ask its owner.`;
export const otherWhy = (hub: string): string => `${hub} did not answer as a Tabrika hub does: ask its owner.`;
export const olderWhy = (hub: string): string =>
  `${hub} is too old to add a device: its owner must update its server first (${HOW}).`;
export const noEmailWhy = (hub: string): string =>
  `${hub} is not ready for devices: its owner must first set who may sign in by email (${HOW}).`;
export const noKeysWhy = (hub: string): string =>
  `${hub} cannot check who signs in: its owner must correct its email sign-in (${HOW}), or try again in a minute.`;

/** Why a pairing ended (0.22.0): the person pressed Stop on a device, or removed the device that allowed it with "Stop
 * them too". */
const STOPPED_FROM = 'stopped from ';
export const stoppedFrom = (device: string): string => `${STOPPED_FROM}${device}`;
export const isStoppedFrom = (why: string | undefined): boolean => why?.startsWith(STOPPED_FROM) === true;
export const DEVICE_REMOVED = 'the person removed the device that allowed it';

/** What the computer's prompt says before an invite, before a second browser takes a device, and before a browser lets a
 * hub's devices allow agents it does not know (0.22.0). */
export const addText = (hub: string): string => `Add a device to ${hub}?`;
export const trustText = (device: string, browser: string): string => `Keep ${device} in ${browser} too?`;
export const newAgentsText = (browser: string): string => `Let a device allow new agents in ${browser}?`;

/** Whether the hub's own page is ready for devices, which only its owner can see to; read before the person is asked for
 * anything. */
export async function hubReady(name: string, hub: HomeHub): Promise<void> {
  let about: unknown;
  try {
    about = await hub.about();
  } catch (error) {
    if (error instanceof MeetingPointError && error.status === 404) throw new DeviceError(olderWhy(name));
    throw new DeviceError(hubWhy(name, error));
  }
  const { v, devices } = (typeof about === 'object' && about !== null ? about : {}) as Record<string, unknown>;
  if (v === 1 && devices === 'ready') return;
  if (v === 1 && devices === 'no-email') throw new DeviceError(noEmailWhy(name));
  if (v === 1 && devices === 'no-keys') throw new DeviceError(noKeysWhy(name));
  throw new DeviceError(otherWhy(name));
}

/** Why a hub's call failed, for the person: nothing of what it said. */
export function hubWhy(name: string, error: unknown): string {
  const status = error instanceof MeetingPointError ? error.status : 0;
  if (status === 0) return silentWhy(name);
  if (status === 429) return busyWhy(name);
  return status >= 500 ? failedWhy(name) : otherWhy(name);
}
