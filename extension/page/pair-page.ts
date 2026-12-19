// The consent page of a pairing link, and of a program on this computer that asks to use the browser under a new name.
// It takes nothing from its own address: what it shows comes from the extension's background for this tab, which holds
// the link's code, and what it sends back is only the person's click, with the sites and length the person kept. Its
// states, words and choices are the extension's own pure functions (src/pairing.ts, built beside this file as
// pairing.js and tested in Node); this file draws them and passes the person's clicks on.

import type { Change, Logic, Model, Prompt, Shown, Step, View } from './logic.d.ts';

const logic = (await import(new URL('./pairing.js', import.meta.url).href)) as Logic;

/** How long the page waits for the relay before it says it does not answer (nothing is paired then). */
const RELAY_WAIT_MS = 5000;
const READ_EVERY_MS = 1000;
/** How long the number, or a local agent's ask, shows before its buttons answer. */
const ARM_MS = 1500;
/** The states whose buttons answer only `ARM_MS` after they show: the number takes the place of Allow, and a second
 * click meant for Allow must not land on Same number; a local agent's ask opens when a program chooses, and a click
 * meant for something else must not land on Allow. */
const ARMING: readonly Shown[] = ['check', 'local', 'local-all'];

const title = byId('title');
const lead = byId('lead');
const why = byId('why');
const number = byId('number');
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
const cancel = byId('cancel') as HTMLButtonElement;

let model: Model = logic.PAGE_START;
let drawn: Shown = 'loading';
let waitingSince = Date.now();
/** Until when the buttons of a state in `ARMING` stay off. */
let armedAt = 0;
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
  const previous = drawn;
  drawn = model.shown;
  if (ARMING.includes(model.shown) && previous !== model.shown) {
    armedAt = Date.now() + ARM_MS;
    setTimeout(render, ARM_MS + 50);
  }
  const arming = ARMING.includes(model.shown) && Date.now() < armedAt;
  say(title, view.title);
  put(lead, view.lead);
  put(why, view.why);
  put(number, view.number);
  drawChoice(view);
  put(detail, view.detail);
  put(hint, view.hint);
  put(status, view.status);
  say(allow, view.allow ?? 'Allow');
  say(refuse, view.refuse ?? 'Refuse');
  allow.hidden = view.allow === undefined;
  refuse.hidden = view.refuse === undefined;
  cancel.hidden = view.cancel !== true;
  buttons.hidden = allow.hidden && refuse.hidden && cancel.hidden;
  allow.disabled = view.locked || view.allowOff || arming;
  refuse.disabled = cancel.disabled = view.locked || arming;
  document.title = `Tabrika: ${view.title}`;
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

/** What the background says for this tab; `null` once it lost the link. */
function apply(next: Prompt | null): void {
  model = logic.pageState(next, model);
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
  if ((model.shown === 'loading' || model.shown === 'sending') && Date.now() - waitingSince > RELAY_WAIT_MS) {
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

allow.addEventListener('click', (event) => void press(event, logic.onAllow));
refuse.addEventListener('click', (event) => void press(event, logic.onRefuse));
cancel.addEventListener('click', (event) => void press(event, logic.onCancel));
length.addEventListener('change', () => change({ kind: 'length', forMs: Number(length.value) }));
chrome.runtime.onMessage.addListener((message: unknown) => {
  const { kind, prompt: next } = (typeof message === 'object' && message !== null ? message : {}) as {
    kind?: unknown;
    prompt?: Prompt | null;
  };
  if (kind === 'pairPrompt' && next !== undefined) apply(next);
});

render();
title.focus();
void read();
