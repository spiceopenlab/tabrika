// What a device that signed in sees of this computer (0.22.0): its browsers, the links that wait on the person, the
// agents that work in those browsers, the first changes it may answer (0.23.0), and the devices of this hub. Of this hub alone, and never a browser's account, an
// install id or an email: a browser has the name its extension says, and an id that connection's own.
import type { AllowState } from './allow-state.ts';
import { TALK_MAX, type TalkHome, type TalkWrite } from './device-talk.ts';
import type { Placed, Visit } from './device-visit.ts';
import { browserText } from './devices.ts';
import type { Pairing } from './pairing.ts';

/** The most sites a pairing names there, and the most entries of one list. */
const SITES_SHOWN = 6;
const LIST_MAX = 100;
/** Room beside the lists, for the rest of the message: what kind it is, and the device's notifications (0.24.0). */
const SPARE = 256;
/** The longest name, in characters: a number may follow it, and device-talk.ts reads 200 units at most. */
const NAME_MAX = 80;

/** What a browser of no name kept is called. */
const NO_NAME = 'A browser';

/** A name as a device is told it: one line, bounded. */
export const shownName = (name: string): string => [...browserText(name)].slice(0, NAME_MAX).join('').trim();

/** The names of its browsers, as every message to a device says them: a number after one that comes twice. */
export function browserNames({ home, device }: Placed, { facts }: Visit): Map<string, string> {
  const told = new Map([...facts].map(([{ install }, { name }]) => [install, name]));
  const names = new Map<string, string>();
  const taken = new Set<string>();
  for (const install of device.installs) {
    const name = told.get(install) ?? shownName(home.names?.[install] ?? NO_NAME);
    let one = name;
    for (let number = 2; taken.has(one); number += 1) one = `${name} ${number}`;
    taken.add(one);
    names.set(install, one);
  }
  return names;
}

/** The live pairings of its browsers through this hub. */
export const workingFor = ({ home, device }: Placed, { host }: AllowState): Pairing[] =>
  host.pairings
    .allowed()
    .filter(({ remote, install }) => remote?.host === home.host && device.installs.includes(install ?? ''));

/** Those of them this very device's passkey allowed: their first changes are its to answer (0.23.0). */
export const allowedBy = (placed: Placed, allow: AllowState): Pairing[] =>
  workingFor(placed, allow).filter(({ device }) => device?.credential === placed.device.credential);

/** All of it, whole. `writes`: the first changes that wait, the most pressing first, then the last that ended, the
 * newest first. They are there even when there are none: that says the page may answer one. What is too long for one
 * message loses the ended ones first, the oldest of them before, then the sites, then its last entries. */
export function homeView(
  placed: Placed,
  visit: Visit,
  allow: AllowState,
  waiting: readonly TalkHome['waiting'][number][],
  writes: readonly TalkWrite[],
): TalkHome {
  const { home, device } = placed;
  const names = browserNames(placed, visit);
  const open = new Set([...visit.facts.keys()].map(({ install }) => install));
  const works = workingFor(placed, allow).slice(0, LIST_MAX);
  const view = (sites: number, count: number, asks: number): TalkHome => ({
    device: device.name,
    browsers: [...names].map(([install, name]) => ({ id: visit.idOf(install), name, open: open.has(install) })),
    waiting: waiting.slice(0, LIST_MAX),
    working: works.slice(0, count).map((pairing) => {
      const all = pairing.sites ?? [];
      return {
        pairing: pairing.id,
        agent: shownName(pairing.knownAs ?? pairing.agent),
        until: pairing.until ?? '',
        browser: visit.idOf(pairing.install ?? ''),
        sites: all.slice(0, sites),
        ...(all.length > sites ? { more: all.length - sites } : {}),
        ...(pairing.device === undefined ? {} : { from: pairing.device.name }),
      };
    }),
    devices: home.devices
      .filter(({ pending }) => pending === undefined)
      .map((each) => {
        const { credential, name, added, used } = each;
        return { credential, name, added, used, own: each === device };
      }),
    writes: writes.slice(0, asks),
  });
  const fits = (one: TalkHome): boolean => Buffer.byteLength(JSON.stringify(one)) <= TALK_MAX - SPARE;
  const waits = writes.filter(({ state }) => state === 'open').length;
  function* shorter(): Generator<TalkHome> {
    for (let asks = writes.length; asks >= waits; asks -= 1) yield view(SITES_SHOWN, works.length, asks);
    for (const sites of [2, 0]) yield view(sites, works.length, waits);
    for (let count = works.length - 1; count >= 0; count -= 1) yield view(0, count, waits);
    for (let asks = waits - 1; asks > 0; asks -= 1) yield view(0, 0, asks);
  }
  for (const one of shorter()) if (fits(one)) return one;
  return view(0, 0, 0);
}
