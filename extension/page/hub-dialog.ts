// The home page's dialog that adds, renames or removes a hub (0.20.0): one native <dialog>, filled for each. What it says
// and what a press sends are pure functions (src/hub-view.ts, built beside this file as hub-view.js and tested in Node);
// this file draws them and passes the presses on. Closing it, or the page, stops no change that is on its way: the
// background waits for the relay's answer. Everything goes in as text.

import type { HubDialog, HubLogic, HubResult, Model } from './home-logic.d.ts';

/** What the dialog needs of the page (home-page.ts). */
export interface DialogHost {
  logic: HubLogic;
  /** The page's state now. */
  model(): Model;
  /** Asks the background for a change of the hubs, and gives its answer. */
  send(action: { kind: string }): Promise<HubResult>;
  /** Says what became of a change once the dialog was closed; nothing for one that shows by itself. */
  told(text: string): void;
  /** Puts the focus back on the page when the button that opened the dialog is gone. */
  back(): void;
}

function part<E extends HTMLElement>(id: string): E {
  const found = document.getElementById(id);
  if (found === null) throw new Error(`home.html lacks #${id}`);
  return found as E;
}

function put(element: HTMLElement, text: string | undefined): void {
  element.hidden = text === undefined || text === '';
  if (element.textContent !== (text ?? '')) element.textContent = text ?? '';
}

export class HubDialogBox {
  private readonly host: DialogHost;
  private readonly box = part<HTMLDialogElement>('dialog');
  private readonly name = part<HTMLInputElement>('hub-name');
  private readonly address = part<HTMLInputElement>('hub-host');
  private readonly button = part<HTMLButtonElement>('dialog-press');
  /** What the dialog is about; none while it is closed. */
  private shown: HubDialog | undefined;

  constructor(host: DialogHost) {
    this.host = host;
    part('dialog-form').addEventListener('submit', (event) => {
      event.preventDefault(); // nothing leaves the page: the background is asked
      if (event.isTrusted) void this.press();
    });
    part('dialog-close').addEventListener('click', () => this.box.close());
    this.box.addEventListener('close', () => {
      this.shown = undefined;
      const { activeElement: at } = document;
      if (at === null || at === document.body || this.box.contains(at)) this.host.back();
    });
  }

  /** Opens it, on the hub whose button the person clicked (its id), or to add one. */
  open(event: Event, what: HubDialog['what'], hub?: string): void {
    if (!event.isTrusted || this.box.open) return;
    this.shown = this.host.logic.hubDialog(this.host.model(), what, hub);
    if (this.shown === undefined) return;
    this.name.value = this.shown.hub?.name ?? '';
    this.address.value = '';
    this.draw();
    this.box.showModal();
    if (what === 'rename') this.name.select();
  }

  /** Draws it as things stand now; what the person typed is left alone. */
  draw(): void {
    if (this.shown === undefined) return;
    const view = this.host.logic.hubDialogView(this.host.model(), this.shown);
    put(part('dialog-title'), view.title);
    const lines = part('dialog-text');
    if ([...lines.children].map(({ textContent }) => textContent).join('\n') !== view.text.join('\n')) {
      lines.replaceChildren(
        ...view.text.map((text) => {
          const line = document.createElement('p');
          line.textContent = text;
          return line;
        }),
      );
    }
    this.field('hub-name', this.name, view.name, view.press.busy);
    this.field('hub-host', this.address, view.host, view.press.busy);
    part('dialog-failed').hidden = view.failed === undefined;
    put(part('dialog-failed-head'), view.failed?.head);
    put(part('dialog-failed-text'), view.failed?.text);
    put(part('dialog-status'), view.status);
    // the button that waits stays in the tab order and says so, so the focus stays
    put(this.button, view.press.text);
    this.button.className = view.press.danger ? 'sp-btn sp-danger' : 'sp-btn';
    this.button.setAttribute('aria-disabled', String(view.press.busy));
    this.button.setAttribute('aria-busy', String(view.press.busy));
  }

  private field(id: string, input: HTMLInputElement, view: { wrong?: string } | undefined, busy: boolean): void {
    part(`${id}-field`).hidden = view === undefined;
    input.readOnly = busy;
    if (view?.wrong === undefined) input.removeAttribute('aria-invalid');
    else input.setAttribute('aria-invalid', 'true');
    put(part(`${id}-wrong`), view?.wrong);
  }

  /** The person pressed its button, or Enter in a field. */
  private async press(): Promise<void> {
    const { logic, model, send, told } = this.host;
    if (this.shown === undefined) return;
    const step = logic.hubPress(model(), this.shown, { name: this.name.value, host: this.address.value });
    const asked = step.dialog;
    this.shown = asked;
    this.draw();
    if (step.send === undefined) {
      this.focusWrong();
      return;
    }
    const result = await send(step.send);
    if (this.shown !== asked) {
      told(logic.hubLate(asked, result)); // the person closed it, and may have opened another
      return;
    }
    const next = logic.hubAnswered(asked, result);
    if (next === undefined) {
      this.box.close();
      return;
    }
    this.shown = next;
    this.draw();
    this.focusWrong();
  }

  private focusWrong(): void {
    this.box.querySelector<HTMLInputElement>('input[aria-invalid="true"]')?.focus();
  }
}
