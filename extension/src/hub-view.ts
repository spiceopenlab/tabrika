// What the home page says of the hubs (0.20.0): who may ask to use this browser, with each hub's switch, the list of the
// hubs in the settings, and the dialogs that add, rename and remove one. No browser call here, so the tests run it in Node, and the page loads the
// built file as it is (page/hub-dialog.ts and page/home-page.ts).
import type { HomeHub, HomeState, HubAction, HubResult } from './home.ts';
import { cleanName, type HomeModel, hubKey, hubLabel, plain, SETTINGS, waiting } from './home-view.js';
import { hubHost } from './hubs.js';

const HOST_MAX = 253;
const AGENT_MAX = 64;
const WHY_MAX = 300;
/** How many agents a sentence names before it counts the rest. */
const NAMED = 3;

/** Names in a sentence: "a", "a and b", "a, b and 9 more". */
function namesText(names: readonly string[]): string {
  const shown = names.length > NAMED ? [...names.slice(0, NAMED - 1), `${names.length - NAMED + 1} more`] : names;
  return shown.length < 2 ? (shown[0] ?? '') : `${shown.slice(0, -1).join(', ')} and ${shown.at(-1)}`;
}

/** The agents at work through a hub in this browser, each once. */
const atWorkThrough = (state: HomeState, hub: string): string[] => [
  ...new Set(
    state.working.flatMap((each) => (each.kind === 'paired' && each.hub === hub ? [plain(each.agent, AGENT_MAX)] : [])),
  ),
];

/** The page's state, once it has one. */
const stateOf = ({ state }: HomeModel): HomeState | undefined => (typeof state === 'string' ? undefined : state);

// ---- who may ask to use this browser -------------------------------------------------------------------------------

/** One who may ask: this computer's own agents, or a saved hub's, with its switch; `text`: how many work now, and what
 * switching it off does to them. An older relay's one hub has no switch, and neither has this computer. */
export interface WhoView {
  key: string;
  name: string;
  text: string;
  /** The hub's id, with its switch. */
  hub?: string;
  on: boolean;
  busy: boolean;
}

/** Who may ask to use this browser, on the page's first view. */
export function whoView(model: HomeModel, address: string, now: number): WhoView[] {
  const state = stateOf(model);
  if (state === undefined || address === SETTINGS) return [];
  const count = (working: number, hub?: string): string => {
    if (state.link !== 'up') return state.link === 'down' ? 'Not connected' : 'Looking for agents…';
    // what switching the hub off does: its agents stop, and this browser forgets its phones and other browsers
    const held = state.devices?.list.some((each) => each.hub === hub && each.here === 'yes') === true;
    const does = [
      ...(hub === undefined || working === 0 ? [] : [`stops ${working === 1 ? 'it' : 'them'}`]),
      ...(held ? ['forgets its devices here'] : []),
    ];
    return `${working === 0 ? 'None' : working} working${does.length === 0 ? '' : `. Switching off ${does.join(' and ')}`}`;
  };
  const here = state.working.filter((each) => each.kind === 'local' || each.hub === undefined).length;
  return [
    { key: 'here', name: 'Agents on this computer', text: count(here), on: true, busy: false },
    ...state.hubs.map(({ id, on }): WhoView => {
      const working = state.working.filter((each) => each.kind === 'paired' && each.hub === id).length;
      return {
        key: hubKey(id),
        name: hubLabel(state.hubs, id),
        text: on ? count(working, id === '' ? undefined : id) : 'Off: its links are refused here',
        ...(id === '' ? {} : { hub: id }),
        on,
        busy: waiting(model, hubKey(id), now),
      };
    }),
  ];
}

// ---- the list of them ----------------------------------------------------------------------------------------------

/** The hubs in the settings. `text`: what a hub is while none is saved, and how to update for a relay that cannot change
 * them; `changes`: the relay takes a change of them now. A list it cannot read is the page's notice (home-view.ts). */
export interface HubsView {
  text?: string;
  rows: { key: string; hub: string; name: string; text: string; about: string }[];
  changes: boolean;
}

const NONE =
  'A hub is a Tabrika server of your own: agents on other computers send you their links through it. Without one, only ' +
  'agents on this computer can use your browser.';
