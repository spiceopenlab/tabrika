// The hub's page on a device that was added (0.22.0): it gives visit.ts this browser's passkeys and storage, draws what
// visit-words.ts says with the design kit's parts, and passes the person's clicks on. It takes in text alone, as text,
// and only a trusted click counts: a press does what its button said, and nothing the person did not see.
import { byId, element, List, type Part, say, sayOrHide, setButton } from '../../extension/page/parts.ts';
import { browser, drawBox, drawTitle, HOME, noticesParts, onReturn, passkeys, SIGN_OUT, toTitle } from './browser.ts';
import { ChoicePart } from './choice-part.ts';
import type { Kept } from './kept.ts';
import { noticesBrowser } from './notices-browser.ts';
import { noticesCards } from './notices-part.ts';
import type { Act, Press, Row, VisitView } from './view.ts';
import { Visit, type Visited } from './visit.ts';
import { visitView } from './visit-words.ts';
import type { Kind } from './words.ts';
import { writeCards } from './writes-part.ts';

const LOOKS = {
  primary: 'sp-btn',
  secondary: 'sp-btn sp-secondary',
  ghost: 'sp-btn sp-ghost',
  danger: 'sp-btn sp-danger',
} as const;

export function startVisit(kind: Kind, kept: Kept): void {
  const code = byId<HTMLInputElement>('agent-code-input');
  const name = byId<HTMLInputElement>('agent-name-input');
  const bar = byId('bar');
  const dialog = byId<HTMLDialogElement>('dialog');
  /** The last thing drawn: its screen, what became of the last try, and what the code field took the focus for. */
  let [screen, failed, focused] = ['', '', ''];
  let copied = '';
  let noWake = (): void => undefined;
  let last: Visited | undefined;

  const visit = new Visit(
    {
      ...browser,
      passkeys,
      kept,
      seen: () => document.visibilityState === 'visible',
      notices: noticesBrowser(noticesParts, kind.noun),
    },
    (visited) => {
      last = visited;
      draw(visitView(visited, kind.noun, Date.now()));
    },
  );
  const show = (): void => {
    if (last !== undefined) draw(visitView(last, kind.noun, Date.now()));
  };

  const choice = new ChoicePart({
    change: (change) => visit.change(change),
    changeAll: (access) => visit.changeAll(access),
    pick: (id) => visit.pick(id),
    show,
  });
  const inBar = new List(byId('bar-buttons'), (first: Press) => button(first, false));
  const under = new List(byId('buttons'), (first: Press) => button(first, false));
  const inDialog = new List(byId('dialog-buttons'), (first: Press) => button(first, false));
  const stopAll = new List(byId('stop-all'), (first: Press) => button(first, true));
  const writes = writeCards(byId('writes'), (first) => button(first, false));
  const notices = noticesCards(byId('notices'), act);
  const [waiting, working, devices] = ['waiting', 'working', 'devices'].map((id) => new List(byId(id), () => row()));

  // ---- what a press does -------------------------------------------------------------------------------------------

  function button(first: Press, small: boolean): Part<Press> {
    let shown = first;
    const root = element('button');
    root.type = 'button';
    root.addEventListener('click', (event) => {
      if (event.isTrusted && !shown.off && !shown.busy) act(shown.act);
    });
    return {
      root,
      follow: (view) => {
        shown = view;
        root.className = LOOKS[view.look];
        root.classList.toggle('sp-sm', small);
        setButton(root, view, view.text, view.about);
        root.setAttribute('aria-busy', String(view.busy));
      },
    };
  }

  function act(to: Act): void {
    if (to.does === 'find') void visit.find();
    else if (to.does === 'enter') void visit.enter();
    else if (to.does === 'allow') void visit.allow();
    else if (to.does === 'remove') void visit.remove();
    else if (to.does === 'again') void visit.again();
    else if (to.does === 'list') void visit.list();
    else if (to.does === 'other') visit.other();
    else if (to.does === 'refuse') visit.refuse();
    else if (to.does === 'open') visit.open(to.link);
    else if (to.does === 'stop') visit.stop(to.pairings);
    else if (to.does === 'ask-removal') visit.askRemoval(to.credential);
    else if (to.does === 'keep-device') visit.keepDevice();
    else if (to.does === 'allow-write') void visit.allowChange(to.pairing, to.site);
    else if (to.does === 'keep-write') visit.keepChange(to.pairing, to.site);
    else if (to.does === 'notices') visit.notices(to.on);
    else if (to.does === 'copy') void copy();
    else if (to.does === 'sign-in') location.assign(HOME);
    else if (to.does === 'other-email') location.assign(SIGN_OUT);
  }

  async function copy(): Promise<void> {
    const text = visit.linkText();
    const done =
      text !== undefined &&
      (await navigator.clipboard.writeText(text).then(
        () => true,
        () => false,
      ));
    copied = done
      ? 'Copied. Paste it in the browser that has Tabrika, and nowhere else: whoever has the link can use it.'
      : 'It was not copied. Open it from your chat instead.';
    say(byId('copied'), copied);
  }

  // ---- what is drawn -----------------------------------------------------------------------------------------------

  /** An agent, or a device: its name with a badge beside it, a line under them, and its button. */
  function row(): Part<Row> {
    const [title, badge, line] = [element('b'), element('span', 'sp-badge'), element('div', 'sp-muted')];
    const side = new List(element('div'), (first: Press) => button(first, true));
    return {
      root: element('li', '', element('div', 'sp-grow', element('div', '', title, ' ', badge), line), side.list),
      follow: (view) => {
        say(title, view.name);
        badge.hidden = view.badge === undefined;
        badge.className = view.badge?.tone === 'success' ? 'sp-badge sp-success' : 'sp-badge';
        say(badge, view.badge?.text ?? '');
        say(line, view.line);
        side.draw(view.press === undefined ? [] : [view.press]);
      },
    };
  }

  function draw(view: VisitView): void {
    writes.draw(view.writes ?? []);
    drawTitle(view.title);
    sayOrHide(byId('calls'), view.calls);
    sayOrHide(byId('lead'), view.lead);
    drawBox('failed', view.failed);
    drawBox('notice', view.notice);
    byId('loading').hidden = !view.loading;
    byId('ways').hidden = !view.ways;
    drawFields(view);
    choice.draw(view);
    drawLists(view);
    drawDialog(view);
    const detail = byId('detail');
    detail.hidden = view.detail.length === 0;
    if (detail.textContent !== view.detail.join('')) {
      detail.replaceChildren(...view.detail.map((text) => element('p', '', text)));
    }
    under.draw(view.buttons);
    byId('summary').hidden = view.summary === undefined;
    say(byId('summary-does'), view.summary?.does ?? '');
    say(byId('summary-text'), view.summary?.text ?? '');
    sayOrHide(byId('hint'), view.hint);
    sayOrHide(byId('status'), view.status);
    inBar.draw(view.bar);
    bar.hidden = view.bar.length === 0;
    if (!view.buttons.some(({ act: { does } }) => does === 'copy')) copied = '';
    say(byId('copied'), copied);
    drawFocus(view);
    noWake();
    if (view.wakeAt !== undefined) {
      const timer = setTimeout(show, Math.max(0, view.wakeAt - Date.now()) + 50);
      noWake = () => clearTimeout(timer);
    }
  }

  /** The agent's code, and a new agent's name. */
  function drawFields({ code: typed, name: called, locked }: VisitView): void {
    byId('agent-code').hidden = typed === undefined;
    if (typed !== undefined) {
      say(byId('agent-code-label'), typed.label);
      if (code.value !== typed.value) code.value = typed.value;
      code.readOnly = typed.locked || locked;
      const note = byId('agent-code-note');
      const wrong = typed.note !== undefined && !typed.locked;
      sayOrHide(note, typed.note);
      note.className = wrong ? 'sp-error' : 'sp-hint';
      code.setAttribute('aria-invalid', String(wrong));
    }
    byId('agent-name').hidden = called === undefined;
    if (called !== undefined) {
      if (name.value !== called.value) name.value = called.value;
      name.readOnly = locked;
      sayOrHide(byId('agent-name-why'), called.why);
      name.setAttribute('aria-invalid', String(called.why !== undefined));
    }
  }

  function drawLists({ lists }: VisitView): void {
    byId('lists').hidden = lists === undefined;
    waiting?.draw(lists?.waiting ?? []);
    working?.draw(lists?.working ?? []);
    devices?.draw(lists?.devices ?? []);
    stopAll.draw(lists?.stopAll === undefined ? [] : [lists.stopAll]);
    notices.draw(lists?.notices === undefined ? [] : [lists.notices]);
    byId('waiting-none').hidden = lists === undefined || lists.waiting.length > 0;
    byId('working-none').hidden = lists === undefined || lists.working.length > 0;
  }

  function drawDialog({ dialog: view }: VisitView): void {
    if (view === undefined) {
      if (dialog.open) dialog.close();
      return;
    }
    say(byId('dialog-title'), view.title);
    byId('dialog-text').replaceChildren(...view.text.map((text) => element('p', '', text)));
    drawBox('dialog-failed', view.failed);
    inDialog.draw(view.presses);
    if (dialog.open) return;
    dialog.showModal();
    toTitle('dialog-title');
  }

  /** The focus goes to a new screen's title, to why nothing was allowed, which is up there while the button is at the
   * bottom, and to the code's field as it waits for the code; else it stays where the person left it. */
  function drawFocus(view: VisitView): void {
    const why = view.failed === undefined ? '' : `${view.lead} ${view.failed.head}`;
    const wants = view.focus === 'code' ? `${view.key} ${view.code?.note ?? ''}` : '';
    if (view.key !== screen && screen !== '') toTitle();
    else if (why !== '' && why !== failed) toTitle();
    if (wants !== '' && wants !== focused && why === '') code.focus();
    [screen, failed, focused] = [view.key, why, wants];
  }

  // ---- what the person does ----------------------------------------------------------------------------------------

  code.addEventListener('input', (event) => (event.isTrusted ? visit.type(code.value) : show()));
  name.addEventListener('input', (event) =>
    event.isTrusted ? visit.change({ kind: 'name', name: name.value }) : show(),
  );
  // Escape is Cancel
  dialog.addEventListener('cancel', (event) => {
    event.preventDefault();
    visit.keepDevice();
  });
  // the bar at the bottom never hides what the keyboard reaches
  document.addEventListener('focusin', ({ target }) => {
    if (!(target instanceof HTMLElement) || bar.hidden || bar.contains(target)) return;
    if (target.getBoundingClientRect().bottom > bar.getBoundingClientRect().top)
      target.scrollIntoView({ block: 'center' });
  });
  onReturn(() => void visit.wake());
  void visit.start();
}
