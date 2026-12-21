// The home page, in the side panel or in a tab: what waits for the person, the agents at work with Stop, who may ask to
// use this browser with a switch for each hub, and the agents allowed before with Forget; and, behind Settings, the
// browser's name, the check at Allow and the hubs. What it shows comes from the extension's background, and what it sends
// back is only the person's own click: the background reads how things stand again, and does what the icon's menu or a
// first change's card does. Its words and states are pure functions (src/home-view.ts and hub-view.ts, built beside this
// file and tested in Node); this file draws them and passes the clicks on. Everything goes in as text.

import type {
  Action,
  Agent,
  Ask,
  Button,
  Hub,
  HubLogic,
  HubResult,
  Known,
  Logic,
  Model,
  State,
  Times,
  View,
  Who,
} from './home-logic.d.ts';
import { HubDialogBox } from './hub-dialog.js';

const logic = (await import(new URL('./home-view.js', import.meta.url).href)) as Logic;
const hubLogic = (await import(new URL('./hub-view.js', import.meta.url).href)) as HubLogic;
const times = (await import(new URL('./pairing.js', import.meta.url).href)) as Times;

/** How long the page waits for its state, and for a click's answer (Forget closes the agent's tabs first). */
const STATE_WAIT_MS = 5_000;
const CLICK_WAIT_MS = 15_000;
/** How long it waits for a change of the hubs: the relay checks an added one, and the background gives up at a minute. */
const HUB_WAIT_MS = 65_000;
/** How long before it asks again when nothing answered. */
const AGAIN_MS = 5_000;

const said = byId('said');
const notice = byId('notice');
const asks = byId('asks');
const working = byId('working');
const stopAll = byId('stop-all') as HTMLButtonElement;
const none = byId('none');
const who = byId('who');
const known = byId('known');
const turn = byId('turn') as HTMLAnchorElement;
const settings = byId('settings-view'); // not named as its address is: the browser would take the focus there
const nameInput = byId('name') as HTMLInputElement;
const checkPart = byId('check-part');
const check = byId('check') as HTMLInputElement;
const hubAdd = byId('hub-add') as HTMLButtonElement;
/** The check in the words of the person's computer. */
const CHECK = /Win/.test(navigator.platform) ? 'Ask for Windows Hello' : 'Ask for Touch ID or your password';

let model: Model = logic.HOME_START;
let drawAgain: ReturnType<typeof setTimeout> | undefined;
let askAgain: ReturnType<typeof setTimeout> | undefined;
/** The asks for the state so far: an answer that comes after a later one's is not drawn. */
let reads = 0;
/** The names on their way to the background, and the name it last gave: the field keeps what is typed meanwhile. */
let saving = 0;
let savedName = '';
function byId(id: string): HTMLElement {
  const found = document.getElementById(id);
  if (found === null) throw new Error(`home.html lacks #${id}`);
  return found;
}

/** Sets a part's text; untouched when it says the same, so nothing is announced again. */
function say(element: HTMLElement, text: string): void {
  if (element.textContent !== text) element.textContent = text;
}

/** The same for a part that is not there while it has nothing to say. */
function sayOrHide(element: HTMLElement, text: string | undefined): void {
  element.hidden = text === undefined || text === '';
  say(element, text ?? '');
}

// ---- parts ---------------------------------------------------------------------------------------------------------

function element<K extends keyof HTMLElementTagNameMap>(tag: K, className = '', ...inside: (Node | string)[]) {
  const made = document.createElement(tag);
  if (className !== '') made.className = className;
  made.append(...inside);
  return made;
}

function gap<E extends HTMLElement>(made: E, size: string): E {
  made.dataset.gap = size;
  return made;
}

function pressable(text: string, className: string, action: () => Action | undefined): HTMLButtonElement {
  const made = element('button', className, text);
  made.type = 'button';
  made.addEventListener('click', (event) => {
    const does = action();
    if (does !== undefined) void press(event, does);
  });
  return made;
}

