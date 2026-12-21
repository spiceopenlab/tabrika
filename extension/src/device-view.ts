// What the home page says of the phones and other browsers added to the hubs that are on (0.21.0): one list of them all,
// wherever the page puts it, and the dialog that adds or removes one, with what each press of a button sends. No browser call here, so the tests run it in
// Node, and the page loads the built file as it is (page/device-parts.ts). A press counts only on a button that has
// said the same for a moment: the pause starts over when the button shows, or means something else. The words on what a
// device may allow (0.22.0) are device-more-view.ts's.
import type { InviteEnd } from './device-invite.ts';
import { DEVICE_NAME_MAX, WRONG_CODES } from './device-knock.ts';
import {
  type AllowedView,
  allowedBy,
  allowedText,
  EMAIL_MAX,
  lineOf,
  placeText,
  removeWords,
  type SwitchWords,
  sharedText,
  switchWords,
  whatText,
} from './device-more-view.ts';
import { isNamed, nameOf } from './devices.ts';
import type { DeviceAction, DeviceResult, HomeAdding, HomeDevice, HomeState } from './home.ts';
import { dayText, HOME_ARM_MS, HOME_BUSY_MS, type HomeModel, hubLabel, plain } from './home-view.ts';

const HUB_NAME_MAX = 40;
const WHY_MAX = 300;
const MINUTE = 60_000;

/** What a press does: asks the background; opens the question whether to remove a device, or which hub one is for, or
 * closes either; ticks whether the agents that device allowed stop too; or copies the invite's link. */
export type DeviceAct =
  | { send: DeviceAction }
  | { remove: HomeDevice }
  | { choose: true }
  | { keep: true }
  | { stops: boolean }
  | { copy: string };
/** What only asks a question on the page, answers it there or takes it back, sends nothing: it needs no pause. */
const sendsNothing = (act: DeviceAct): boolean => !('send' in act || 'copy' in act);

/** A button: `key` is what it means, `about` what of, for a screen reader; `look`, the kit's; `off` while it showed a
 * moment ago, `busy` once it was used. */
export interface DeviceButton {
  key: string;
  text: string;
  about: string;
  look: 'primary' | 'secondary' | 'ghost' | 'danger';
  off: boolean;
  busy: boolean;
  act: DeviceAct;
}

/** What became of a press in the dialog; `nobody`: a code was typed before any device asked. */
type DeviceNote = DeviceResult | 'nobody' | 'silent';

/** What the page itself holds of them: when each button showed, the ones used that wait for their answer, the device
 * whose removal is asked about, as the person saw it, and whether the agents it allowed are to go on (`leaves`), whether
 * it asks which hub a device is for, what became of the last press in the dialog, `of` that question or invite, and the
 * end of the invite whose link was copied, or could not be. */
export interface DevicePage {
  since: Readonly<Record<string, number>>;
  busy: Readonly<Record<string, number>>;
  removing?: HomeDevice;
  leaves?: true;
  choosing?: true;
  note?: { of: string; how: DeviceNote };
  copied?: { until: string; ok: boolean };
}

export const DEVICE_START: DevicePage = { since: {}, busy: {} };

/** A device: one line under its name, Remove beside them, and the answers to a question of its line under them. The
 * question whether to remove it says the rest of what is known of it. */
export interface DeviceRowView {
  key: string;
  name: string;
  /** Its passkey may be on other devices too. */
  shared: boolean;
  line: string;
  answers: DeviceButton[];
  remove?: DeviceButton;
}

/** Something to switch or tick, with what its press does. */
export interface DeviceSwitchView extends SwitchWords {
  key: string;
  on: boolean;
  press: DeviceButton;
}

/** The devices of every hub that is on here, and for each hub with one whether it may allow new agents. */
export interface DeviceListView {
  text: string;
  rows: DeviceRowView[];
  switches: DeviceSwitchView[];
  add?: DeviceButton;
}

/** The dialog. `text`: what a removal does; `agents`: those the device allowed, and `stop`, whether they stop too; `choices`: the hubs a device may be for; `scan`: the link to draw as a QR code and to copy, `aside` once a device
 * waits; `field`: the code to type; `device`: the one its button would add; `status`: what to expect, or what became of
 * the last press. */
