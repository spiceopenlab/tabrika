// The scripts the element commands run in the page: each a function the driver sends by its source, with
// `Runtime.callFunctionOn` on an element (`this`) or `Runtime.evaluate` on the page. Each one stands alone (no
// closure, no import), as the page runs only its text. They read what the page shows (boxes, styles, what is at a
// point) and act as the page's own controls do (focus, value, selection), and answer with plain data, which the
// commands turn into agent-browser's words.

/** The source of a page script, to send as a function declaration. */
export const source = (script: (...args: never[]) => unknown): string => script.toString();

/** An element as the input commands' errors name it: `<button>`, `<input type="checkbox">`. */
export function describe(this: Element): { connected: boolean; description: string } {
  const tag = this.tagName.toLowerCase();
  const type = this instanceof HTMLInputElement ? ` type="${this.type}"` : '';
  return { connected: this.isConnected, description: `<${tag}${type}>` };
}

/** The first element a selector names: CSS, or XPath after `xpath=`; null when none does, or when the selector is
 * not one the page can read. */
export function query(selector: string): Element | null {
  try {
    if (selector.startsWith('xpath=')) {
      const found = document.evaluate(
        selector.slice('xpath='.length),
        document,
        null,
        XPathResult.FIRST_ORDERED_NODE_TYPE,
        null,
      ).singleNodeValue;
      return found instanceof Element ? found : (found?.parentElement ?? null);
    }
    return document.querySelector(selector);
  } catch {
    return null;
  }
}

/** Every element a CSS selector names, outermost first; an empty list when none does or it cannot be read. */
export function queryAll(selector: string): Element[] {
  try {
    const all = [...document.querySelectorAll(selector)];
    return all.filter((element) => !all.some((other) => other !== element && other.contains(element)));
  } catch {
    return [];
  }
}

/** The elements a person can act on that have no role of their own to say so: a pointer cursor (not one their
 * parent passes down), a click handler in the markup, a place in the tab order, or the root of an editable region.
 * The list carries, as `info`, the kind and the hints of each, and its text, as JSON. */
export function scan(): Element[] & { info?: string } {
  const native = 'a[href], button, input, select, textarea, summary, option, label, iframe, details, video, audio';
  const roles = new Set([
    'button',
    'link',
    'textbox',
    'checkbox',
    'radio',
    'combobox',
    'listbox',
    'menuitem',
    'menuitemcheckbox',
    'menuitemradio',
    'option',
    'searchbox',
    'slider',
    'spinbutton',
    'switch',
    'tab',
    'treeitem',
  ]);
  const found: Element[] & { info?: string } = [];
  const info: { kind: string; hints: string[]; text: string }[] = [];
  for (const element of document.body?.querySelectorAll('*') ?? []) {
    if (element.matches(native) || roles.has(element.getAttribute('role') ?? '')) continue;
    const hints: string[] = [];
    const parent = element.parentElement;
    if (
      getComputedStyle(element).cursor === 'pointer' &&
      (parent === null || getComputedStyle(parent).cursor !== 'pointer')
    ) {
      hints.push('cursor:pointer');
    }
    if (element.hasAttribute('onclick')) hints.push('onclick');
    const tabindex = element.getAttribute('tabindex');
    if (tabindex !== null && tabindex.trim() !== '-1') hints.push('tabindex');
    const editable =
      element instanceof HTMLElement &&
      element.isContentEditable &&
      !(parent instanceof HTMLElement && parent.isContentEditable);
    if (editable) hints.push('contenteditable');
    if (hints.length === 0 || element.getClientRects().length === 0) continue;
    const kind = editable
      ? 'editable'
      : hints.includes('cursor:pointer') || hints.includes('onclick')
        ? 'clickable'
        : 'focusable';
    found.push(element);
    info.push({ kind, hints, text: (element.textContent ?? '').replace(/\s+/g, ' ').trim() });
  }
  found.info = JSON.stringify(info);
  return found;
}

/** Whether a pointer may act on the element (`refuse`: hidden and disabled elements may not), after it is scrolled
 * to the middle of the view when it is not all in it; and its box, for the driver to see it hold still. */
