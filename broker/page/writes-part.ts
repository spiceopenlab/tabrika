// The cards of the first changes on the hub's page (0.23.0): drawn with the design kit's card, boxes and buttons, from
// what writes-words.ts says. A card is made once, and only what changed in it is touched, so that the focus, a press under
// way and a reader's place stay where they are.
import { element, gap, List, type Part, say, sayOrHide } from '../../extension/page/parts.ts';
import { BOX_LOOKS, toFocus } from './browser.ts';
import type { Box, Press, WriteCard } from './view.ts';

/** A coloured box with its strong first line; not there with nothing to say. */
function boxPart(): { root: HTMLElement; follow(box: Box | undefined): void } {
  const [head, text] = [element('b'), element('span')];
  const root = element('div', '', gap(element('div', 'sp-stack', head, text), '2'));
  return {
    root,
    follow: (box) => {
      root.hidden = box === undefined;
      if (box === undefined) return;
      root.className = BOX_LOOKS[box.tone];
      sayOrHide(head, box.head);
      say(text, box.text);
    },
  };
}

function cardPart(button: (first: Press) => Part<Press>): Part<WriteCard> {
  const title = element('h2');
  // what the focus goes to once the button the person pressed is gone
  title.tabIndex = -1;
  const [lead, note, status] = [element('p'), element('p', 'sp-muted'), element('p', 'sp-hint')];
  const [failed, notice] = [boxPart(), boxPart()];
  const presses = new List(gap(element('div', 'sp-stack'), '2'), button);
  const inside = gap(element('div', 'sp-stack', lead, failed.root, notice.root, presses.list, status, note), '4');
  const root = element('section', 'sp-card sp-section', element('header', '', title), inside);
  return {
    root,
    follow: (view) => {
      say(title, view.title);
      root.setAttribute('aria-label', view.title);
      sayOrHide(lead, view.lead);
      failed.follow(view.failed);
      notice.follow(view.notice);
      sayOrHide(note, view.note);
      sayOrHide(status, view.status);
      const held = presses.list.contains(document.activeElement);
      presses.draw(view.presses);
      if (held && view.presses.length === 0) toFocus(title);
    },
  };
}

export const writeCards = (list: HTMLElement, button: (first: Press) => Part<Press>): List<WriteCard> =>
  new List(list, () => cardPart(button));