export interface DeviceDialogView {
  title: string;
  about: string;
  text?: string;
  agents?: { text: string; rows: AllowedView[] };
  stop?: DeviceSwitchView;
  choices?: DeviceButton[];
  alert?: { tone: 'info' | 'success' | 'danger'; head: string; text: string };
  scan?: { link: string; copy: DeviceButton; copied: string; aside: boolean };
  device?: { name: string; email: string };
  field?: { label: string; hint: string; wrong: string };
  status: string;
  close: DeviceButton;
  press?: DeviceButton;
}

/** What the page draws, with its own state after it, and when a time it shows passes. */
export interface DeviceView {
  page: DevicePage;
  list?: DeviceListView;
  dialog?: DeviceDialogView;
  wakeAt?: number;
}

const stateOf = ({ state }: HomeModel): HomeState | undefined => (typeof state === 'string' ? undefined : state);

/** Makes the buttons of a drawing, and holds when each first showed. */
class Buttons {
  readonly since: Record<string, number> = {};
  private readonly page: DevicePage;
  private readonly now: number;

  constructor(page: DevicePage, now: number) {
    this.page = page;
    this.now = now;
  }

  make(
    key: string,
    [look, text, about]: [look: DeviceButton['look'], text: string, about: string],
    act: DeviceAct,
    busy = false,
  ): DeviceButton {
    const at = this.page.since[key] ?? this.now;
    this.since[key] = at;
    const used = this.page.busy[key];
    const waits = used !== undefined && this.now < used + HOME_BUSY_MS;
    return { key, text, about, look, off: !sendsNothing(act) && this.now < at + HOME_ARM_MS, busy: busy || waits, act };
  }
}

/** What the page draws of the devices at `now`: their list, while the page shows it (`shown`), and the dialog, which
 * shows over any part of the page; `when` says a time (home-view.ts). */
export function deviceView(
  model: HomeModel,
  page: DevicePage,
  shown: boolean,
  now: number,
  when: (iso: string, now: Date) => string,
): DeviceView {
  const state = stateOf(model);
  if (state === undefined) return { page: { ...DEVICE_START } };
  const buttons = new Buttons(page, now);
  const list = shown ? listView(state, now, buttons) : undefined;
  const { adding } = state;
  // an invite comes before the question of another device, which another page of the profile may have open
  const removing = adding === undefined ? standing(state, page.removing) : undefined;
  const choosing = adding === undefined && removing === undefined && page.choosing === true;
  const of = questionOf(adding, removing, choosing);
  const note = page.note?.of === of ? page.note : undefined;
  const { copied } = page;
  const next: DevicePage = {
    since: buttons.since,
    busy: page.busy,
    ...(removing === undefined ? {} : { removing, ...(page.leaves === true ? { leaves: true } : {}) }),
    ...(choosing ? { choosing } : {}),
    ...(note === undefined ? {} : { note }),
    ...(copied === undefined || adding?.step !== 'open' || adding.until !== copied.until ? {} : { copied }),
  };
  const dialog =
    adding !== undefined
      ? inviteView(adding, state, next, now, when, buttons)
      : removing !== undefined
        ? removeView(removing, state, next, now, when, buttons)
        : choosing
          ? chooseView(state, next, buttons)
          : undefined;
  const wakeAt = nextTime(buttons.since, adding, now, list !== undefined);
  return {
    page: next,
    ...(list === undefined ? {} : { list }),
    ...(dialog === undefined ? {} : { dialog }),
    ...(wakeAt === undefined ? {} : { wakeAt }),
  };
}

/** The device a question is about, while the relay still lists it. */
const standing = ({ devices }: HomeState, device: HomeDevice | undefined): HomeDevice | undefined =>
  device !== undefined && devices?.list.some(isNamed(device)) === true ? device : undefined;

const inviteName = (adding: HomeAdding): string =>
  `${adding.hub} ${adding.step}${adding.step === 'open' ? ` ${adding.until}` : ''}`;

/** What the dialog is about, for what became of a press in it; undefined while none is open. */
function questionOf(
  adding: HomeAdding | undefined,
  removing: HomeDevice | undefined,
  choosing: boolean,
): string | undefined {
  if (adding !== undefined) return inviteName(adding);
  return removing !== undefined ? nameOf(removing) : choosing ? 'which hub' : undefined;
}

// ---- the list ----------------------------------------------------------------------------------------------------

