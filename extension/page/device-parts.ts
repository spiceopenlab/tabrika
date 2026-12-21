// The home page's part for the phones and other browsers added to the hubs that are on (0.21.0): one list of them all,
// made here whole so that the page may put it anywhere, and one native <dialog> that adds or removes a device. What it
// says, and what a press does, are pure functions (src/device-view.ts, built beside this file as device-view.js and
// tested in Node); this file draws them and passes the presses on. The invite is the background's: closing the page ends
// nothing, and a page opened again shows the same one. Everything goes in as text, but the QR code, which our own encoder
// draws (qr.js).

import type {
  DeviceAgent,
  DeviceAsk,
  DeviceButton,
  DeviceDialog,
  DeviceList,
  DeviceLogic,
  DeviceRow,
  DeviceSwitch,
  QrLogic,
} from './device-logic.d.ts';
import type { Model, Times } from './home-logic.d.ts';
import { byId, element, gap, List, type Part, say, setButton } from './parts.js';

const logic = (await import(new URL('./device-view.js', import.meta.url).href)) as DeviceLogic;
const qr = (await import(new URL('./qr.js', import.meta.url).href)) as QrLogic;
const times = (await import(new URL('./pairing.js', import.meta.url).href)) as Times;

/** How large a square of the QR code is, in whole pixels so that its edges stay sharp: smaller when it has many, so that
 * it fits a panel of 320 pixels. */
const SQUARE = 4;
const SMALL_SQUARE = 3;
const MANY = 59;

/** What this part needs of the page (home-page.ts). */
export interface DevicesHost {
  /** Where the list goes. */
  place: HTMLElement;
  /** The page's state now. */
  model(): Model;
  /** Asks the background, and gives its answer once the page read how things stand after it. */
  send(action: DeviceAsk): Promise<unknown>;
  /** Says on the page what became of a press that no dialog says. */
  told(text: string): void;
  /** Draws the page again. */
  draw(): void;
}

const LOOKS: Readonly<Record<DeviceButton['look'], string>> = {
  primary: 'sp-btn',
  secondary: 'sp-btn sp-secondary',
  ghost: 'sp-btn sp-ghost',
  danger: 'sp-btn sp-danger',
};
const TONES = { info: 'sp-alert sp-info', success: 'sp-alert sp-success', danger: 'sp-alert sp-danger' } as const;

function follow(button: HTMLButtonElement, view: DeviceButton, small: boolean): void {
  button.className = LOOKS[view.look];
  button.classList.toggle('sp-sm', small);
  setButton(button, view, view.text, view.about);
}

/** An agent, and until when it works. */
function agentRow(): Part<DeviceAgent> {
  const name = element('b', 'sp-small');
  const until = element('span', 'sp-hint');
  const line = gap(element('div', 'sp-row', name, until), '2');
  return {
    root: element('li', '', line),
    follow: (view) => {
      say(name, view.name);
      say(until, view.until);
    },
  };
}

export class DevicesPart {
  private readonly host: DevicesHost;
  private readonly list: Part<DeviceList>;
  private readonly choices: List<DeviceButton>;
  private readonly agents = new List<DeviceAgent>(byId('device-agents'), () => agentRow());
  private readonly stop = byId<HTMLInputElement>('device-stop');
  private readonly box = byId<HTMLDialogElement>('device-dialog');
  private readonly code = byId<HTMLInputElement>('device-code');
  private readonly scan = byId('device-scan');
  private readonly again = byId<HTMLDetailsElement>('device-again');
  private readonly copy = byId<HTMLButtonElement>('device-copy');
  private readonly close = byId<HTMLButtonElement>('device-close');
  private readonly main = byId<HTMLButtonElement>('device-press');
  /** The page's own state of them: when each button showed, and what became of the last press. */
  private page = logic.DEVICE_START;
  /** What each fixed button means as last drawn: a press does that, and nothing the person did not see. */
  private buttons: { copy?: DeviceButton; close?: DeviceButton; main?: DeviceButton; stop?: DeviceButton } = {};
  /** The link whose QR code is drawn, and the one the code in the field was typed for: it stays there while its device is
   * being saved, in case that fails. */
  private link = '';
  private typedFor = '';

  constructor(host: DevicesHost) {
    this.host = host;
    this.list = this.wholeList();
    host.place.append(this.list.root);
    this.choices = new List(byId('device-choices'), (first) => this.button(first));
    this.copy.addEventListener('click', (event) => void this.press(event, this.buttons.copy));
    this.close.addEventListener('click', (event) => void this.press(event, this.buttons.close));
    // the tick is the page's own until Remove is pressed: drawn again, so that a script's click leaves it as it was
    this.stop.addEventListener('change', (event) => {
      void this.press(event, this.buttons.stop);
      this.host.draw();
    });
    byId('device-form').addEventListener('submit', (event) => {
      event.preventDefault(); // nothing leaves the page: the background is asked
      void this.press(event, this.buttons.main);
    });
    // Escape is Cancel: the background ends the invite, and the dialog closes once it did
    this.box.addEventListener('cancel', (event) => {
      event.preventDefault();
      void this.press(event, this.buttons.close);
    });
    this.box.addEventListener('close', () => {
      const { activeElement: at } = document;
      if (at !== null && at !== document.body && !this.box.contains(at)) return;
      byId(host.place.hidden ? 'title' : 'devices-title').focus();
    });
  }