const OLDER = 'To add, rename or remove a hub here, update Tabrika on this computer: run in a terminal: tabrika update';

/** The hubs in the settings; none on the page's first view. */
export function hubsCard(model: HomeModel, address: string): HubsView | undefined {
  const state = stateOf(model);
  if (state === undefined || address !== SETTINGS) return undefined;
  const none = state.hubs.length === 0 && state.unread !== true;
  const text = [...(none ? [NONE] : []), ...(state.older === true ? [OLDER] : [])].join(' ');
  return {
    ...(text === '' ? {} : { text }),
    rows: state.hubs.map((hub) => {
      const host = plain(hub.host, HOST_MAX);
      const name = plain(hub.name, 40) || host;
      const text = name === host ? `${hub.on ? 'On' : 'Off'} in this browser` : host;
      return { key: hubKey(hub.id), hub: hub.id, name, text, about: hubLabel(state.hubs, hub.id) };
    }),
    changes: state.link === 'up' && state.older !== true && state.unread !== true,
  };
}

// ---- the dialogs ---------------------------------------------------------------------------------------------------

/** What a dialog is about, from the click that opened it: `hub` for a rename or a removal, the one the person clicked
 * and as they saw it, whatever becomes of the list meanwhile. */
export interface HubDialog {
  what: 'add' | 'rename' | 'remove';
  hub?: HomeHub;
  /** The change on its way: the address it checks, for an add. */
  sent?: { host?: string };
  /** What is wrong with a field, or why nothing was changed. */
  wrong?: { name?: string; host?: string };
  failed?: { head?: string; text: string };
}

/** What the person typed. */
export interface HubTyped {
  name: string;
  host: string;
}

export interface HubDialogView {
  title: string;
  /** Its paragraphs. */
  text: string[];
  /** The fields it has, with what is wrong with each. */
  name?: { wrong?: string };
  host?: { wrong?: string };
  failed?: { head?: string; text: string };
  /** The change is on its way: what to expect. */
  status?: string;
  press: { text: string; busy: boolean; danger: boolean };
}

/** Opens a dialog: to add a hub, or on the hub whose button was clicked; none when it is gone. */
export function hubDialog(model: HomeModel, what: HubDialog['what'], id?: string): HubDialog | undefined {
  if (what === 'add') return { what };
  const hub = stateOf(model)?.hubs.find((each) => each.id === id);
  return hub === undefined ? undefined : { what, hub };
}

const NO_NAME = 'Give the hub a name.';
const NO_ADDRESS = 'Write an address like tabrika.yourname.com, with no path after it.';

/** The person pressed the dialog's button: the change to send, or what is wrong with what they typed. Nothing while one
 * is on its way. */
export function hubPress(
  model: HomeModel,
  dialog: HubDialog,
  typed: HubTyped,
): { dialog: HubDialog; send?: HubAction } {
  if (dialog.sent !== undefined) return { dialog };
  const { what, hub } = dialog;
  const kept = { what, ...(hub === undefined ? {} : { hub }) };
  const name = cleanName(typed.name);
  if (what === 'add') {
    const host = hubHost(typed.host);
    const saved = stateOf(model)?.hubs.find((each) => each.host === host);
    const wrong = {
      ...(name === '' ? { name: NO_NAME } : {}),
      ...(host === undefined
        ? { host: NO_ADDRESS }
        : saved === undefined
          ? {}
          : { host: `This is ${hubLabel(stateOf(model)?.hubs ?? [], saved.id)}, which you added already.` }),
    };
    if (host === undefined || Object.keys(wrong).length > 0) return { dialog: { ...kept, wrong } };
    return { dialog: { ...kept, sent: { host } }, send: { kind: 'hubAdd', name, host } };
  }
  if (hub === undefined) return { dialog };
  if (what === 'remove') return { dialog: { ...kept, sent: {} }, send: { kind: 'hubRemove', hub: hub.id } };
  if (name === '') return { dialog: { ...kept, wrong: { name: NO_NAME } } };
  return { dialog: { ...kept, sent: {} }, send: { kind: 'hubRename', hub: hub.id, name } };
}

const NOT_SURE = 'Tabrika did not answer. Look at your hubs, then try again.';