const OLDER = 'To add a device, update Tabrika: run in a terminal: tabrika update';
const UNREAD = 'Tabrika could not read its list of devices. Update it: run in a terminal: tabrika update';

const onHere = ({ hubs }: HomeState) => hubs.filter(({ on }) => on);

/** The devices of the hubs that are on here; none while no hub is. Add a device is for the one hub, or asks which. */
function listView(state: HomeState, now: number, buttons: Buttons): DeviceListView | undefined {
  const { devices, link } = state;
  const [first, ...more] = onHere(state);
  if (devices === undefined || first === undefined) return undefined;
  const { list, how, newAgents = [] } = devices;
  const changes = link === 'up' && how === undefined;
  const rows = how === 'older' ? [] : list;
  const add: DeviceAct = more.length > 0 ? { choose: true } : { send: { kind: 'deviceInvite', hub: first.id } };
  const meaning = more.length > 0 ? 'add' : `add ${first.id}`;
  return {
    text: how === 'older' ? OLDER : how === 'unread' ? UNREAD : whatText(state),
    rows: rows.map((each) => rowView(each, state, changes, now, buttons)),
    switches: newAgents.map((each) => {
      const { hub, on, asking } = each;
      const words = switchWords(each, state);
      const act: DeviceAct = { send: { kind: 'deviceNewAgents', hub, on: !on } };
      const press = buttons.make(`new agents ${hub} ${on}`, ['ghost', words.label, ''], act, asking === true);
      return { key: hub, ...words, on, press };
    }),
    ...(changes ? { add: buttons.make(meaning, ['ghost', 'Add a device', ''], add) } : {}),
  };
}

function rowView(device: HomeDevice, state: HomeState, changes: boolean, now: number, buttons: Buttons): DeviceRowView {
  const { hub, credential, here, lost, asking, shared } = device;
  const key = nameOf(device);
  const name = plain(device.name, DEVICE_NAME_MAX);
  const about = `${name}, ${plain(device.email, EMAIL_MAX)}`;
  // the pause starts over when the relay names the device otherwise: the answer is about what the person read
  const answer = (kind: 'deviceTrust' | 'deviceNotHere', look: DeviceButton['look'], text: string): DeviceButton =>
    buttons.make(
      `${kind} ${key} ${about}`,
      [look, text, about],
      { send: { kind, hub, credential } },
      asking !== undefined,
    );
  const answers =
    !changes || lost || here === 'yes'
      ? []
      : here === 'no'
        ? [answer('deviceTrust', 'ghost', 'Add it here')]
        : [answer('deviceTrust', 'primary', 'Yes, here too'), answer('deviceNotHere', 'secondary', 'Not here')];
  const words: [DeviceButton['look'], string, string] = ['ghost', asking === 'remove' ? 'Removing…' : 'Remove', about];
  return {
    key,
    name,
    shared,
    line: lineOf(device, state, now),
    answers,
    ...(changes ? { remove: buttons.make(`ask ${key}`, words, { remove: device }, asking !== undefined) } : {}),
  };
}

// ---- the dialog ----------------------------------------------------------------------------------------------------

const TITLE = 'Add a device';
/** A code was typed, and nothing says how its invite ended: another page closed it, or the browser stopped Tabrika. */
const NO_END = 'This invite is over. Look at your devices, then try again.';

/** Why no device was added, and whether another invite would help. */
function endText(end: InviteEnd): { head: string; text: string; again: boolean } {
  const head = 'No device was added';
  if (typeof end === 'object') return { head, text: plain(end.why, WHY_MAX), again: true };
  switch (end) {
    case 'late':
      return { head, text: 'The 5 minutes passed. Try again to get a new code.', again: true };
    case 'tries':
      return { head, text: 'The code was wrong 3 times. Try again to get a new one.', again: true };
    case 'devices':
      return {
        head,
        text: 'Too many devices asked to be added with this link. Try again, and show the new one to nobody else.',
        again: true,
      };
    case 'off':
      return { head, text: 'This hub was switched off in this browser. Switch it on to add a device.', again: false };
    case 'gone':
      return { head, text: 'This hub is not saved any more.', again: false };
    case 'unsure':
      return {
        head: 'Look at your devices',
        text: 'Tabrika stopped before it answered. The device was added if it is in the list.',
        again: false,
      };
    default:
      return { head, text: 'Tabrika stopped on this computer. Try again once it runs.', again: true };
  }
}

