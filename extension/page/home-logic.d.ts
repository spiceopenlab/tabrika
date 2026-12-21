// What the home page (home-page.ts) runs of extension/src/home-view.ts, which the extension's own compile puts beside
// the page as home-view.js, and of extension/src/pairing.ts (pairing.js), whose words for a time it uses: the page
// states the parts it reads itself. test/home.test.ts holds both files to them.

/** The background's answer to `home`, and the page's state: the page reads nothing in either, and passes them on. */
export type State = { readonly link: string };
export type Model = { readonly said: string };

/** What the person asked with a click (home.ts, `HomeAction`). */
export type Action =
  | { kind: 'homeAnswer'; pairing: string; site: string; until: string; allow: boolean }
  | { kind: 'homeStop'; pairing: string }
  | { kind: 'homeStopAll' }
  | { kind: 'homeForget'; what: 'key' | 'local'; which: string }
  | { kind: 'homeCheck'; on: boolean }
  | { kind: 'homeName'; name: string };

/** A button: `off` for an Allow that showed a moment ago, `busy` once it was used. */
export interface Button {
  off: boolean;
  busy: boolean;
}

/** The parts of what the page draws (home-view.ts, `AskView`, `AgentView`, `KnownView`, `HomeView`). */
export interface Ask {
  key: string;
  pairing: string;
  site: string;
  until: string;
  about: string;
  title: string;
  text: string;
  answers?: { allow: Button; keep: Button };
}

export interface Agent {
  key: string;
  name: string;
  until?: string;
  text: string;
  stop?: Button & { pairing: string };
}

export interface Known {
  key: string;
  name: string;
  text: string;
  what: 'key' | 'local';
  which: string;
  forget: Button;
}

export interface View {
  lead: string;
  said: string;
  notice?: { title: string; text: string };
  asks?: { title?: string; rows: Ask[] };
  working?: { rows: Agent[]; none?: { title: string; text?: string }; stopAll?: Button };
  known: Known[];
  settings?: { typed: string; hint: string; check?: { on: boolean; busy: boolean; text: string }; version: string };
  wakeAt?: number;
}

/** The parts of home-view.ts the page runs. */
export interface Logic {
  HOME_START: Model;
  HOME_AT: string;
  homeRead(model: Model, given: State | null | undefined, now: number): Model;
  homePress(model: Model, action: Action, now: number): { model: Model; send?: Action };
  homePressed(model: Model, action: Action, result: unknown): Model;
  homeView(model: Model, now: number, when: (iso: string, now: Date) => string): View;
}

/** The function of pairing.ts the page runs. */
export interface Times {
  whenText(iso: string, now?: Date): string;
}
