// What a device that signed in sees of this computer (0.22.0): its browsers, the links that wait on the person, the
// agents that work in those browsers, and the devices of this hub. Of this hub alone, and never a browser's account, an
// install id or an email: a browser has the name its extension says, and an id that connection's own.
import type { AllowState } from './allow-state.ts';
import { TALK_MAX, type TalkHome } from './device-talk.ts';
import type { Placed, Visit } from './device-visit.ts';
import { browserText } from './devices.ts';
import type { Pairing } from './pairing.ts';

/** The most sites a pairing names there, and the most entries of one list. */
const SITES_SHOWN = 6;
const LIST_MAX = 100;
/** Room beside the lists, for the rest of the message. */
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

/** All of it, whole. A list too long for one message loses its sites first, then its last entries. */
export function homeView(
  placed: Placed,
  visit: Visit,
  allow: AllowState,
  waiting: readonly TalkHome['waiting'][number][],
): TalkHome {
  const { home, device } = placed;
  const names = browserNames(placed, visit);
  const open = new Set([...visit.facts.keys()].map(({ install }) => install));
  const works = workingFor(placed, allow).slice(0, LIST_MAX);
  const view = (sites: number, count: number): TalkHome => ({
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
  });
  const fits = (one: TalkHome): boolean => Buffer.byteLength(JSON.stringify(one)) <= TALK_MAX - SPARE;
  for (const sites of [SITES_SHOWN, 2, 0]) {
    const one = view(sites, works.length);
    if (fits(one)) return one;
  }
  let count = works.length;
  while (count > 0 && !fits(view(0, count))) count -= 1;
  return view(0, count);
}
