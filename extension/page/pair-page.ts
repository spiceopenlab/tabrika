// The consent page of a pairing link, and of a program on this computer that asks to use the browser under a new name.
// It takes nothing from its own address: what it shows comes from the extension's background for this tab, which holds
// the link's code, and what it sends back is only the person's click, with the sites and length the person kept, and on
// a remote link's card the code and name the person typed. Its states, words and choices are the extension's own pure
// functions (src/pairing.ts, built beside this file as pairing.js and tested in Node, and the name rule of
// src/known-agents.ts, built as known-agents.js); this file draws them and passes the person's clicks on.

import type { Change, Keys, Logic, Model, Prompt, Step, View } from './logic.d.ts';

const logic = (await import(new URL('./pairing.js', import.meta.url).href)) as Logic;
const keys = (await import(new URL('./known-agents.js', import.meta.url).href)) as Keys;

/** How long the page waits for the relay before it says it does not answer (nothing is paired then). */
const RELAY_WAIT_MS = 5000;
const READ_EVERY_MS = 1000;

const who = byId('who');
const title = byId('title');
const calls = byId('calls');
const lead = byId('lead');
const why = byId('why');
const codeField = byId('code-field');
const codeLabel = byId('code-label');
const codeInput = byId('code') as HTMLInputElement;
const codeNote = byId('code-note');
const nameField = byId('name-field');
const nameInput = byId('name') as HTMLInputElement;
const nameWhy = byId('name-why');
const grant = byId('grant');
const choice = byId('choice') as HTMLFieldSetElement;
const sites = byId('sites');
const length = byId('length') as HTMLSelectElement;
const summary = byId('summary');
const detail = byId('detail');
const hint = byId('hint');
const status = byId('status');
const buttons = byId('buttons');
const allow = byId('allow') as HTMLButtonElement;
const refuse = byId('refuse') as HTMLButtonElement;
const different = byId('different') as HTMLButtonElement;
const cancel = byId('cancel') as HTMLButtonElement;

let model: Model = logic.PAGE_START;
let waitingSince = Date.now();
/** The end of the last wait before Allow turns on that a redraw is set for. */
let wakeAt = 0;
/** The state, and the line under the code field, the focus last moved to the code field for. */
let focusedFor = '';
/** A site's row: its item, its box, its access menu (a site asked Write) and its words. */
interface Row {
  item: HTMLLIElement;
  box: HTMLInputElement;
  access?: HTMLSelectElement;
  words: HTMLElement;
}

/** The ask whose rows are drawn, and each row's parts by host. */
let drawnAsk = '';
const rows = new Map<string, Row>();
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
  who.className = view.tone === undefined ? '' : view.tone === 'card' ? 'who' : `who ${view.tone}`;
  say(title, view.title);
  put(calls, view.calls);
  put(lead, view.lead);
  put(why, view.why);
  drawCode(view);
  drawName(view);
  put(grant, view.grant);
  drawChoice(view);
  put(detail, view.detail);
  put(hint, view.hint);
  put(status, view.status);
  say(allow, view.allow ?? 'Allow');
  say(refuse, view.refuse ?? 'Refuse');
  say(different, view.different ?? '');
  allow.hidden = view.allow === undefined;
  refuse.hidden = view.refuse === undefined;
  different.hidden = view.different === undefined;
  cancel.hidden = view.cancel !== true;
  buttons.hidden = allow.hidden && refuse.hidden && different.hidden && cancel.hidden;
  // Allow turns on only `ARM_MS` after the state offered it (pairing.ts): the page draws again then.
  allow.disabled = view.locked || view.allowOff;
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
  codeNote.className = code.matched ? 'note good' : code.note !== undefined && !code.locked ? 'note bad' : 'note';
  codeInput.setAttribute('aria-invalid', String(codeNote.className === 'note bad'));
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
  choice.disabled = view.locked;
  if (shown === undefined) return;
  const ask = JSON.stringify([shown.sites.map(({ host, askedWrite }) => [host, askedWrite]), shown.lengths]);
  if (ask !== drawnAsk) {
    drawnAsk = ask;
    rows.clear();
    sites.replaceChildren(...shown.sites.map((row, at) => siteRow(row.host, row.askedWrite, at)));
    length.replaceChildren(
      ...shown.lengths.map(({ ms, text }) => {
        const option = document.createElement('option');
        option.value = String(ms);
        option.textContent = text;
        return option;
      }),
    );
  }
  for (const row of shown.sites) {
    const parts = rows.get(row.host);
    if (parts === undefined) continue;
    parts.box.checked = row.kept;
    parts.item.classList.toggle('off', !row.kept);
    if (parts.access !== undefined) parts.access.value = row.write ? 'write' : 'read';
    put(parts.words, row.words);
  }
  length.value = String(shown.forMs);
  put(summary, shown.summary);
}

/** One site's row: its box, its host, its access (a menu on a site asked Write, else Read), and what that gives. */
function siteRow(host: string, askedWrite: boolean, at: number): HTMLLIElement {
  const item = document.createElement('li');
  const box = document.createElement('input');
  box.type = 'checkbox';
  box.id = `site-${at}`;
  box.addEventListener('change', () => change({ kind: 'kept', host, kept: box.checked }));
  const name = document.createElement('label');
  name.htmlFor = box.id;
  name.className = 'host';
  // a long host breaks after a dot, never inside a label
  for (const [index, label] of host.split('.').entries()) {
    if (index > 0) name.append('.', document.createElement('wbr'));
    name.append(label);
  }
  const words = document.createElement('span');
  words.className = 'words';
  words.id = `site-${at}-words`;
  box.setAttribute('aria-describedby', words.id);
  let access: HTMLSelectElement | undefined;
  if (askedWrite) {
    const menu = document.createElement('select');
    menu.setAttribute('aria-label', `Access on ${host}`);
    for (const [value, text] of [
      ['write', 'Write'],
      ['read', 'Read'],
    ] as const) {
      const option = document.createElement('option');
      option.value = value;
      option.textContent = text;
      menu.append(option);
    }
    menu.addEventListener('change', () => change({ kind: 'write', host, write: menu.value === 'write' }));
    access = menu;
  }
  const fixed = document.createElement('span');
  fixed.className = 'fixed';
  fixed.textContent = 'Read';
  item.append(box, name, access ?? fixed, words);
  rows.set(host, { item, box, words, ...(access === undefined ? {} : { access }) });
  return item;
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
different.addEventListener('click', (event) => void press(event, logic.onDifferent));
cancel.addEventListener('click', (event) => void press(event, logic.onCancel));
codeInput.addEventListener('input', typed);
nameInput.addEventListener('input', (event) => {
  if (event.isTrusted) change(named(nameInput.value, logic.pageView(model).name?.taken ?? []));
});
length.addEventListener('change', () => change({ kind: 'length', forMs: Number(length.value) }));
chrome.runtime.onMessage.addListener((message: unknown) => {
  const { kind, prompt: next } = (typeof message === 'object' && message !== null ? message : {}) as {
    kind?: unknown;
    prompt?: Prompt | null;
  };
  if (kind === 'pairPrompt' && next !== undefined) apply(next);
});

// A remote link swapped to this page before its meeting point's page could load (0.13.0) came with the link in this
// page's address, which the background has read: it leaves the address bar and this history entry, read by nothing here.
if (location.search !== '') history.replaceState(null, '', location.pathname);
render();
title.focus();
void read();