/** Why a change was not made, in words; undefined when it was. */
function failureOf(result: HubResult | null | undefined): string | undefined {
  if (result === 'done') return undefined;
  if (result === 'down') return 'Tabrika is not connected, so nothing changed.';
  if (result === 'gone') return 'Nothing changed: that hub is not saved any more.';
  return typeof result === 'object' && result !== null && typeof result.why === 'string'
    ? plain(result.why, WHY_MAX)
    : NOT_SURE;
}

/** The dialog once the change was answered: none when it was made, so it closes; else why not, with what was typed still
 * there. */
export function hubAnswered(dialog: HubDialog, result: HubResult | null | undefined): HubDialog | undefined {
  const why = failureOf(result);
  if (why === undefined) return undefined;
  const { what, hub, sent } = dialog;
  const kept = { what, ...(hub === undefined ? {} : { hub }) };
  // the relay's own words for a server that did not answer as a hub name its address first
  if (sent?.host !== undefined && why.startsWith(`${sent.host} `)) {
    const text = 'Check the address, then try again. Nothing was saved.';
    return { ...kept, wrong: { host: '' }, failed: { head: why.replace(/\.$/, ''), text } };
  }
  return { ...kept, failed: { text: why } };
}

/** What the page says when a change was answered after its dialog was closed: only when nothing came of it, since what
 * did shows. */
export function hubLate(dialog: HubDialog, result: HubResult | null | undefined): string {
  const why = failureOf(result);
  if (why === undefined) return '';
  return dialog.what === 'add' ? `The hub was not added. ${why}` : why;
}

/** What a dialog draws, as things stand now. */
export function hubDialogView(model: HomeModel, dialog: HubDialog): HubDialogView {
  const { what, hub, sent, wrong = {}, failed } = dialog;
  const state = stateOf(model);
  const busy = sent !== undefined;
  const shown = {
    ...(failed === undefined ? {} : { failed }),
    press: { text: '', busy, danger: false },
  };
  const field = (why: string | undefined): { wrong?: string } => (why === undefined ? {} : { wrong: why });
  if (what === 'add') {
    const first = (state?.hubs.length ?? 0) === 0;
    return {
      ...shown,
      title: 'Add a hub',
      text: first
        ? ['It is on in every browser of this computer once added. You can switch it off in each one.']
        : [
            'Keep work and personal agents apart. Neither hub learns about the other.',
            'It is on in this browser once added. In your other browsers, switch it on there.',
          ],
      name: field(wrong.name),
      host: field(wrong.host),
      ...(sent?.host === undefined
        ? {}
        : { status: `Checking that ${sent.host} answers. You may close this: it is added once it does.` }),
      press: { ...shown.press, text: busy ? 'Checking…' : failed === undefined ? 'Add' : 'Try again' },
    };
  }
  const label =
    hub === undefined ? '' : hubLabel([...(state?.hubs ?? []).filter(({ id }) => id !== hub.id), hub], hub.id);
  if (what === 'rename')
    return {
      ...shown,
      title: `Rename ${label}`,
      text: ['Only your browsers show this name. The hub and its agents never see it.'],
      name: field(wrong.name),
      press: { ...shown.press, text: busy ? 'Saving…' : 'Save' },
    };
  const working = state === undefined || hub === undefined ? [] : atWorkThrough(state, hub.id);
  const host = plain(hub?.host ?? '', HOST_MAX);
  return {
    ...shown,
    title: `Remove ${label}?`,
    text: [
      working.length === 0
        ? 'No agent works through it in this browser now. One at work through it in another browser stops.'
        : `This stops ${namesText(working)}, and any agent at work through it in another browser.`,
      `Links of ${host} are refused in every browser of this computer from then on. The server at ${host} stays as it ` +
        'is: Tabrika only forgets it.',
      ...(state?.devices?.list.some((each) => each.hub === hub?.id) === true
        ? ['The phones and other browsers added to it are removed too.']
        : hub?.on === false && state?.devices?.how === undefined
          ? ['A phone or another browser added to it is removed too.'] // off here, this browser lists none of them
          : []),
    ],
    press: { text: busy ? 'Removing…' : 'Remove', busy, danger: true },
  };
}