const triesText = (left: number): string => (left === 1 ? '1 try left.' : `${left} tries left.`);

/** What became of a press, in words. */
function noteText(how: DeviceNote, triesLeft: number): string {
  if (typeof how === 'object') return plain(how.why, WHY_MAX);
  switch (how) {
    case 'done':
      return '';
    case 'nobody':
      return 'No device has asked yet. Scan the code with it, or open the link there, first.';
    case 'partial':
      return 'Type the 6 digits your device shows.';
    case 'wrong':
      return `That is not the code on your device. ${triesText(triesLeft)}`;
    case 'look':
      return 'Is this your device? If it is, add it.';
    case 'gone':
      return 'Nothing changed: that is not there any more.';
    case 'down':
      return 'Tabrika is not connected, so nothing changed.';
    default:
      return 'Tabrika did not answer. Look at how things stand, then try again.';
  }
}

function leftText(until: string, now: number): string {
  const minutes = Math.ceil((Date.parse(until) - now) / MINUTE);
  return minutes <= 1 ? 'less than a minute left' : `${minutes} minutes left`;
}

function inviteView(
  adding: HomeAdding,
  { hubs }: HomeState,
  page: DevicePage,
  now: number,
  when: (iso: string, now: Date) => string,
  buttons: Buttons,
): DeviceDialogView {
  const { hub, step } = adding;
  const hubName = hubs.some(({ id }) => id === hub) ? hubLabel(hubs, hub) : plain(adding.hubName, HUB_NAME_MAX);
  const closing = (text: string, busy = false): DeviceButton =>
    buttons.make(`close ${step} ${hub}`, ['ghost', text, ''], { send: { kind: 'deviceClose', hub } }, busy);
  const plainNote = page.note === undefined ? '' : noteText(page.note.how, 0);
  const shown = { title: TITLE, about: `${hubName}.`, status: plainNote };
  switch (adding.step) {
    case 'asking':
      return {
        ...shown,
        alert: {
          tone: 'info',
          head: 'Confirm on this computer',
          text: 'Use Touch ID, your password or Windows Hello in the window that opens. Adding a device always asks.',
        },
        close: closing('Cancel'),
      };
    case 'saving':
      return { ...shown, status: `Adding ${plain(adding.name, DEVICE_NAME_MAX)}…`, close: closing('Cancel', true) };
    case 'added':
      return {
        ...shown,
        alert: {
          tone: 'success',
          head: `${plain(adding.name, DEVICE_NAME_MAX)} is added to ${hubName}`,
          text: 'You can remove it here at any time.',
        },
        close: closing('Done'),
      };
    case 'over': {
      const { head, text, again } = endText(adding.end);
      const retry: DeviceAct = { send: { kind: 'deviceInvite', hub } };
      return {
        ...shown,
        alert: { tone: 'danger', head, text },
        close: closing('Close'),
        ...(again ? { press: buttons.make(`again ${hub}`, ['primary', 'Try again', ''], retry) } : {}),
      };
    }
    case 'open':
      return openView(adding, hubName, page, now, when, buttons, shown.title, closing('Cancel'));
  }
}

/** The invite while it stands: its link, the code to type, and the one device to look at before the button adds it. */
function openView(
  { hub, link, until, waiting, triesLeft, device, failed }: Extract<HomeAdding, { step: 'open' }>,
  hubName: string,
  page: DevicePage,
  now: number,
  when: (iso: string, now: Date) => string,
  buttons: Buttons,
  title: string,
  close: DeviceButton,
): DeviceDialogView {
  const how = page.note?.how;
  // why a saving failed is in the state, so that a page opened again says it too
  const said = how === undefined || (typeof how === 'object' && failed !== undefined) ? '' : noteText(how, triesLeft);
  const isWrong = how === 'wrong' || how === 'partial';
  const several = waiting > 1 && device === undefined;
  const knock = device === undefined ? {} : { knock: device.knock };
  const add: DeviceAct = { send: { kind: 'deviceAdd', hub, code: '', ...knock } };
  // with several, a press first says whose code it is; the button then names that device, and its pause starts over
  const [meaning, text] = several
    ? ['check', 'Check the code']
    : [`add ${device?.knock ?? 'nobody'}`, 'Add this device'];
  const name = device === undefined ? '' : plain(device.name, DEVICE_NAME_MAX);
  const end = when(until, new Date(now));
  return {
    title,
    about: `${hubName}. The link works until ${end}: ${leftText(until, now)}.`,
    ...(failed === undefined
      ? {}
      : { alert: { tone: 'danger', head: 'The device was not added', text: plain(failed, WHY_MAX) } }),
    scan: {
      link,
      copy: buttons.make(`copy ${until}`, ['secondary', 'Copy the link', ''], { copy: link }),
      copied:
        page.copied === undefined
          ? ''
          : page.copied.ok
            ? `Copied. The link works until ${end}.`
            : 'This browser did not copy it. Scan the code instead.',
      aside: waiting > 0,
    },
    ...(device === undefined ? {} : { device: { name, email: plain(device.email, EMAIL_MAX) } }),
    field: {
      label: waiting === 0 ? '3. Type the code that device shows' : 'Type the code that device shows',
      hint: isWrong ? '' : said !== '' ? said : triesLeft < WRONG_CODES ? triesText(triesLeft) : '',
      wrong: isWrong ? said : '',
    },
    status: several ? `${waiting} devices ask to be added. Type the code yours shows.` : '',
    close,
    press: buttons.make(`${meaning} ${until}`, ['primary', text, name], add),
  };
}

