// What the home page (home-page.ts, with the dialogs of hub-dialog.ts) runs of extension/src/home-view.ts and hub-view.ts,
// which the extension's own compile puts beside the page as home-view.js and hub-view.js, and of extension/src/pairing.ts
// (pairing.js), whose words for a time it uses: the page states the parts it reads itself. test/home-view.test.ts and
// test/home-hubs.test.ts hold the files to them.

/** The background's answer to `home`, and the page's state: the page reads nothing in either, and passes them on. */
export type State = { readonly link: string };
export type Model = { readonly said: string; readonly trouble?: string };

/** What the person asked with a click (home.ts, `HomeAction`). */
export type Action =
  | { kind: 'homeAnswer'; pairing: string; site: string; until: string; allow: boolean }
  | { kind: 'homeStop'; pairing: string }
  | { kind: 'homeStopLocal'; agent: string }
  | { kind: 'homeStopAll' }
  | { kind: 'homeHub'; hub: string; on: boolean }
  | { kind: 'homeOwnTabs'; on: boolean }
  | { kind: 'homeForget'; what: 'key' | 'asker' | 'local'; which: string }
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
  left?: string;
  answers?: { allow: Button; keep: Button };
}

export interface Agent {
  key: string;
  name: string;
  until?: string;
  lines: string[];
  stop?: Button & { action: Extract<Action, { kind: 'homeStop' | 'homeStopLocal' }> };
}

export interface Known {
  key: string;
  name: string;
  text: string;
  path?: string;
  what: 'key' | 'asker' | 'local';
  which: string;
  forget: Button;
}

export interface View {
  said: string;
  notice?: { title?: string; text: string };
  turn?: { text: string; href: string; waits?: string };
  asks: Ask[];
  working?: { rows: Agent[]; none?: string; stopAll?: Button };
  known: Known[];
  settings?: {
    typed: string;
    own: string;
    check?: { on: boolean; busy: boolean; text: string };
    version: string;
  };
  wakeAt?: number;
}

/** The parts of home-view.ts the page runs. */
export interface Logic {
  HOME_START: Model;
  HOME_AT: string;
  hubAddress(id: string): string;
  homeRead(model: Model, given: State | null | undefined, now: number): Model;
  homePress(model: Model, action: Action, now: number): { model: Model; send?: Action };
  homePressed(model: Model, action: Action, result: unknown): Model;
  homeView(model: Model, now: number, when: (iso: string, now: Date) => string, address: string): View;
}

/** The parts of what the page draws of the hubs (hub-view.ts, `WhoView`, `HubFact`, `HubCardView`, `HubsView`,
 * `HubDialogView`). */
export interface Who {
  key: string;
  name: string;
  text: string;
  label: string;
  hub?: string;
  on: boolean;
  busy: boolean;
}

export interface Fact {
  key: string;
  name: string;
  text: string;
  own?: { label: string; on: boolean; busy: boolean };
}

export interface Hub extends Who {
  facts: Fact[];
  about?: string;
}

export interface Hubs {
  text?: string;
  cards: Hub[];
  changes: boolean;
}

/** A dialog's state, which the page passes on. */
export type HubDialog = { readonly what: 'add' | 'rename' | 'remove'; readonly hub?: { readonly name: string } };

export interface HubDialogView {
  title: string;
  text: string[];
  name?: { wrong?: string };
  host?: { wrong?: string };
  failed?: { head?: string; text: string };
  status?: string;
  press: { text: string; busy: boolean; danger: boolean };
}

/** How the background answered a change of the hubs (home.ts, `HubResult`), as far as the page knows. */
export type HubResult = 'done' | 'gone' | 'down' | { why: string } | null | undefined;

/** The parts of hub-view.ts the page runs. */
export interface HubLogic {
  whoView(model: Model, address: string, now: number): Who[];
  hubsCard(model: Model, address: string, now: number): Hubs | undefined;
  hubDialog(model: Model, what: HubDialog['what'], id?: string): HubDialog | undefined;
  hubPress(
    model: Model,
    dialog: HubDialog,
    typed: { name: string; host: string },
  ): { dialog: HubDialog; send?: { kind: string } };
  hubAnswered(dialog: HubDialog, result: HubResult): HubDialog | undefined;
  hubLate(dialog: HubDialog, result: HubResult): string;
  hubDialogView(model: Model, dialog: HubDialog): HubDialogView;
}

/** The function of pairing.ts the page runs. */
export interface Times {
  whenText(iso: string, now?: Date): string;
}