export function aim(
  this: Element,
  refuse: boolean,
): {
  state: 'ok' | 'hidden' | 'disabled';
  box: [number, number, number, number];
} {
  const box = (): [number, number, number, number] => {
    const { left, top, width, height } = this.getBoundingClientRect();
    return [left, top, width, height];
  };
  const [, , width, height] = box();
  if (refuse) {
    const style = getComputedStyle(this);
    if (this.getClientRects().length === 0 || (width === 0 && height === 0) || style.visibility !== 'visible') {
      return { state: 'hidden', box: box() };
    }
    if (this.matches(':disabled') || this.getAttribute('aria-disabled') === 'true') {
      return { state: 'disabled', box: box() };
    }
  }
  const [left, top] = box();
  const inView = left >= 0 && top >= 0 && left + width <= innerWidth && top + height <= innerHeight;
  if (!inView) this.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
  return { state: 'ok', box: box() };
}

/** The element's box now, and what is at its middle: the element itself (or a part of it), nothing, or another
 * element that covers it, named as `div#veil`. */
export function hit(this: Element): {
  box: [number, number, number, number];
  x: number;
  y: number;
  inView: boolean;
  at: 'self' | 'nothing' | 'other';
  cover: string;
} {
  const { left, top, width, height } = this.getBoundingClientRect();
  const x = left + width / 2;
  const y = top + height / 2;
  const inView = x >= 0 && y >= 0 && x <= innerWidth && y <= innerHeight;
  let found = document.elementFromPoint(x, y);
  while (found?.shadowRoot) {
    const inner = found.shadowRoot.elementFromPoint(x, y);
    if (inner === null || inner === found) break;
    found = inner;
  }
  const within = (node: Node | null): boolean => {
    for (let at = node; at !== null; at = at.parentNode ?? (at instanceof ShadowRoot ? at.host : null)) {
      if (at === this) return true;
    }
    return false;
  };
  const name = (element: Element): string => {
    const tag = element.tagName.toLowerCase();
    if (element.id !== '') return `${tag}#${element.id}`;
    const first = [...element.classList][0];
    return first === undefined ? tag : `${tag}.${first}`;
  };
  const box: [number, number, number, number] = [left, top, width, height];
  if (found === null) return { box, x, y, inView, at: 'nothing', cover: '' };
  // a label passes its click to its control
  const forwards = this instanceof HTMLElement && 'labels' in this && [...((this as HTMLInputElement).labels ?? [])];
  if (within(found) || (forwards !== false && forwards.some((label) => label.contains(found)))) {
    return { box, x, y, inView, at: 'self', cover: '' };
  }
  return { box, x, y, inView, at: 'other', cover: name(found) };
}

/** Gets the element ready to take text, as `fill` or `type` give it, and says why it cannot when it cannot: the
 * field is focused (and, to fill it, all its text selected); a date, time, colour or range field is set at once
 * (`set`). A label stands for its control. */
export function editable(
  this: Element,
  how: 'fill' | 'type',
  text: string,
  clear: boolean,
): { state: 'ok' | 'set' | 'checkbox' | 'not_editable' | 'disabled' | 'read_only' | 'no_focus'; description: string } {
  const field = this instanceof HTMLLabelElement ? this.control : this;
  const describe = (element: Element) =>
    `<${element.tagName.toLowerCase()}${element instanceof HTMLInputElement ? ` type="${element.type}"` : ''}>`;
  const description = describe(this);
  if (field === null) return { state: 'not_editable', description };
  if (field.matches(':disabled')) return { state: 'disabled', description };
  // a field the browser does not focus (not shown, or made inert) would let the text go to the one focused before;
  // the focused element of the field's own tree, a shadow root's (a closed one too) or the document's
  const focused = (element: Element): Element | null => {
    const root = element.getRootNode();
    return root instanceof Document || root instanceof ShadowRoot ? root.activeElement : null;
  };
  const selectAll = (element: Element) => {
    if (element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement) element.select();
    else {
      const range = document.createRange();
      range.selectNodeContents(element);
      const selection = getSelection();
      selection?.removeAllRanges();
      selection?.addRange(range);
    }
  };
  if (field instanceof HTMLInputElement || field instanceof HTMLTextAreaElement) {
    const type = field instanceof HTMLInputElement ? field.type : 'textarea';
    if (type === 'checkbox' || type === 'radio') return { state: 'checkbox', description };
    if (['file', 'hidden', 'image', 'button', 'submit', 'reset'].includes(type)) {
      return { state: 'not_editable', description };
    }
    const direct = ['date', 'time', 'datetime-local', 'month', 'week', 'color', 'range'].includes(type);
    if (direct && how === 'type') return { state: 'not_editable', description };
    if (field.readOnly && (how === 'fill' || clear)) return { state: 'read_only', description };
    if (direct) {
      // the page hears of it apart (`changed`): a dialog it opens then comes after the value was set
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
      setter?.call(field, text);
      return { state: 'set', description };
    }
    field.focus();
    if (focused(field) !== field) return { state: 'no_focus', description };
    if (how === 'fill' || clear) selectAll(field);
    return { state: 'ok', description };
  }
  if (field instanceof HTMLSelectElement || field instanceof HTMLOptionElement || field instanceof HTMLButtonElement) {
    return { state: 'not_editable', description };
  }
  if (field instanceof HTMLElement && field.isContentEditable) {
    field.focus();
    const active = focused(field);
    if (active === null || (active !== field && !field.contains(active))) return { state: 'no_focus', description };
    if (how === 'fill' || clear) selectAll(field);
    return { state: 'ok', description };
  }
  if (field instanceof HTMLElement) field.focus();
  const active = document.activeElement;
  if (active === null || (active !== field && !field.contains(active))) return { state: 'no_focus', description };
  const takes =
    active instanceof HTMLInputElement ||
    active instanceof HTMLTextAreaElement ||
    (active instanceof HTMLElement && active.isContentEditable);
  if (!takes) return { state: 'not_editable', description };
  if (how === 'fill' || clear) selectAll(active);
  return { state: 'ok', description };
}

