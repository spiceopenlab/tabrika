// The card of the notifications on the hub's page (0.24.0): the design kit's card and switch, from what notices-words.ts
// says. It is made once, and only what changed in it is touched, so that the focus and a reader's place stay.
import { element, gap, List, type Part, say, sayOrHide } from '../../extension/page/parts.ts';
import type { Act, NoticesCard } from './view.ts';

/** The switch turns once the computer said so, and not as it is pressed. */
function cardPart(act: (to: Act) => void): Part<NoticesCard> {
  let shown: NoticesCard['toggle'];
  const title = element('h2', '', 'Notifications');
  title.id = 'notices-title';
  const input = element('input', 'sp-switch');
  input.type = 'checkbox';
  input.setAttribute('role', 'switch');
  const [label, hint] = [element('span'), element('span', 'sp-muted')];
  hint.id = 'notices-hint';
  const [text, status] = [element('p', 'sp-muted'), element('p', 'sp-sr')];
  text.id = 'notices-text';
  // a line that changes is announced only when it was there before: with nothing to say it stays, shown as nothing
  status.setAttribute('role', 'status');
  input.setAttribute('aria-describedby', `${hint.id} ${text.id}`);
  const line = gap(element('label', 'sp-row', input, gap(element('span', 'sp-stack sp-grow', label, hint), '0')), '3');
  line.dataset.wrap = 'none';
  const inside = gap(element('div', 'sp-stack', line, text, status), '3');
  const root = element('section', 'sp-card sp-section', element('header', '', title), inside);
  root.setAttribute('aria-labelledby', title.id);
  input.addEventListener('click', (event) => {
    event.preventDefault();
    if (!event.isTrusted || shown === undefined || shown.blocked || shown.press.off || shown.press.busy) return;
    act(shown.press.act);
  });
  return {
    root,
    follow: ({ toggle, text: words, status: says, wrong }) => {
      shown = toggle;
      line.hidden = toggle === undefined;
      input.checked = toggle?.on === true;
      input.disabled = toggle?.blocked === true;
      input.setAttribute('aria-label', toggle?.press.text ?? '');
      input.setAttribute('aria-disabled', String(toggle?.press.off === true || toggle?.press.busy === true));
      say(label, toggle?.press.text ?? '');
      say(hint, toggle?.hint ?? '');
      sayOrHide(text, words);
      status.className = says === undefined ? 'sp-sr' : wrong ? 'sp-error' : 'sp-hint';
      say(status, says ?? '');
    },
  };
}

export const noticesCards = (list: HTMLElement, act: (to: Act) => void): List<NoticesCard> =>
  new List(list, () => cardPart(act));
