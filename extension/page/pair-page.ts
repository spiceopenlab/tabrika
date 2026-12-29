// The consent page of a pairing link, and of a program on this computer that asks to use the browser under a new name.
// It takes nothing from its own address: what it shows comes from the extension's background for this tab, which holds
// the link's code, and what it sends back is only the person's click, with the sites and length the person kept, and on
// a remote link's card the code and name the person typed. Its states, words and choices are the extension's own pure
// functions (src/pairing.ts, built beside this file as pairing.js and tested in Node, and the name rule of
// src/known-agents.ts, built as known-agents.js); this file draws them with the design kit's parts (../kit) and passes
// the person's clicks on.

import type { Access, Change, Keys, Logic, Model, Prompt, SiteRow, Step, View } from './logic.d.ts';

const logic = (await import(new URL('./pairing.js', import.meta.url).href)) as Logic;
const keys = (await import(new URL('./known-agents.js', import.meta.url).href)) as Keys;

/** How long the page waits for the relay before it says it does not answer (nothing is paired then). */
const RELAY_WAIT_MS = 5000;
const READ_EVERY_MS = 1000;

/** The kit's classes for each tone of the box under the title. */
const TONES = {
  success: 'sp-alert sp-success',
  warning: 'sp-alert sp-warning',
  danger: 'sp-alert sp-danger',
} as const;

const title = byId('title');
/** The folder a tool of this computer asks for, whole, under the title. */
const path = document.createElement('p');
path.className = 'sp-mono';
path.dir = 'ltr';
title.after(path);
const calls = byId('calls');
const lead = byId('lead');
const notice = byId('notice');
const noticeHead = byId('notice-head');
const noticeText = byId('notice-text');
const why = byId('why');
const codeField = byId('code-field');
const codeLabel = byId('code-label');
const codeInput = byId('code') as HTMLInputElement;
const codeNote = byId('code-note');
const nameField = byId('name-field');
const nameInput = byId('name') as HTMLInputElement;
const nameWhy = byId('name-why');
const choice = byId('choice');
const sites = byId('sites');
const words = byId('words');
const length = byId('length');
const lengths = byId('lengths');
const changed = byId('changed');
const detail = byId('detail');
const everyText = byId('every-text');
const bar = byId('bar');
const summary = byId('summary');
const summaryDoes = byId('summary-does');
const summaryText = byId('summary-text');
const hint = byId('hint');
const status = byId('status');
const buttons = byId('buttons');
const allow = byId('allow') as HTMLButtonElement;
const refuse = byId('refuse') as HTMLButtonElement;
const every = byId('every') as HTMLButtonElement;
const different = byId('different') as HTMLButtonElement;
const cancel = byId('cancel') as HTMLButtonElement;
const hub = byId('hub') as HTMLButtonElement;

let model: Model = logic.PAGE_START;
let waitingSince = Date.now();
/** The end of the last wait before Allow turns on that a redraw is set for. */
let wakeAt = 0;
/** The state, and the line under the code field, the focus last moved to the code field for. */
let focusedFor = '';
/** A site's row: its picks, and the tick under it that skips the second question, on a site that offers Change. */
interface Row {
  picks: Map<Access, HTMLInputElement>;
  skip?: { line: HTMLElement; box: HTMLInputElement; text: HTMLElement };
}

/** The ask whose rows are drawn, each row's parts by host, and the picks of a length by length. */
let drawnAsk = '';
const rows = new Map<string, Row>();
const lengthPicks = new Map<number, HTMLInputElement>();
let reading = false;
let timer: ReturnType<typeof setTimeout> | undefined;

function byId(id: string): HTMLElement {
  const found = document.getElementById(id);
  if (found === null) throw new Error(`pair.html lacks #${id}`);
  return found;
}

/** Sets a part's text; untouched when it says the same, so nothing is announced again. */
function say(element: HTMLElement, text: string): void {
  if (element.textContent !== text) element.textContent = text;
}

/** Sets a part's text, and shows the part only when there is one. */
function put(element: HTMLElement, text: string | undefined): void {
  element.hidden = text === undefined || text === '';
  say(element, text ?? '');
}

