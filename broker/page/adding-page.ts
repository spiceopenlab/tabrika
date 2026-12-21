// The hub's page while a device is added (0.21.0): it gives talk.ts this browser's passkeys and tab storage, and draws
// what words.ts says. It takes in text alone, as text, and only a trusted click or the form's own submit does anything.
import { byId, say } from '../../extension/page/parts.ts';
import { goodName } from '../../extension/src/device-knock.ts';
import { browser, drawBox, drawTitle, HOME, onReturn, passkeys, SIGN_OUT, toTitle } from './browser.ts';
import type { Kept } from './kept.ts';
import { type Shown, Talk } from './talk.ts';
import { type Kind, type View, viewOf } from './words.ts';

const clock = (iso: string): string =>
  new Date(iso).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });

export function startAdding(kind: Kind, kept: Kept): void {
  const lead = byId('lead');
  const form = byId<HTMLFormElement>('form');
  const nameInput = byId<HTMLInputElement>('name');
  const nameWrong = byId('name-wrong');
  const create = byId<HTMLButtonElement>('create');
  const code = byId('code');
  const press = byId<HTMLButtonElement>('press');
  /** What the one button of a way to stop does. */
  let does: NonNullable<View['press']>['does'] = 'again';
  /** The step last drawn: the focus goes to the title of a new one, never of the same one drawn again. */
  let drawn = 'opening';

  function draw(shown: Shown): void {
    const view = viewOf(shown, kind.noun, clock);
    drawTitle(view.title);
    say(lead, view.lead ?? '');
    lead.hidden = view.lead === undefined;
    drawBox('notice', view.notice);
    form.hidden = view.form === undefined;
    if (view.form !== undefined) {
      say(byId('name-label'), view.form.label);
      say(byId('form-text'), view.form.text);
      say(create, view.form.press);
      create.setAttribute('aria-busy', String(view.form.busy));
      create.setAttribute('aria-disabled', String(view.form.busy || view.form.off));
      nameInput.readOnly = view.form.busy;
    }
    code.hidden = view.code === undefined;
    say(byId('digits'), view.code?.digits ?? '');
    say(byId('code-text'), view.code?.text ?? '');
    press.hidden = view.press === undefined;
    if (view.press !== undefined) {
      say(press, view.press.text);
      does = view.press.does;
    }
    const { at } = shown.step;
    if (at === drawn) return;
    drawn = at;
    if (at === 'code') toTitle('code-title');
    else if (at === 'added' || at === 'stopped') toTitle();
  }

  const talk = new Talk(
    {
      ...browser,
      passkeys,
      kept: { getItem: (key) => sessionStorage.getItem(key), removeItem: (key) => sessionStorage.removeItem(key) },
      added: (home) => kept.keep(home),
    },
    draw,
  );

  function wrongName(wrong: boolean): void {
    nameWrong.hidden = !wrong;
    if (wrong) nameInput.setAttribute('aria-invalid', 'true');
    else nameInput.removeAttribute('aria-invalid');
  }

  nameInput.value = kind.name;
  nameInput.addEventListener('input', () => wrongName(false));

  form.addEventListener('submit', (event) => {
    event.preventDefault(); // the page sends no form anywhere
    if (!event.isTrusted) return;
    const name = nameInput.value.trim();
    if (!goodName(name)) {
      wrongName(true);
      nameInput.focus();
      return;
    }
    void talk.create(name);
  });

  press.addEventListener('click', (event) => {
    if (!event.isTrusted) return;
    if (does === 'again') void talk.again();
    else location.assign(does === 'other-email' ? SIGN_OUT : HOME);
  });

  onReturn(() => void talk.wake());
  void talk.start();
}