/** A button's words and state. One that cannot answer now stays in the tab order and says so, so the focus stays. */
function setButton(button: HTMLButtonElement, { off, busy }: Button, text: string, about: string): void {
  say(button, text);
  button.setAttribute('aria-label', `${text}${about === '' ? '' : ` ${about}`}`);
  if (off || busy) button.setAttribute('aria-disabled', 'true');
  else button.removeAttribute('aria-disabled');
}

/** What a row or an ask is drawn as: its part of the page, made once, and how it follows its state. */
interface Part<V> {
  root: HTMLElement;
  follow(view: V): void;
}

/** What an agent asks, with its two buttons until it was answered. The minutes left are not announced as they go. */
function askPart({ pairing, site, until }: Ask): Part<Ask> {
  const title = element('b', 'sp-small');
  const text = element('span');
  const left = element('span');
  left.setAttribute('aria-live', 'off');
  const words = element('div', 'sp-stack', title, element('p', 'sp-hint', element('span', '', text, ' ', left)));
  const answer = (allow: boolean) => (): Action => ({ kind: 'homeAnswer', pairing, site, until, allow });
  const allow = pressable('Allow changes', 'sp-btn sp-sm', answer(true));
  const keep = pressable('Keep it read-only', 'sp-btn sp-secondary sp-sm', answer(false));
  const buttons = gap(element('div', 'sp-row', allow, keep), '2');
  return {
    root: element('div', 'sp-alert sp-warning', gap(element('div', 'sp-stack sp-grow', gap(words, '1'), buttons), '3')),
    follow(view) {
      say(title, view.title);
      say(text, view.text);
      sayOrHide(left, view.left);
      buttons.hidden = view.answers === undefined;
      if (view.answers === undefined) return;
      setButton(allow, view.answers.allow, 'Allow changes', `for ${view.about}`);
      setButton(keep, view.answers.keep, 'Keep it read-only', `for ${view.about}`);
    },
  };
}

/** A row: a name over its lines, and what is beside them. All in one box: the kit sets a second control of a list's row
 * lower than the first. */
function rowOf(name: HTMLElement, lines: HTMLElement[], ...beside: HTMLElement[]): HTMLLIElement {
  const words = gap(element('div', 'sp-stack sp-grow', name, ...lines), '0');
  const row = gap(element('div', 'sp-row', words, ...beside), '3');
  row.dataset.wrap = 'none';
  return element('li', '', row);
}

/** What its Stop sends is the last view's: an agent of this computer has one only while its name is kept. */
function agentRow(first: Agent): Part<Agent> {
  const name = element('b');
  const lines = gap(element('div', 'sp-stack'), '0');
  const until = element('span', 'sp-hint sp-num');
  let action = first.stop?.action;
  const stop = pressable('Stop', 'sp-btn sp-secondary sp-sm', () => action);
  return {
    root: rowOf(name, [lines], until, stop),
    follow(view) {
      action = view.stop?.action;
      say(name, view.name);
      if ([...lines.children].map(({ textContent }) => textContent).join('\n') !== view.lines.join('\n'))
        lines.replaceChildren(...view.lines.map((line) => element('span', 'sp-hint', line)));
      sayOrHide(until, view.until);
      stop.hidden = view.stop === undefined;
      if (view.stop !== undefined) setButton(stop, view.stop, view.stop.busy ? 'Stopping…' : 'Stop', view.name);
    },
  };
}