  /** Draws the list, while the page shows it, and the dialog, as things stand at `now`; gives when something they show
   * passes. */
  draw(now: number, shown: boolean): number | undefined {
    const { host } = this;
    const { page, list, dialog, wakeAt } = logic.deviceView(host.model(), this.page, shown, now, times.whenText);
    this.page = page;
    host.place.hidden = list === undefined;
    if (list !== undefined) this.list.follow(list);
    if (dialog !== undefined) this.fill(dialog);
    else if (this.box.open) this.box.close();
    if (dialog === undefined) {
      this.drawCode('');
      this.code.value = this.typedFor = '';
    }
    return wakeAt;
  }

  /** The list: its title with Add a device, then in one card a line, a row for each device, and the switches under them. */
  private wholeList(): Part<DeviceList> {
    const title = element('h2', 'sp-small', 'Phones and other browsers');
    title.id = 'devices-title';
    title.tabIndex = -1;
    const actions = new List<DeviceButton>(element('div', 'sp-row'), (first) => this.button(first));
    const text = element('p', 'sp-small sp-muted');
    const list = element('ul', 'sp-list');
    list.dataset.variant = 'rows';
    const rows = new List<DeviceRow>(list, () => this.row());
    const switched = element('ul', 'sp-list');
    switched.dataset.variant = 'rows';
    const switches = new List<DeviceSwitch>(switched, (first) => this.toggle(first));
    const header = element('header', 'sp-row', title, actions.list);
    header.dataset.justify = 'between';
    return {
      root: gap(element('div', 'sp-stack', header, element('div', 'sp-card', text, list, switched)), '2'),
      follow: (view) => {
        actions.draw(view.add === undefined ? [] : [view.add]);
        say(text, view.text);
        rows.draw(view.rows);
        switches.draw(view.switches);
      },
    };
  }

  /** A device: its name and one line with Remove beside them, and under them the answers when its line asks. */
  private row(): Part<DeviceRow> {
    const name = element('b');
    const shared = element('span', 'sp-badge', 'Shared');
    const line = element('span', 'sp-hint');
    const words = gap(element('div', 'sp-stack sp-grow', element('div', '', name, ' ', shared), line), '0');
    const side = new List<DeviceButton>(element('div', 'sp-row'), (first) => this.button(first));
    const answers = new List<DeviceButton>(gap(element('div', 'sp-row'), '2'), (first) => this.button(first));
    const top = gap(element('div', 'sp-row', words, side.list), '3');
    top.dataset.wrap = 'none';
    return {
      // one element in the item: the kit parts a second one from it as it parts two items
      root: element('li', '', gap(element('div', 'sp-stack', top, answers.list), '2')),
      follow: (view) => {
        say(name, view.name);
        shared.hidden = !view.shared;
        say(line, view.line);
        side.draw(view.remove === undefined ? [] : [view.remove]);
        answers.draw(view.answers);
      },
    };
  }

  /** A switch, with its words beside it: it turns once the background says so, and not as it is pressed. */
  private toggle(first: DeviceSwitch): Part<DeviceSwitch> {
    let shown = first;
    const label = element('b', 'sp-small');
    const text = element('span', 'sp-hint');
    const input = element('input', 'sp-switch');
    input.type = 'checkbox';
    input.setAttribute('role', 'switch');
    text.id = `device-switch-${first.key}`;
    input.setAttribute('aria-describedby', text.id);
    input.addEventListener('click', (event) => {
      event.preventDefault();
      void this.press(event, shown.press);
    });
    const line = gap(
      element('label', 'sp-row', gap(element('span', 'sp-stack sp-grow', label, text), '0'), input),
      '3',
    );
    line.dataset.wrap = 'none';
    return {
      root: element('li', '', line),
      follow: (view) => {
        shown = view;
        say(label, view.label);
        say(text, view.text);
        input.checked = view.on;
        input.setAttribute('aria-label', view.label);
        input.setAttribute('aria-disabled', String(view.press.off || view.press.busy));
      },
    };
  }

  private button(first: DeviceButton): Part<DeviceButton> {
    let shown = first;
    const root = element('button');
    root.type = 'button';
    root.addEventListener('click', (event) => void this.press(event, shown));
    return {
      root,
      follow: (view) => {
        shown = view;
        follow(root, view, true);
      },
    };
  }

  private fixed(
    name: 'copy' | 'close' | 'main',
    button: HTMLButtonElement,
    view: DeviceButton | undefined,
    small = false,
  ): void {
    button.hidden = view === undefined;
    if (view === undefined) {
      delete this.buttons[name];
      return;
    }
    this.buttons[name] = view;
    follow(button, view, small);
  }

  // ---- the dialog --------------------------------------------------------------------------------------------------