function render(): void {
  const view = logic.pageView(model);
  say(title, view.title);
  drawPath(view.path);
  put(calls, view.calls);
  put(lead, view.lead);
  drawNotice(view);
  put(why, view.why);
  drawCode(view);
  drawName(view);
  drawChoice(view);
  put(detail, view.detail);
  put(everyText, view.every?.text);
  put(hint, view.hint);
  put(status, view.status);
  say(allow, view.allow ?? 'Allow');
  say(refuse, view.refuse ?? 'Refuse');
  say(different, view.different ?? '');
  allow.hidden = view.allow === undefined;
  refuse.hidden = view.refuse === undefined;
  different.hidden = view.different === undefined;
  cancel.hidden = view.cancel !== true;
  put(every, view.every?.press);
  put(hub, view.hub);
  // beside Allow, Refuse is the quiet one; where it is the only answer, or keeps a site at Read, it shows as a button
  refuse.className = view.choice !== undefined ? 'sp-btn sp-ghost' : 'sp-btn sp-secondary';
  buttons.hidden = [allow, refuse, every, different, cancel, hub].every((button) => button.hidden);
  bar.hidden = buttons.hidden && hint.hidden && status.hidden;
  // Allow turns on only `ARM_MS` after the state offered it (pairing.ts): the page draws again then.
  allow.disabled = every.disabled = view.locked || view.allowOff;
  refuse.disabled = different.disabled = cancel.disabled = view.locked || view.refuseOff === true;
  if (view.wakeAt !== undefined && view.wakeAt !== wakeAt) {
    wakeAt = view.wakeAt;
    setTimeout(render, Math.max(0, view.wakeAt - Date.now()) + 50);
  }
  const focusKey = view.focus === 'code' ? `${model.shown} ${view.code?.note ?? ''}` : '';
  if (focusKey !== '' && focusKey !== focusedFor) codeInput.focus();
  focusedFor = focusKey;
  document.title = `Tabrika: ${view.title}`;
}

/** A folder's whole path, as text: a long one takes the lines it needs. Each name in it stands apart, so that one written
 * from right to left leaves the others in their place. */
function drawPath(text = ''): void {
  path.hidden = text === '';
  if (path.textContent === text) return;
  path.replaceChildren(
    ...text.split(/([/\\])/).map((part) => {
      if (part === '/' || part === '\\') return part;
      const name = document.createElement('bdi');
      name.textContent = part;
      return name;
    }),
  );
}

/** The coloured box under the title. */
function drawNotice(view: View): void {
  const shown = view.notice;
  notice.hidden = shown === undefined;
  if (shown === undefined) return;
  notice.className = TONES[shown.tone];
  put(noticeHead, shown.head);
  say(noticeText, shown.text);
}

/** A remote link's code field: its label, what is typed (emptied after a wrong code), the line under it; read only
 * once the code matched and while it is checked. */
function drawCode(view: View): void {
  const code = view.code;
  codeField.hidden = code === undefined;
  if (code === undefined) return;
  say(codeLabel, code.label);
  if (codeInput.value !== code.value) codeInput.value = code.value;
  codeInput.readOnly = code.locked || view.locked;
  put(codeNote, code.note);
  const wrong = code.note !== undefined && !code.locked;
  codeNote.className = wrong ? 'sp-error' : 'sp-hint';
  codeInput.setAttribute('aria-invalid', String(wrong));
}

/** A new agent's name field, and why its name is refused. */
function drawName(view: View): void {
  const name = view.name;
  nameField.hidden = name === undefined;
  if (name === undefined) return;
  if (nameInput.value !== name.value) nameInput.value = name.value;
  nameInput.readOnly = view.locked;
  put(nameWhy, name.why);
  nameInput.setAttribute('aria-invalid', String(name.why !== undefined));
}

/** The name as typed, with why it is refused beside the names this profile saved (known-agents.ts, `nameFree`). */
function named(value: string, taken: readonly string[]): Change {
  const check = keys.nameFree(
    value,
    taken.map((each) => ({ name: each })),
  );
  return { kind: 'name', name: value, why: check.ok ? undefined : check.why };
}

/** The sites, their access and the length: the rows are made once per ask, then only their state changes, so the
 * focus stays where the person left it. */
