// The small parts the home page is drawn with (home-page.ts, device-parts.ts): an element with its class, a button's
// words and state, and a list whose rows stay while what they show does. Everything goes in as text.

export function byId<E extends Element = HTMLElement>(id: string): E {
  const found = document.getElementById(id);
  if (found === null) throw new Error(`home.html lacks #${id}`);
  return found as Element as E;
}

/** Sets a part's text; untouched when it says the same, so nothing is announced again. */
export function say(element: Element, text: string): void {
  if (element.textContent !== text) element.textContent = text;
}

export function element<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className = '',
  ...inside: (Node | string)[]
): HTMLElementTagNameMap[K] {
  const made = document.createElement(tag);
  if (className !== '') made.className = className;
  made.append(...inside);
  return made;
}

export function gap<E extends HTMLElement>(made: E, size: string): E {
  made.dataset.gap = size;
  return made;
}

/** The same for a part that is not there while it has nothing to say. */
export function sayOrHide(element: HTMLElement, text: string | undefined): void {
  element.hidden = text === undefined || text === '';
  say(element, text ?? '');
}

/** A button's words and state. One that cannot answer now stays in the tab order and says so, so the focus stays. */
export function setButton(
  button: HTMLButtonElement,
  { off, busy }: { off: boolean; busy: boolean },
  text: string,
  about: string,
): void {
  say(button, text);
  button.setAttribute('aria-label', `${text}${about === '' ? '' : ` ${about}`}`);
  if (off || busy) button.setAttribute('aria-disabled', 'true');
  else button.removeAttribute('aria-disabled');
}

/** What a row is drawn as: its part of the page, made once, and how it follows its state. */
export interface Part<V> {
  root: HTMLElement;
  follow(view: V): void;
}

/** A list whose rows are kept while they stay: only what changed is touched, so the focus, a press under way and a
 * reader's place stay where they are. With no row it is not there, so that it takes no room. */
export class List<V extends { key: string }> {
  readonly list: HTMLElement;
  private readonly make: (first: V) => Part<V>;
  private readonly rows = new Map<string, Part<V>>();

  constructor(list: HTMLElement, make: (first: V) => Part<V>) {
    this.list = list;
    this.make = make;
  }

  draw(views: readonly V[]): void {
    this.list.hidden = views.length === 0;
    const shown = new Set(views.map(({ key }) => key));
    for (const [key, row] of this.rows) {
      if (shown.has(key)) continue;
      row.root.remove();
      this.rows.delete(key);
    }
    for (const [at, view] of views.entries()) {
      const row = this.rows.get(view.key) ?? this.make(view);
      row.root.dataset.row = '';
      this.rows.set(view.key, row);
      row.follow(view);
      const there = this.list.children[at];
      if (there !== row.root) this.list.insertBefore(row.root, there ?? null);
    }
  }
}
