// The home page: the asks that wait for the person, the agents at work with Stop, the agents allowed before with Forget,
// and the settings, in the side panel or in a tab; with a tab for each hub the person saved (0.20.0), named by the
// address after its `#`. What it shows comes from the extension's background, and what it sends
// back is only the person's own click: the background reads how things stand again, and does what the icon's menu or a
// first change's card does. Its words and states are pure functions (src/home-view.ts and
// hub-view.ts, built beside this file and tested in Node); this file draws them and passes the clicks on. Everything goes in as text.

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
  Tab,
  Times,
  View,
  Whose,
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

const lead = byId('lead');
const said = byId('said');
const notice = byId('notice');
const alone = byId('ask');
const asks = byId('asks');
const asksTitle = byId('asks-title');
const working = byId('working');
const stopAll = byId('stop-all') as HTMLButtonElement;
const none = byId('none');
const known = byId('known');
const tabs = byId('tabs');
const hub = byId('hub');
const hubOn = byId('hub-on') as HTMLInputElement;
const hubsPart = byId('hubs');
const hubAdd = byId('hub-add') as HTMLButtonElement;
const settings = byId('settings-card');
const nameInput = byId('name') as HTMLInputElement;
const checkRow = byId('check-row');
const check = byId('check') as HTMLInputElement;
const version = byId('version');

let model: Model = logic.HOME_START;
let drawAgain: ReturnType<typeof setTimeout> | undefined;
let askAgain: ReturnType<typeof setTimeout> | undefined;
/** The asks for the state so far: an answer that comes after a later one's is not drawn. */
let reads = 0;
/** The names on their way to the background, and the name it last gave: the field keeps what is typed meanwhile. */
let saving = 0;
let savedName = '';
/** Whose agents the button Stop all said it stops, and the hub whose switch shows, as last drawn. */
let stopsOf: Whose = 'all';
let hubShown = '';
/** The tabs as last drawn. */
let drawnTabs = '';

function byId(id: string): HTMLElement {
  const found = document.getElementById(id);
  if (found === null) throw new Error(`home.html lacks #${id}`);
  return found;
}