function drawChoice(view: View): void {
  const shown = view.choice;
  choice.hidden = shown === undefined;
  const said = shown?.summary;
  summary.hidden = said === undefined;
  say(summaryDoes, said?.does ?? '');
  say(summaryText, said?.text ?? '');
  if (shown === undefined) return;
  const ask = JSON.stringify([shown.sites.map(({ host, askedChange }) => [host, askedChange]), shown.lengths]);
  if (ask !== drawnAsk) {
    drawnAsk = ask;
    rows.clear();
    lengthPicks.clear();
    sites.replaceChildren(...shown.sites.map((row, at) => siteRow(row, at)));
    lengths.replaceChildren(...shown.lengths.map(({ ms, text }) => lengthPick(ms, text)));
  }
  for (const row of shown.sites) {
    const parts = rows.get(row.host);
    if (parts === undefined) continue;
    for (const [access, radio] of parts.picks) radio.checked = access === row.access;
    if (parts.skip === undefined) continue;
    parts.skip.line.hidden = row.skip === undefined;
    parts.skip.box.checked = row.skip?.ticked === true;
    say(parts.skip.text, `${row.skip?.text ?? ''} `);
  }
  say(words, shown.words);
  say(length, shown.length);
  for (const [ms, radio] of lengthPicks) radio.checked = ms === shown.forMs;
  put(changed, shown.changed);
  // locked while the answer is on its way
  for (const input of choice.querySelectorAll('input')) input.disabled = view.locked;
}

/** A radio with its label. The person's pick changes the page; a script's leaves it as it was. */
function pick(name: string, text: string, made: Change): { line: HTMLLabelElement; input: HTMLInputElement } {
  const line = document.createElement('label');
  line.className = 'sp-row';
  const input = document.createElement('input');
  input.type = 'radio';
  input.name = name;
  input.className = 'sp-radio';
  input.addEventListener('change', (event) => (event.isTrusted ? change(made) : render()));
  line.append(input, text);
  return { line, input };
}

const ACCESS: readonly (readonly [Access, string])[] = [
  ['off', 'Off'],
  ['read', 'Read'],
  ['change', 'Change'],
];

/** One site's row: its name, one pick of Off, Read or Change (Change only where the agent asked it), and under them,
 * on a site that offers Change, the tick that skips the second question. */
function siteRow({ host, askedChange, note }: SiteRow, at: number): HTMLElement {
  const row = document.createElement('div');
  row.className = 'sp-stack';
  row.dataset.gap = '3';
  const group = document.createElement('fieldset');
  const name = document.createElement('legend');
  const strong = document.createElement('b');
  putHost(strong, host);
  name.append(strong);
  const line = document.createElement('div');
  line.className = 'sp-row';
  line.dataset.gap = '5';
  const picks: Row['picks'] = new Map();
  for (const [access, text] of ACCESS) {
    if (access === 'change' && !askedChange) continue;
    const made = pick(`site-${at}`, text, { kind: 'access', host, access });
    picks.set(access, made.input);
    line.append(made.line);
  }
  picks.get('change')?.setAttribute('aria-describedby', 'words');
  group.append(name, line);
  row.append(group);
  if (note !== undefined) {
    const where = document.createElement('p');
    where.className = 'sp-hint';
    where.id = `site-${at}-note`;
    where.textContent = note;
    group.setAttribute('aria-describedby', where.id);
    row.append(where);
  }
  const parts: Row = { picks };
  if (askedChange) {
    parts.skip = skipTick(host);
    row.append(parts.skip.line);
  }
  rows.set(host, parts);
  return row;
}

/** The tick under a site set to Change. Only the person's own click ticks it: a script's leaves it as it was. */
function skipTick(host: string): NonNullable<Row['skip']> {
  const line = document.createElement('label');
  line.className = 'sp-row';
  line.dataset.wrap = 'none';
  const box = document.createElement('input');
  box.type = 'checkbox';
  box.className = 'sp-checkbox';
  box.addEventListener('change', (event) =>
    event.isTrusted ? change({ kind: 'skip', host, skip: box.checked }) : render(),
  );
  const said = document.createElement('span');
  const text = document.createElement('span');
  const name = document.createElement('span');
  putHost(name, host);
  said.append(text, name);
  line.append(box, said);
  return { line, box, text };
}

/** One length of the menu. */
function lengthPick(ms: number, text: string): HTMLElement {
  const { line, input } = pick('length', text, { kind: 'length', forMs: ms });
  lengthPicks.set(ms, input);
  return line;
}

/** The longest host shown on one line, whatever the page's width. */
const HOST_LINE = 24;

