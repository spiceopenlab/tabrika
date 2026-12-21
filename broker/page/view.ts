// What the hub's page shows a device that was added (0.22.0), as plain values: ask-words.ts and visit-words.ts say it for
// each state, visit-page.ts draws it, and the tests read it in Node.
import type { PageView } from '../../extension/src/pairing.ts';

/** What a press does. */
export type Act =
  | { does: 'find' | 'enter' | 'other' | 'again' | 'sign-in' | 'other-email' | 'copy' }
  | { does: 'allow' | 'refuse' | 'list' | 'keep-device' | 'remove' }
  | { does: 'open'; link: string }
  | { does: 'stop'; pairings: readonly string[] }
  | { does: 'ask-removal'; credential: string }
  | { does: 'allow-write' | 'keep-write'; pairing: string; site: string }
  | { does: 'notices'; on: boolean };

/** A button. `key`: what it means; `about`: what of, for a screen reader; `off`: it answers nothing now; `busy`: it was
 * pressed, and waits. */
export interface Press {
  key: string;
  text: string;
  about: string;
  look: 'primary' | 'secondary' | 'ghost' | 'danger';
  off: boolean;
  busy: boolean;
  act: Act;
}

export interface Box {
  tone: 'info' | 'success' | 'warning' | 'danger';
  head?: string | undefined;
  text: string;
}

/** A row of a list: an agent that waits or works, or a device. */
export interface Row {
  key: string;
  name: string;
  badge?: { tone: 'success' | 'neutral'; text: string } | undefined;
  line: string;
  press?: Press | undefined;
}

export interface Lists {
  waiting: Row[];
  working: Row[];
  stopAll?: Press | undefined;
  devices: Row[];
  notices?: NoticesCard | undefined;
}

/** The card of this device's notifications (0.24.0). `toggle`: its switch, not there where they need the page on the
 * Home Screen first; `blocked`: it cannot be turned here; `text`: what to do first; `status`: what is on its way, or,
 * `wrong`, why it was not done and what to do. */
export interface NoticesCard {
  key: string;
  toggle?: { on: boolean; blocked: boolean; hint: string; press: Press } | undefined;
  text?: string | undefined;
  status?: string | undefined;
  wrong: boolean;
}

/** The browsers of the computer: those that may take this Allow, then the others, with why not. */
export interface Browsers {
  picked: string;
  rows: { id: string; text: string; off: boolean; picked: boolean }[];
}

/** An ask of many sites: those folded away, none of them asked at Change, and what they are at. */
export interface Many {
  folded: ReadonlySet<string>;
  text: string;
}

export interface Dialog {
  title: string;
  text: string[];
  failed?: Box | undefined;
  presses: Press[];
}

/** The card of an agent's first change on a site (0.23.0). `failed`: what became of the last answer; `note`: what the
 * press asks next. */
export interface WriteCard {
  key: string;
  title: string;
  lead?: string | undefined;
  failed?: Box | undefined;
  notice?: Box | undefined;
  presses: Press[];
  note?: string | undefined;
  status?: string | undefined;
}

export interface VisitView {
  /** The screen: a new one takes the focus to its title. */
  key: string;
  title: string;
  calls?: string | undefined;
  lead?: string | undefined;
  /** What became of the last try, or what changed; then what the person should know of this state. */
  failed?: Box | undefined;
  notice?: Box | undefined;
  loading: boolean;
  /** The two ways on of a device that was never added. */
  ways: boolean;
  /** Of an open ask, as on the computer's Allow page: the agent's code, a new agent's name, and the sites. */
  code?: PageView['code'] | undefined;
  name?: PageView['name'] | undefined;
  choice?: PageView['choice'] | undefined;
  many?: Many | undefined;
  browsers?: Browsers | undefined;
  lists?: Lists | undefined;
  detail: string[];
  /** Beside the buttons at the bottom: what Allow gives, why it is off, and what is on its way. */
  summary?: { does: string; text: string } | undefined;
  hint?: string | undefined;
  status?: string | undefined;
  /** Every choice waits: the person's answer is on its way. */
  locked: boolean;
  /** Where the focus goes as this shows. */
  focus?: 'code' | undefined;
  /** The buttons at the bottom, and those under the words. */
  bar: Press[];
  buttons: Press[];
  dialog?: Dialog | undefined;
  /** The first changes that wait for this device, above everything else, and how the last ones ended. */
  writes?: WriteCard[] | undefined;
  /** When the page draws again by itself. */
  wakeAt?: number | undefined;
}

export const press = (act: Act, text: string, look: Press['look'], more: Partial<Press> = {}): Press => ({
  ...{ key: act.does, text, about: '', look, off: false, busy: false, act },
  ...more,
});

export const page = (key: string, title: string, more: Partial<VisitView> = {}): VisitView => ({
  ...{ key, title, loading: false, ways: false, detail: [], locked: false, bar: [], buttons: [] },
  ...more,
});