/** Who may ask to use this browser: a hub with its switch, or one that always may. */
function whoRow({ hub }: Who): Part<Who> {
  const name = element('b');
  const text = element('span', 'sp-hint');
  const words = (view: Who): void => {
    say(name, view.name);
    say(text, view.text);
  };
  if (hub === undefined) return { root: rowOf(name, [text], element('span', 'sp-hint', 'Always')), follow: words };
  const on = element('input', 'sp-switch');
  on.type = 'checkbox';
  on.setAttribute('role', 'switch');
  on.addEventListener('click', (event) => {
    const wanted = on.checked; // as the click left it: it goes back until the background says so
    event.preventDefault();
    void press(event, { kind: 'homeHub', hub, on: wanted });
  });
  return {
    root: rowOf(name, [text], on),
    follow(view) {
      words(view);
      on.checked = view.on;
      on.setAttribute('aria-label', `${view.name} may ask to use this browser`);
      on.setAttribute('aria-disabled', String(view.busy));
    },
  };
}

function knownRow({ what, which }: Known): Part<Known> {
  const name = element('b');
  const text = element('span', 'sp-hint');
  const forget = pressable('Forget', 'sp-btn sp-ghost sp-sm', () => ({ kind: 'homeForget', what, which }));
  return {
    root: rowOf(name, [text], forget),
    follow(view) {
      say(name, view.name);
      say(text, view.text);
      setButton(forget, view.forget, view.forget.busy ? 'Forgetting…' : 'Forget', view.name);
    },
  };
}

/** A saved hub in the settings; its buttons name it by its id, and go under a name too long to have them beside it. */
function hubRow({ hub: id }: Hub): Part<Hub> {
  const name = element('b');
  const text = element('span', 'sp-hint');
  const rename = element('button', 'sp-btn sp-secondary sp-sm', 'Rename');
  const remove = element('button', 'sp-btn sp-secondary sp-sm', 'Remove');
  rename.type = remove.type = 'button';
  rename.addEventListener('click', (event) => dialog.open(event, 'rename', id));
  remove.addEventListener('click', (event) => dialog.open(event, 'remove', id));
  const buttons = gap(element('div', 'sp-row', rename, remove), '2');
  const row = gap(element('div', 'sp-row', gap(element('div', 'sp-stack', name, text), '0'), buttons), '2');
  row.dataset.justify = 'between';
  return {
    root: element('li', '', row),
    follow(view) {
      say(name, view.name);
      say(text, view.text);
      rename.setAttribute('aria-label', `Rename ${view.about}`);
      remove.setAttribute('aria-label', `Remove ${view.about}`);
      buttons.hidden = !hubsChange;
    },
  };
}

// ---- drawing -------------------------------------------------------------------------------------------------------

/** A list whose rows are kept while they stay: only what changed is touched, so the focus, a press under way and a
 * reader's place stay where they are. */
class List<V extends { key: string }> {
  private readonly list: HTMLElement;
  private readonly make: (first: V) => Part<V>;
  private readonly rows = new Map<string, Part<V>>();

  constructor(list: HTMLElement, make: (first: V) => Part<V>) {
    this.list = list;
    this.make = make;
  }

  /** A list with no row is not there, so that it takes no room. */
  draw(views: readonly V[]): void {
    this.list.hidden = views.length === 0;
    const shown = new Set(views.map(({ key }) => key));
    for (const [key, row] of this.rows) {
      if (shown.has(key)) continue;
      row.root.remove();
      this.rows.delete(key);
    }
    for (const [at, view] of views.entries()) {
      const row = this.rows.get(view.key) ?? this.make(view);
      row.root.dataset.row = '';
      this.rows.set(view.key, row);
      row.follow(view);
      const there = this.list.children[at];
      if (there !== row.root) this.list.insertBefore(row.root, there ?? null);
    }
  }
}

const askParts = new List(asks, askPart);
const agentRows = new List(byId('working-list'), agentRow);
const knownRows = new List(byId('known-list'), knownRow);
const whoRows = new List(byId('who-list'), whoRow);
const hubRows = new List(byId('hubs-list'), hubRow);
/** Whether the relay takes a change of the hubs now, as last drawn. */
let hubsChange = false;
const dialog = new HubDialogBox({
  logic: hubLogic,
  model: () => model,
  send: async (action) => {
    const result = (await ask(action, HUB_WAIT_MS)) as HubResult;
    await read();
    return result;
  },
  told: (text) => {
    if (text === '') return;
    model = { ...model, trouble: text };
    draw();
  },
  back: () => {
    const [title] = [byId('hubs-title'), byId('title')].filter((one) => one.closest('[hidden]') === null);
    title?.focus();
  },
});