/** A host as text: a long one breaks after a dot, never inside a label. */
function putHost(element: HTMLElement, host: string): void {
  if (host.length <= HOST_LINE) {
    element.append(host);
    return;
  }
  for (const [index, label] of host.split('.').entries()) {
    if (index > 0) element.append('.', document.createElement('wbr'));
    element.append(label);
  }
}

function change(made: Change): void {
  model = logic.choose(model, made);
  render();
}

/** What the background says for this tab; `null` once it lost the link. A name field that shows a name the page has not
 * checked yet (the one it starts with) is checked first. */
function apply(next: Prompt | null): void {
  model = logic.pageState(next, model);
  const name = logic.pageView(model).name;
  if (name?.unchecked === true) model = logic.choose(model, named(name.value, name.taken));
  render();
}

async function read(): Promise<void> {
  if (reading) return;
  reading = true;
  clearTimeout(timer);
  try {
    apply((await chrome.runtime.sendMessage({ kind: 'pairPrompt' })) as Prompt | null);
  } catch {
    // the background is restarting: read again
  } finally {
    reading = false;
  }
  if (logic.PAGE_FINAL.includes(model.shown) || model.shown === 'relay-down') return;
  const waiting = model.shown === 'loading' || model.shown === 'sending' || model.checking !== undefined;
  if (waiting && Date.now() - waitingSince > RELAY_WAIT_MS) {
    model = { ...model, shown: 'relay-down' };
    render();
    return;
  }
  timer = setTimeout(() => void read(), READ_EVERY_MS);
}

/** Only the person's own click answers: a click sent by a script (not trusted) does nothing. Enter or Space on a
 * focused button is the person's click too. The answer goes once: the page is `sending` after it. */
async function press(event: MouseEvent, step: (now: Model) => Step): Promise<void> {
  if (!event.isTrusted) return;
  const { model: next, send } = step(model);
  if (send === undefined) return;
  await sendStep(next, send);
}

/** The page after a step, then its message to the background; nothing answering is `relay-down`. */
async function sendStep(next: Model, send: Record<string, unknown>): Promise<void> {
  model = next;
  render();
  waitingSince = Date.now();
  const sent = (await chrome.runtime.sendMessage(send).catch(() => false)) as boolean;
  if (!sent) {
    model = { ...model, shown: 'relay-down' };
    render();
    return;
  }
  void read();
}

/** The person's typing in the code field (a script's typing does nothing): six digits go once for the relay to check. */
function typed(event: Event): void {
  if (!event.isTrusted) return;
  const { model: next, send } = logic.onCode(model, codeInput.value);
  if (send !== undefined) {
    void sendStep(next, send);
    return;
  }
  model = next;
  render();
}

allow.addEventListener('click', (event) => void press(event, logic.onAllow));
refuse.addEventListener('click', (event) => void press(event, logic.onRefuse));
every.addEventListener('click', (event) => void press(event, logic.onEvery));
different.addEventListener('click', (event) => void press(event, logic.onDifferent));
cancel.addEventListener('click', (event) => void press(event, logic.onCancel));
hub.addEventListener('click', (event) => void press(event, logic.onHub));
codeInput.addEventListener('input', typed);
// the bar at the bottom never hides what the keyboard reaches
document.addEventListener('focusin', ({ target }) => {
  if (!(target instanceof HTMLElement) || bar.hidden || bar.contains(target)) return;
  if (target.getBoundingClientRect().bottom > bar.getBoundingClientRect().top)
    target.scrollIntoView({ block: 'center' });
});
nameInput.addEventListener('input', (event) => {
  if (event.isTrusted) change(named(nameInput.value, logic.pageView(model).name?.taken ?? []));
});
chrome.runtime.onMessage.addListener((message: unknown) => {
  const { kind, prompt: next } = (typeof message === 'object' && message !== null ? message : {}) as {
    kind?: unknown;
    prompt?: Prompt | null;
  };
  if (kind === 'pairPrompt' && next !== undefined) apply(next);
});

// A remote link swapped to this page before its hub's page could load (0.13.0) came with the link in this
// page's address, which the background has read: it leaves the address bar and this history entry, read by nothing here.
if (location.search !== '') history.replaceState(null, '', location.pathname);
render();
title.focus({ focusVisible: false });
void read();