/** Tells the page a field's value was set, as a person's change does: input, then change. */
export function changed(this: Element): void {
  this.dispatchEvent(new Event('input', { bubbles: true }));
  this.dispatchEvent(new Event('change', { bubbles: true }));
}

/** Whether a checkbox, a radio or an element with a checkbox's role is checked, and whether it can be changed: a
 * label stands for its control. */
export function checkable(this: Element): {
  state: 'ok' | 'not_checkable' | 'disabled';
  radio: boolean;
  checked: boolean;
  description: string;
} {
  const field = this instanceof HTMLLabelElement ? (this.control ?? this) : this;
  const description = `<${field.tagName.toLowerCase()}${field instanceof HTMLInputElement ? ` type="${field.type}"` : ''}>`;
  const role = field.getAttribute('role') ?? '';
  if (field instanceof HTMLInputElement && (field.type === 'checkbox' || field.type === 'radio')) {
    return {
      state: field.disabled ? 'disabled' : 'ok',
      radio: field.type === 'radio',
      checked: field.checked,
      description,
    };
  }
  if (['checkbox', 'radio', 'switch', 'menuitemcheckbox', 'menuitemradio'].includes(role)) {
    return {
      state: field.getAttribute('aria-disabled') === 'true' ? 'disabled' : 'ok',
      radio: role === 'radio' || role === 'menuitemradio',
      checked: field.getAttribute('aria-checked') === 'true',
      description,
    };
  }
  return { state: 'not_checkable', radio: false, checked: false, description };
}

/** Clicks the element as the page's own code would: for a control the pointer cannot reach (a hidden native
 * checkbox behind its styled label). */
export function press(this: Element): void {
  if (this instanceof HTMLElement) this.click();
}

/** Chooses options of a `<select>` by value, by label, or by either when only one option answers to it, then tells
 * the page as a person's choice does (input, then change). */
export function choose(
  this: Element,
  wanted: string[],
  by: 'value' | 'label' | 'either',
): {
  state: 'ok' | 'not_select' | 'disabled' | 'not_multiple' | 'not_found' | 'ambiguous';
  options: { label: string; value: string }[];
  matched: number;
} {
  const field = this instanceof HTMLLabelElement ? this.control : this;
  if (!(field instanceof HTMLSelectElement)) return { state: 'not_select', options: [], matched: 0 };
  const plain = (text: string) => text.replace(/[\s\u00a0]+/g, ' ').trim();
  const options = [...field.options].map((option) => ({ label: plain(option.label), value: option.value }));
  if (field.disabled) return { state: 'disabled', options, matched: 0 };
  if (wanted.length > 1 && !field.multiple) return { state: 'not_multiple', options, matched: 0 };
  const chosen = new Set<string>();
  for (const want of wanted) {
    const values = new Set(
      options
        .filter(({ label, value }) => (by !== 'label' && value === want) || (by !== 'value' && label === plain(want)))
        .map(({ value }) => value),
    );
    if (values.size === 0) return { state: 'not_found', options, matched: 0 };
    if (values.size > 1) return { state: 'ambiguous', options, matched: values.size };
    for (const value of values) chosen.add(value);
  }
  for (const option of field.options) option.selected = chosen.has(option.value);
  field.dispatchEvent(new Event('input', { bubbles: true }));
  field.dispatchEvent(new Event('change', { bubbles: true }));
  return { state: 'ok', options, matched: chosen.size };
}

