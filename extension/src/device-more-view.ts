// The words of the home page on the phones and other browsers of a hub: the line of each, with when it was last used, and
// what one may do (0.22.0): whether it may allow an agent this browser does not know, and the agents it allowed, asked
// about as it is removed. device-view.ts makes the page's view of them; no browser call here, so the tests run it in
// Node.
import type { HomeDevice, HomeState, HomeSwitch } from './home.ts';
import { dayText, hubLabel, plain } from './home-view.ts';

const AGENT_MAX = 64;
const BROWSER_MAX = 120;
export const EMAIL_MAX = 254;

const CONFIRM = 'Confirm on this computer with Touch ID, your password or Windows Hello.';

const ALLOWS = "Open an agent's link on one of these to allow it in this browser.";
const FIRST = 'Add your phone or another browser to allow agents from it.';
/** With a relay of 0.21.0, which knows devices but takes no Allow of one. */
const CANNOT = 'To allow an agent from a device, update Tabrika: run in a terminal: tabrika update';

/** What the list says above its rows. While the relay is away nothing says whether it could. */
export function whatText({ devices, link }: HomeState): string {
  if (link === 'up' && devices?.allow !== true) return CANNOT;
  return devices === undefined || devices.list.length === 0 ? FIRST : ALLOWS;
}

/** A hub's name in a sentence, once there is another one saved to tell it from. */
const hubNamed = ({ hubs }: HomeState, id: string): string | undefined =>
  hubs.length > 1 ? hubLabel(hubs, id) : undefined;

/** When a device was last used, after a comma: it counts as used the day it was added until it is. */
function useText({ added, used }: HomeDevice, now: number): string {
  if (used === undefined) return '';
  if (used === added) return ', not used yet';
  const today = new Date(used).toDateString() === new Date(now).toDateString();
  return `, last used ${today ? 'today' : dayText(used, now)}`;
}

const LOST = 'no longer knows this computer. Remove it, then add it again.';

/** Where a device was added, after "added": in this browser, in another one by its name, or nothing while that is not
 * known. */
export function placeText({ addedIn }: HomeDevice, { browser }: HomeState): string {
  const from = addedIn === undefined ? '' : plain(addedIn, BROWSER_MAX);
  if (from === '') return '';
  return from === plain(browser.own, BROWSER_MAX) ? ' in this browser' : ` in ${from}`;
}

/** What a device's row says under its name. */
export function lineOf(device: HomeDevice, state: HomeState, now: number): string {
  const email = plain(device.email, EMAIL_MAX);
  const hub = hubNamed(state, device.hub);
  const to = hub === undefined ? '' : ` to ${hub}`;
  if (device.asking === 'trust') return CONFIRM;
  if (device.lost) return `${hub ?? 'Its hub'} ${LOST}`;
  if (device.here === 'yes') return `${email}, added${to} ${dayText(device.added, now)}${useText(device, now)}`;
  if (device.here === 'no') return `${email}${hub === undefined ? '' : `, ${hub}`}, not added here`;
  return `Added${to}${placeText(device, state)} by ${email}. Here too?`;
}

/** The switch of a hub's devices, in words. */
export interface SwitchWords {
  label: string;
  text: string;
}
export function switchWords({ hub, on, asking }: HomeSwitch, state: HomeState): SwitchWords {
  const named = hubNamed(state, hub);
  return {
    label: `New agents may be allowed from a device${named === undefined ? '' : ` of ${named}`}`,
    text:
      asking === true
        ? CONFIRM
        : on
          ? 'On, a device can also allow an agent this browser does not know'
          : 'Off, a device allows only agents this browser knows',
  };
}

/** An agent at work here that a device allowed, and until when. */
export interface AllowedView {
  key: string;
  name: string;
  until: string;
}

/** What says so above them. */
export const allowedText = (count: number): string =>
  count === 1 ? 'It allowed this agent, which works here now:' : 'It allowed these agents, which work here now:';

/** The agents a device allowed that work in this browser now. */
export function allowedBy(
  { hub, credential }: HomeDevice,
  { working }: HomeState,
  now: number,
  when: (iso: string, now: Date) => string,
): AllowedView[] {
  return working.flatMap((each) => {
    if (each.kind !== 'paired' || each.hub !== hub || each.device?.credential !== credential) return [];
    if (Date.parse(each.until) <= now) return [];
    const until = Number.isNaN(Date.parse(each.until)) ? '' : `until ${when(each.until, new Date(now))}`;
    return [{ key: each.pairing, name: plain(each.agent, AGENT_MAX), until }];
  });
}

/** The browser synchronises that passkey: whoever holds the person's other devices may have it. */
export const sharedText = ({ shared }: HomeDevice, allow: boolean): string =>
  shared ? ` Shared with this person's other devices${allow ? ', which can allow agents too' : ''}.` : '';

/** What removing a device does, and the tick that ends what it allowed: in the person's other browsers of this computer
 * too, whose agents this page does not see, so it is offered with none here as well. */
export function removeWords(count: number, allow: boolean): { text: string; stop?: SwitchWords } {
  if (!allow) return { text: 'It goes from every browser of this computer. To use it again, add it again.' };
  return {
    text: 'It can no longer allow or stop agents in any browser of this computer. To use it again, add it again.',
    stop:
      count === 0
        ? {
            label: 'Stop the agents it allowed too',
            text: 'None works in this browser now. Your other browsers may have some.',
          }
        : {
            label: count === 1 ? 'Stop it too' : 'Stop them too',
            text: 'And any it allowed in your other browsers.',
          },
  };
}