/** Which hub a device is for, asked when several are on. */
function chooseView(state: HomeState, page: DevicePage, buttons: Buttons): DeviceDialogView {
  return {
    title: TITLE,
    about: 'Which hub is it for?',
    choices: onHere(state).map(({ id }) => {
      const send: DeviceAct = { send: { kind: 'deviceInvite', hub: id } };
      return buttons.make(`add ${id}`, ['secondary', hubLabel(state.hubs, id), ''], send);
    }),
    status: page.note === undefined ? '' : noteText(page.note.how, 0),
    close: buttons.make('keep', ['ghost', 'Cancel', ''], { keep: true }),
  };
}

function removeView(
  device: HomeDevice,
  state: HomeState,
  page: DevicePage,
  time: number,
  when: (iso: string, now: Date) => string,
  buttons: Buttons,
): DeviceDialogView {
  const { hub, credential } = device;
  const name = plain(device.name, DEVICE_NAME_MAX);
  const now = state.devices?.list.find(isNamed(device));
  const busy = now?.asking !== undefined;
  const agents = allowedBy(device, state, time, when);
  const allow = state.devices?.allow === true;
  const { text, stop } = removeWords(agents.length, allow);
  const stops = page.leaves !== true;
  const send: DeviceAct = {
    send: { kind: 'deviceRemove', hub, credential, ...(stop === undefined ? {} : { stop: stops }) },
  };
  const tick = stop && {
    ...{ key: 'stop', ...stop, on: stops },
    press: buttons.make(`stops ${stops}`, ['ghost', stop.label, ''], { stops: !stops }, busy),
  };
  return {
    title: `Remove ${name}?`,
    about:
      `Signed in as ${plain(device.email, EMAIL_MAX)}. Added to ${hubLabel(state.hubs, hub)} ` +
      `${dayText(device.added, time)}${placeText(device, state)}.${sharedText(device, allow)}`,
    text,
    ...(agents.length === 0 ? {} : { agents: { text: allowedText(agents.length), rows: agents } }),
    ...(tick === undefined ? {} : { stop: tick }),
    status: page.note === undefined ? '' : noteText(page.note.how, 0),
    close: buttons.make(`keep ${nameOf(device)}`, ['ghost', 'Cancel', ''], { keep: true }),
    press: buttons.make(`remove ${nameOf(device)}`, ['danger', busy ? 'Removing…' : 'Remove', name], send, busy),
  };
}

// ---- a press -------------------------------------------------------------------------------------------------------

/** The person pressed a button, `typed` being what is in the code's field: the page after it, and what it does; nothing
 * for one that showed a moment ago or waits already. */