/** Focuses the element. */
export function focus(this: Element): void {
  if (this instanceof HTMLElement || this instanceof SVGElement) this.focus();
}

/** Scrolls the element into the middle of the view. */
export function reveal(this: Element): void {
  this.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
}

/** Waits until the element's page has drawn itself: the second time it is about to, it has done so once. Not for longer
 * than this, as a page nobody sees draws nothing. */
export function drawn(this: Element, mostMs: number): Promise<void> {
  return new Promise((done) => {
    setTimeout(done, mostMs);
    requestAnimationFrame(() => requestAnimationFrame(() => done()));
  });
}

/** Hears where the pointer is over the element's page from now on, in the driver's own world. */
export function hearPointer(this: Element): void {
  const own = globalThis as { tabrikaPointer?: { x: number; y: number } | undefined; tabrikaHears?: boolean };
  own.tabrikaPointer = undefined;
  if (own.tabrikaHears === true) return;
  own.tabrikaHears = true;
  addEventListener(
    'pointermove',
    ({ clientX, clientY, isTrusted }) => {
      // the browser's own moves alone, not one a script of the page made up
      if (isTrusted) own.tabrikaPointer = { x: clientX, y: clientY };
    },
    { capture: true, passive: true },
  );
}

/** Where `hearPointer` last heard it, null before it did; and whether the browser has it over the element. */
export function pointerHeard(this: Element): { heard: { x: number; y: number } | null; over: boolean } {
  const { tabrikaPointer } = globalThis as { tabrikaPointer?: { x: number; y: number } };
  return { heard: tabrikaPointer ?? null, over: this.matches(':hover') };
}

/** Scrolls the element by this many pixels. */
export function scrollBy(this: Element, left: number, top: number): void {
  this.scrollBy({ left, top, behavior: 'instant' });
}

/** Scrolls the page by this many pixels. */
export function scrollPage(left: number, top: number): void {
  window.scrollBy({ left, top, behavior: 'instant' });
}

/** The first element of the page a word of `find` names, in the page's order; null when none does. A text is the one an
 * element of its body with no element in it holds, or is whole (`exact`); a label is a `<label>`'s control, or an element named by
 * `aria-label` or `aria-labelledby`; the others are an attribute's whole value. */
export function locate(kind: string, value: string, exact: boolean): Element | null {
  const matches = (text: string | null) => text !== null && (exact ? text.trim() === value : text.includes(value));
  const first = (selector: string, match: (element: Element) => boolean) =>
    [...document.querySelectorAll(selector)].find(match) ?? null;
  const attribute = (selector: string, name: string) =>
    first(selector, (element) => element.getAttribute(name) === value);
  switch (kind) {
    case 'text':
      // what a person reads: never the page's title or a script, which hold a text often and are found first
      return first('body, body *', (element) => {
        const unread = element.closest('script, style, noscript, template, title') !== null;
        return !unread && element.children.length === 0 && matches(element.textContent);
      });
    case 'label': {
      const label = first('label', (element) => matches(element.textContent));
      const control =
        label instanceof HTMLLabelElement ? (label.control ?? label.querySelector('input, select, textarea')) : null;
      return (
        control ??
        first('[aria-label]', (element) => matches(element.getAttribute('aria-label'))) ??
        first('[aria-labelledby]', (element) => {
          const ids = (element.getAttribute('aria-labelledby') ?? '').split(/\s+/);
          return matches(ids.map((id) => document.getElementById(id)?.textContent ?? '').join(' '));
        })
      );
    }
    case 'placeholder':
      return attribute('input[placeholder], textarea[placeholder]', 'placeholder');
    case 'alt':
      return attribute('[alt]', 'alt');
    case 'title':
      return attribute('[title]', 'title');
    case 'testid':
      return attribute('[data-testid]', 'data-testid');
    default:
      return null;
  }
}

/** The element at a place among those a selector names: 0 is the first, -1 the last; null when there is none, or when
 * the selector is not one the page can read. */
export function at(selector: string, place: number): Element | null {
  try {
    return [...document.querySelectorAll(selector)].at(place) ?? null;
  } catch {
    return null;
  }
}