  private fill(view: DeviceDialog): void {
    const { alert, device, field, scan } = view;
    say(byId('device-title'), view.title);
    say(byId('device-about'), view.about);
    this.line('device-text', view.text);
    byId('device-agents-part').hidden = view.agents === undefined;
    say(byId('device-agents-text'), view.agents?.text ?? '');
    this.agents.draw(view.agents?.rows ?? []);
    this.fillStop(view.stop);
    const box = byId('device-alert');
    box.hidden = alert === undefined;
    if (alert !== undefined) box.className = TONES[alert.tone];
    say(byId('device-alert-head'), alert?.head ?? '');
    say(byId('device-alert-text'), alert?.text ?? '');
    this.line('device-status', view.status);
    byId('device-who').hidden = device === undefined;
    say(byId('device-name'), device?.name ?? '');
    say(byId('device-email'), device === undefined ? '' : `, signed in as ${device.email}`);
    this.fillScan(scan);
    this.choices.draw(view.choices ?? []);
    byId('device-field').hidden = field === undefined;
    say(byId('device-label'), field?.label ?? '');
    this.line('device-hint', field?.hint);
    this.line('device-wrong', field?.wrong);
    if (field === undefined || field.wrong === '') this.code.removeAttribute('aria-invalid');
    else this.code.setAttribute('aria-invalid', 'true');
    this.fixed('close', this.close, view.close);
    this.fixed('main', this.main, view.press);
    this.show(field !== undefined && scan?.aside === true);
  }

  /** The tick of what stops with a removed device. */
  private fillStop(view: DeviceSwitch | undefined): void {
    byId('device-stop-line').hidden = view === undefined;
    say(byId('device-stop-label'), view?.label ?? '');
    say(byId('device-stop-text'), view?.text ?? '');
    if (view === undefined) {
      delete this.buttons.stop;
      return;
    }
    this.buttons.stop = view.press;
    this.stop.checked = view.on;
    this.stop.disabled = view.press.busy;
  }

  private line(id: string, text = ''): void {
    byId(id).hidden = text === '';
    say(byId(id), text);
  }

  /** The QR code and the link: at the top until a device asks, then folded under the code's field. */
  private fillScan(scan: DeviceDialog['scan']): void {
    this.scan.hidden = scan === undefined;
    this.again.hidden = scan?.aside !== true;
    const aside = this.again.contains(this.scan);
    if (scan?.aside === true && !aside) {
      this.again.open = false;
      this.again.append(this.scan);
    } else if (scan?.aside === false && aside) byId('device-status').before(this.scan);
    this.fixed('copy', this.copy, scan?.copy, true);
    this.line('device-copied', scan?.copied);
    this.drawCode(scan?.link ?? '');
  }

  /** Draws a link's QR code; none for no link. */
  private drawCode(link: string): void {
    if (link === this.link) return;
    this.link = link;
    if (link !== '' && link !== this.typedFor) {
      this.code.value = '';
      this.typedFor = link;
    }
    // a link too long for a QR code draws none: the link itself is there to copy
    const rows = link === '' ? [] : (qr.qrCode(link) ?? []);
    const size = String(rows.length * (rows.length > MANY ? SMALL_SQUARE : SQUARE));
    const picture = byId<SVGSVGElement>('device-qr');
    picture.setAttribute('viewBox', `0 0 ${rows.length} ${rows.length}`);
    picture.setAttribute('width', size);
    picture.setAttribute('height', size);
    byId<SVGPathElement>('device-qr-path').setAttribute('d', qr.qrPath(rows));
  }

  /** Opens the dialog when it is closed and no other is open, and keeps the focus on a part that shows: on the code's
   * field once a device waits (`typing`), else on the title, so that no key answers by surprise. */
  private show(typing: boolean): void {
    const title = byId('device-title');
    if (!this.box.open) {
      if (document.querySelector('dialog[open]') !== null) return;
      this.box.showModal();
      title.focus();
    }
    const { activeElement: at } = document;
    const lost =
      at === null || !this.box.contains(at) || at.closest('[hidden], details:not([open]) > :not(summary)') !== null;
    if (typing && (lost || at === title)) this.code.focus();
    else if (lost) title.focus();
  }

  // ---- a press -----------------------------------------------------------------------------------------------------

  /** Only the person's own click or key counts: one sent by a script (not trusted) does nothing. */
  private async press(event: Event, button: DeviceButton | undefined): Promise<void> {
    if (!event.isTrusted || button === undefined) return;
    const { page, act } = logic.devicePress(this.page, this.host.model(), button, this.code.value, Date.now());
    this.page = page;
    this.host.draw();
    if (act?.copy !== undefined) {
      const copied = await navigator.clipboard.writeText(act.copy).then(
        () => true,
        () => false,
      );
      this.page = logic.deviceCopied(this.page, this.host.model(), copied);
      this.host.draw();
    }
    if (act?.send !== undefined) {
      const result = await this.host.send(act.send);
      const after = logic.devicePressed(this.page, this.host.model(), button, result);
      this.page = after.page;
      this.host.told(after.told);
      this.host.draw();
    }
    if (this.box.open && this.code.getAttribute('aria-invalid') === 'true') this.code.select();
  }
}