function draw(): void {
  const now = Date.now();
  const view = logic.homeView(model, now, times.whenText, location.hash);
  const place = focusPlace();
  say(said, view.said);
  notice.hidden = view.notice === undefined;
  sayOrHide(byId('notice-title'), view.notice?.title);
  say(byId('notice-text'), view.notice?.text ?? '');
  // one link, whose words and place change: the focus stays on it from one view to the other
  turn.hidden = view.turn === undefined;
  say(turn, view.turn?.text ?? '');
  turn.href = view.turn?.href ?? '#';
  askParts.draw(view.asks);
  drawWorking(view.working);
  const whoViews = hubLogic.whoView(model, location.hash, now);
  who.hidden = whoViews.length === 0;
  whoRows.draw(whoViews);
  known.hidden = view.known.length === 0;
  knownRows.draw(view.known);
  drawSettings(view.settings);
  dialog.draw();
  keepFocus(place);
  arrive(whoViews);
  clearTimeout(drawAgain);
  if (view.wakeAt !== undefined) drawAgain = setTimeout(draw, Math.max(0, view.wakeAt - now) + 50);
}

/** Once the page is opened on a hub (`#hub=` and its id), its switch has the focus, in view. The address then goes, so
 * that it happens once, and again the next time the page is sent there. */
function arrive(views: readonly Who[]): void {
  const at = views.findIndex(({ hub }) => hub !== undefined && logic.hubAddress(hub) === location.hash);
  if (at < 0) return;
  history.replaceState(null, '', `${location.pathname}${location.search}`);
  const row = byId('who-list').children[at];
  row?.scrollIntoView({ block: 'center' });
  row?.querySelector('input')?.focus({ preventScroll: true });
}

function drawWorking(shown: View['working']): void {
  working.hidden = shown === undefined;
  agentRows.draw(shown?.rows ?? []);
  sayOrHide(none, shown?.none);
  stopAll.hidden = shown?.stopAll === undefined;
  if (shown?.stopAll === undefined) return;
  const agents = `${shown.rows.filter(({ stop }) => stop !== undefined).length} agents`;
  setButton(stopAll, shown.stopAll, shown.stopAll.busy ? 'Stopping…' : 'Stop all', agents);
}

function drawSettings(shown: View['settings']): void {
  settings.hidden = shown === undefined;
  if (shown === undefined) return;
  savedName = shown.typed;
  if (saving === 0 && document.activeElement !== nameInput) nameInput.value = savedName;
  nameInput.placeholder = shown.own;
  checkPart.hidden = shown.check === undefined;
  if (shown.check !== undefined) {
    // the switch shows what the relay holds, and moves only once the relay took the click
    check.checked = shown.check.on;
    check.setAttribute('aria-disabled', String(shown.check.busy));
    say(byId('check-label'), CHECK);
    say(byId('check-text'), shown.check.text);
  }
  const hubs = hubLogic.hubsCard(model, location.hash);
  hubsChange = hubs?.changes === true;
  hubAdd.hidden = !hubsChange;
  sayOrHide(byId('hubs-text'), hubs?.text);
  hubRows.draw(hubs?.rows ?? []);
  say(byId('version'), shown.version);
}

// ---- the focus -----------------------------------------------------------------------------------------------------

/** Where the focus is before a redraw: the element, its button's words, and its row in its section. */
interface Place {
  had: HTMLElement;
  section: Element | null;
  about: string | null;
  row: number;
}

const rowsIn = (section: Element | null): Element[] => [...(section?.querySelectorAll('[data-row]') ?? [])];