export function devicePress(
  page: DevicePage,
  model: HomeModel,
  button: DeviceButton,
  typed: string,
  now: number,
): { page: DevicePage; act?: DeviceAct } {
  const { key, act } = button;
  const at = page.since[key];
  const used = page.busy[key];
  if (at === undefined || (!sendsNothing(act) && now < at + HOME_ARM_MS) || button.busy) return { page };
  if (used !== undefined && now < used + HOME_BUSY_MS) return { page };
  if ('stops' in act) {
    const { leaves: _, ...rest } = page;
    return { page: act.stops ? rest : { ...rest, leaves: true }, act };
  }
  if (sendsNothing(act)) {
    // the question starts over each time it is asked: its tick is on at first
    const { removing: _, choosing: __, note: ___, leaves: ____, ...rest } = page;
    const asks = 'remove' in act ? { removing: act.remove } : 'choose' in act ? { choosing: true as const } : {};
    return { page: { ...rest, ...asks }, act };
  }
  if ('copy' in act) return { page, act };
  const adding = stateOf(model)?.adding;
  if (!('send' in act)) return { page };
  if (act.send.kind !== 'deviceAdd') return { page: { ...page, busy: { ...page.busy, [key]: now } }, act };
  if (adding?.step !== 'open') return { page };
  const of = inviteName(adding);
  // a code that is not one yet costs no try, and neither does one typed before any device asked
  if (adding.waiting === 0) return { page: { ...page, note: { of, how: 'nobody' } } };
  if (!/^\s*(?:\d\s*){6}$/.test(typed)) return { page: { ...page, note: { of, how: 'partial' } } };
  const { note: _, ...rest } = page;
  return { page: { ...rest, busy: { ...page.busy, [key]: now } }, act: { send: { ...act.send, code: typed } } };
}

/** The page once a press was answered (`DeviceResult`, or anything else when nothing answered): what did not happen is
 * said in the dialog it was pressed in; `told`, on the page itself, when that is not open. */
export function devicePressed(
  page: DevicePage,
  model: HomeModel,
  button: DeviceButton,
  result: unknown,
): { page: DevicePage; told: string } {
  const { [button.key]: _, ...busy } = page.busy;
  const how = noteOf(result);
  const kind = 'send' in button.act ? button.act.send.kind : undefined;
  if (how === 'done') {
    // the question it answered closes: a device's removal, or which hub one is for
    const { removing, choosing, ...rest } = { ...page, busy };
    const stays = {
      ...(removing === undefined || kind === 'deviceRemove' ? {} : { removing }),
      ...(choosing === undefined || kind === 'deviceInvite' ? {} : { choosing }),
    };
    return { page: { ...rest, ...stays }, told: '' };
  }
  const adding = stateOf(model)?.adding;
  // Cancel of what had ended by itself says nothing, and neither does a code for an invite whose end is shown
  if (kind === 'deviceClose' || (kind === 'deviceAdd' && adding !== undefined && adding.step !== 'open'))
    return { page: { ...page, busy }, told: '' };
  if (kind === 'deviceAdd' && adding === undefined) return { page: { ...page, busy }, told: NO_END };
  const of = questionOf(adding, page.removing, page.choosing === true);
  return of === undefined
    ? { page: { ...page, busy }, told: noteText(how, 0) }
    : { page: { ...page, busy, note: { of, how } }, told: '' };
}

function noteOf(result: unknown): DeviceNote {
  const known = ['done', 'gone', 'down', 'partial', 'wrong', 'look'] as const;
  const word = known.find((each) => each === result);
  if (word !== undefined) return word;
  const { why } = (typeof result === 'object' && result !== null ? result : {}) as { why?: unknown };
  return typeof why === 'string' ? { why } : 'silent';
}

/** The page once the link of an invite was copied, or could not be. */
export function deviceCopied(page: DevicePage, model: HomeModel, ok: boolean): DevicePage {
  const adding = stateOf(model)?.adding;
  return adding?.step === 'open' ? { ...page, copied: { until: adding.until, ok } } : page;
}

/** When something shown changes by the clock alone: a button turns on, a minute of the invite passes, or the day does
 * (`days`), which "last used today" is of. */
function nextTime(
  since: Readonly<Record<string, number>>,
  adding: HomeAdding | undefined,
  now: number,
  days = false,
): number | undefined {
  const until = adding?.step === 'open' ? Date.parse(adding.until) : Number.NaN;
  const left = Math.ceil((until - now) / MINUTE) - 1;
  const times = [
    ...Object.values(since).map((at) => at + HOME_ARM_MS),
    ...(Number.isNaN(until) ? [] : [until - Math.max(left, 0) * MINUTE]),
    ...(days ? [new Date(now).setHours(24, 0, 0, 0)] : []),
  ].filter((time) => time > now);
  return times.length === 0 ? undefined : Math.min(...times);
}