/** Sets a part's text; untouched when it says the same, so nothing is announced again. */
function say(element: HTMLElement, text: string): void {
  if (element.textContent !== text) element.textContent = text;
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

function pressable(text: string, className: string, action: () => Action): HTMLButtonElement {
  const made = element('button', className, text);
  made.type = 'button';
  made.addEventListener('click', (event) => void press(event, action()));
  return made;
}

/** A button's words and state. One that cannot answer now stays in the tab order and says so, so the focus stays. */
function setButton(button: HTMLButtonElement, { off, busy }: Button, text: string, about: string): void {
  say(button, text);
  button.setAttribute('aria-label', `${text}${about === '' ? '' : ` ${about}`}`);
  if (off || busy) button.setAttribute('aria-disabled', 'true');
  else button.removeAttribute('aria-disabled');
}

/** What a row or the lone ask is drawn as: its part of the page, made once, and how it follows its state. */
interface Part<V> {
  root: HTMLElement;
  follow(view: V): void;
}

/** The two buttons of an ask, and the line that takes their place once it was answered. */
function answersOf(first: Ask): { row: HTMLElement; follow(view: Ask): void } {
  const { pairing, site, until } = first;
  const answer = (allow: boolean) => (): Action => ({ kind: 'homeAnswer', pairing, site, until, allow });
  const allow = pressable('Allow changes', 'sp-btn sp-sm', answer(true));
  const keep = pressable('Keep it at Read', 'sp-btn sp-secondary sp-sm', answer(false));
  const row = gap(element('div', 'sp-row', allow, keep), '2');
  return {
    row,
    follow({ answers, about }) {
      row.hidden = answers === undefined;
      if (answers === undefined) return;
      setButton(allow, answers.allow, 'Allow changes', `for ${about}`);
      setButton(keep, answers.keep, 'Keep it at Read', `for ${about}`);
    },
  };
}

function loneAsk(first: Ask): Part<Ask> {
  const title = element('b');
  const text = element('span');
  const answers = answersOf(first);
  return {
    root: gap(element('div', 'sp-stack', title, text, answers.row), '3'),
    follow(view) {
      say(title, view.title);
      say(text, view.text);
      answers.follow(view);
    },
  };
}

function askRow(first: Ask): Part<Ask> {
  const title = element('b');
  const text = element('div', 'sp-muted');
  const answers = answersOf(first);
  return {
    root: element('li', '', gap(element('div', 'sp-stack', element('div', '', title, text), answers.row), '2')),
    follow(view) {
      say(title, view.title);
      say(text, view.text);
      answers.follow(view);
    },
  };
}

/** A row's words, with its button beside them; at its top beside many sites, so that Stop is next to the name. */
const LONG_ROW = 120;
function rowOf(words: HTMLElement, button?: HTMLButtonElement): HTMLLIElement {
  words.className = 'sp-grow';
  const row = gap(element('div', 'sp-row', words, ...(button === undefined ? [] : [button])), '3');
  row.dataset.wrap = 'none';
  return element('li', '', row);
}

function agentRow(first: Agent): Part<Agent> {
  const name = element('span');
  const until = element('span', 'sp-badge sp-success');
  const text = element('div', 'sp-muted');
  const words = element('div', '', element('b', '', name, ' ', until), text);
  const pairing = first.stop?.pairing;
  const stop =
    pairing === undefined
      ? undefined
      : pressable('Stop', 'sp-btn sp-secondary sp-sm', () => ({ kind: 'homeStop', pairing }));
  return {
    root: rowOf(words, stop),
    follow(view) {
      say(name, view.name);
      say(until, view.until ?? '');
      until.hidden = view.until === undefined;
      say(text, view.text);
      if (words.parentElement !== null)
        words.parentElement.dataset.align = view.text.length > LONG_ROW ? 'start' : 'center';
      if (stop !== undefined && view.stop !== undefined)
        setButton(stop, view.stop, view.stop.busy ? 'Stopping…' : 'Stop', view.name);
    },
  };
}

function knownRow({ what, which }: Known): Part<Known> {
  const name = element('b');
  const text = element('div', 'sp-muted');
  const forget = pressable('Forget', 'sp-btn sp-ghost sp-sm', () => ({ kind: 'homeForget', what, which }));
  return {
    root: rowOf(element('div', '', name, text), forget),
    follow(view) {
      say(name, view.name);
      say(text, view.text);
      setButton(forget, view.forget, view.forget.busy ? 'Forgetting…' : 'Forget', view.name);
    },
  };
}

/** A tab, a link to its part of the page: the browser moves the address, and the page draws the part it names. */
function tabLink({ href }: Tab): Part<Tab> {
  const name = element('span');
  const note = element('span', 'sp-badge');
  const link = element('a', '', name, ' ', note);
  link.href = href;
  return {
    // in a box of its own: the kit lets a bare tab shrink under its words where many do not fit
    root: element('div', '', link),
    follow(view) {
      say(name, view.name);
      say(note, view.note ?? '');
      note.hidden = view.note === undefined;
      if (view.about === undefined) link.removeAttribute('aria-label');
      else link.setAttribute('aria-label', `${view.name}, ${view.about}`);
      if (view.current) link.setAttribute('aria-current', 'page');
      else link.removeAttribute('aria-current');
    },
  };
}

/** A saved hub in the settings; its buttons name it by its id. */
function hubRow({ hub: id }: Hub): Part<Hub> {
  const name = element('b');
  const host = element('div', 'sp-muted');
  const note = element('div', 'sp-muted');
  const rename = element('button', 'sp-btn sp-secondary sp-sm', 'Rename');
  const remove = element('button', 'sp-btn sp-ghost sp-sm', 'Remove');
  rename.type = remove.type = 'button';
  rename.addEventListener('click', (event) => dialog.open(event, 'rename', id));
  remove.addEventListener('click', (event) => dialog.open(event, 'remove', id));
  const buttons = gap(element('div', 'sp-row', rename, remove), '2');
  return {
    root: element('li', '', gap(element('div', 'sp-stack', element('div', '', name, host, note), buttons), '2')),
    follow(view) {
      say(name, view.name);
      say(host, view.host);
      say(note, view.note);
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

  draw(views: readonly V[]): void {
    const shown = new Set(views.map(({ key }) => key));
    for (const [key, row] of this.rows) {
      if (shown.has(key)) continue;
      row.root.remove();
      this.rows.delete(key);
    }
    for (const [at, view] of views.entries()) {
      const row = this.rows.get(view.key) ?? this.make(view);
      this.rows.set(view.key, row);
      row.follow(view);
      const there = this.list.children[at];
      if (there !== row.root) this.list.insertBefore(row.root, there ?? null);
    }
  }
}

const loneAsks = new List(alone, loneAsk);
const askRows = new List(byId('asks-list'), askRow);
const agentRows = new List(byId('working-list'), agentRow);
const knownRows = new List(byId('known-list'), knownRow);
const tabLinks = new List(tabs, tabLink);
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
    model = { ...model, said: text };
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
  say(lead, view.lead);
  say(said, view.said || '\u00a0'); // its line stays when it is empty, so that nothing below moves under a click
  notice.hidden = view.notice === undefined;
  say(byId('notice-title'), view.notice?.title ?? '');
  say(byId('notice-text'), view.notice?.text ?? '');
  drawAsks(view.asks);
  drawTabs(view.tabs);
  drawWorking(view.working);
  drawHubs(now);
  known.hidden = view.known.length === 0;
  knownRows.draw(view.known);
  drawSettings(view.settings);
  keepFocus(place);
  clearTimeout(drawAgain);
  if (view.wakeAt !== undefined) drawAgain = setTimeout(draw, Math.max(0, view.wakeAt - now) + 50);
}

/** The tabs; the one shown is brought into view in their row as they change, and nothing else moves: `scrollIntoView`
 * would also start the Tab key there. */
function drawTabs(shown: View['tabs']): void {
  tabs.hidden = shown.length === 0;
  tabLinks.draw(shown);
  const now = shown.map(({ key, current }) => `${key} ${current}`).join('\n');
  if (now === drawnTabs) return;
  drawnTabs = now;
  const link = tabs.querySelector('[aria-current]');
  if (link === null) return;
  const [row, at] = [tabs.getBoundingClientRect(), link.getBoundingClientRect()];
  if (at.left < row.left) tabs.scrollLeft += at.left - row.left;
  else if (at.right > row.right) tabs.scrollLeft += at.right - row.right;
}

/** One ask is an alert of its own; several are a list under their count. */
function drawAsks(shown: View['asks']): void {
  const rows = shown?.rows ?? [];
  const several = shown?.title !== undefined;
  alone.hidden = rows.length === 0 || several;
  asks.hidden = !several;
  say(asksTitle, shown?.title ?? '');
  loneAsks.draw(several ? [] : rows);
  askRows.draw(several ? rows : []);
}

function drawWorking(shown: View['working']): void {
  working.hidden = shown === undefined;
  agentRows.draw(shown?.rows ?? []);
  none.hidden = shown?.none === undefined;
  say(byId('none-title'), shown?.none?.title ?? '');
  say(byId('none-text'), shown?.none?.text ?? '');
  stopAll.hidden = shown?.stopAll === undefined;
  if (shown?.stopAll === undefined) return;
  stopsOf = shown.stopAll.of;
  setButton(stopAll, shown.stopAll, shown.stopAll.busy ? 'Stopping…' : shown.stopAll.text, '');
}

/** The switch of the hub whose tab shows, the list of them where the settings are, and the dialog while one is open. */
function drawHubs(now: number): void {
  const card = hubLogic.hubCard(model, location.hash, now);
  hub.hidden = card === undefined;
  if (card !== undefined) {
    hubShown = card.hub;
    say(byId('hub-title'), card.title);
    // as the check's: the switch shows what this browser holds, and moves only once the click was taken
    hubOn.checked = card.on;
    hubOn.setAttribute('aria-disabled', String(card.busy));
    say(byId('hub-text'), card.text);
  }
  const list = hubLogic.hubsCard(model, location.hash);
  hubsPart.hidden = list === undefined;
  hubsChange = list?.changes === true;
  hubAdd.hidden = !hubsChange;
  say(byId('hubs-text'), list?.text ?? '');
  hubRows.draw(list?.rows ?? []);
  dialog.draw();
}

function drawSettings(shown: View['settings']): void {
  settings.hidden = version.hidden = shown === undefined;
  if (shown === undefined) return;
  say(byId('settings-title'), shown.title);
  savedName = shown.typed;
  if (saving === 0 && document.activeElement !== nameInput) nameInput.value = savedName;
  say(byId('name-hint'), shown.hint);
  checkRow.hidden = shown.check === undefined;
  if (shown.check !== undefined) {
    // the switch shows what the relay holds, and moves only once the relay took the click
    check.checked = shown.check.on;
    check.setAttribute('aria-disabled', String(shown.check.busy));
    say(byId('check-text'), shown.check.text);
  }
  say(version, shown.version);
}

// ---- the focus -----------------------------------------------------------------------------------------------------

/** Where the focus is before a redraw: the element, its button's words, and its row in its section. */
interface Place {
  had: HTMLElement;
  section: Element | null;
  about: string | null;
  row: number;
}

const rowsIn = (section: Element | null): Element[] => [...(section?.querySelectorAll('li') ?? [])];

function focusPlace(): Place | undefined {
  const had = document.activeElement;
  if (!(had instanceof HTMLElement) || had === document.body) return undefined;
  const section = had.closest('section, #ask');
  const row = had.closest('li');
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

stopAll.addEventListener('click', (event) => void press(event, { kind: 'homeStopAll', of: stopsOf }));
hubOn.addEventListener('click', (event) => {
  const on = hubOn.checked; // as the click left it: it goes back until the background says so
  event.preventDefault();
  void press(event, { kind: 'homeHub', hub: hubShown, on });
});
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
// the person chose a tab, or the background sent this page to a hub's
addEventListener('hashchange', draw);
// a tab that could not ask (a developer tool was on it) asks again when the person comes back to it
addEventListener('focus', () => void read());

draw();
void read();