function focusPlace(): Place | undefined {
  const had = document.activeElement;
  if (!(had instanceof HTMLElement) || had === document.body) return undefined;
  const section = had.closest('section, #asks');
  const row = had.closest('[data-row]');
  return { had, section, about: had.getAttribute('aria-label'), row: row === null ? -1 : rowsIn(section).indexOf(row) };
}

/** After a redraw the focus is where it was; when its button is gone, on the button that says the same (one ask became
 * two), else on the row that took its place, else on the title of its section or of the next one shown. */
function keepFocus(place: Place | undefined): void {
  if (place === undefined || document.activeElement === place.had) return;
  const { had, section, about, row } = place;
  const seen = (one: Element | null | undefined): one is HTMLElement =>
    one instanceof HTMLElement && one.isConnected && one.closest('[hidden]') === null;
  if (seen(had)) {
    had.focus();
    return;
  }
  const same = [...document.querySelectorAll('button')].find((each) => each.getAttribute('aria-label') === about);
  const rows = rowsIn(section);
  const near = row < 0 ? undefined : (rows[row] ?? rows.at(-1))?.querySelector('button');
  const titles = [section?.querySelector('h2'), byId('working-title'), byId('known-title'), byId('title')];
  [same, near, ...titles].find(seen)?.focus();
}

// ---- the background ------------------------------------------------------------------------------------------------

/** Sends a message; undefined when nothing answers in time. */
async function ask(message: { kind: string }, waitMs: number): Promise<unknown> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<undefined>((done) => {
    timer = setTimeout(() => done(undefined), waitMs);
  });
  const answered = chrome.runtime.sendMessage(message).catch(() => undefined) as Promise<unknown>;
  const answer = await Promise.race([answered, late]);
  clearTimeout(timer);
  return answer;
}

/** Asks how things stand, and draws it. */
async function read(): Promise<void> {
  reads += 1;
  const mine = reads;
  clearTimeout(askAgain);
  const given = (await ask({ kind: 'home' }, STATE_WAIT_MS)) as State | null | undefined;
  if (mine !== reads) return;
  model = logic.homeRead(model, given, Date.now());
  draw();
  if (given === undefined) askAgain = setTimeout(() => void read(), AGAIN_MS);
}

/** Only the person's own click counts: one sent by a script (not trusted) does nothing. A used button waits for its
 * change, and the page says when nothing came of it. */
async function press(event: Event, action: Action): Promise<void> {
  if (!event.isTrusted) return;
  const { model: next, send } = logic.homePress(model, action, Date.now());
  if (send === undefined) return;
  model = next;
  draw();
  const result = await ask(send, CLICK_WAIT_MS);
  model = logic.homePressed(model, action, result);
  draw();
  await read();
}

/** The person left the name field, or pressed Enter in it: what is typed is saved, and shows as it was kept. */
async function rename(event: Event): Promise<void> {
  const typed = nameInput.value;
  saving += 1;
  await press(event, { kind: 'homeName', name: typed });
  saving -= 1;
  if (saving === 0 && nameInput.value === typed) nameInput.value = savedName;
}

stopAll.addEventListener('click', (event) => void press(event, { kind: 'homeStopAll' }));
hubAdd.addEventListener('click', (event) => dialog.open(event, 'add'));
check.addEventListener('click', (event) => {
  const on = check.checked; // as the click left it: it goes back until the relay says so
  event.preventDefault();
  void press(event, { kind: 'homeCheck', on });
});
nameInput.addEventListener('change', (event) => void rename(event));
chrome.storage.session.onChanged.addListener((changes) => {
  if (logic.HOME_AT in changes) void read();
});
// the person opened or left the settings, or the background sent this page to a hub's row
addEventListener('hashchange', draw);
// a tab that could not ask (a developer tool was on it) asks again when the person comes back to it
addEventListener('focus', () => void read());

draw();
void read();
