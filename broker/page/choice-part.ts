// The sites of an open ask on the hub's page, each with one pick of Off, Read or Change and its tick, the browser that
// takes the Allow, and the length (0.22.0): drawn as the computer's Allow page draws them (extension/page/pair-page.ts),
// from the same view. The rows are made once an ask; then only their state changes, so the focus stays where the person
// left it. Only the person's own pick changes anything: a script's leaves the page as it was.
import { byId, say, sayOrHide } from '../../extension/page/parts.ts';
import type { PageChange, PageView, SiteAccess, SiteRow } from '../../extension/src/pairing.ts';
import type { VisitView } from './view.ts';

/** What the person's picks do. */
export interface Picks {
  change(change: PageChange): void;
  changeAll(access: 'read' | 'off'): void;
  pick(browser: string): void;
  /** Draws the page as it stands: a pick that was not the person's is taken back. */
  show(): void;
}

/** A site's row: its picks, and the tick under it that skips the second question, on a site asked at Change. */
interface Parts {
  picks: Map<SiteAccess, HTMLInputElement>;
  skip?: { line: HTMLElement; box: HTMLInputElement; text: HTMLElement };
}

const ACCESS: readonly (readonly [SiteAccess, string])[] = [
  ['off', 'Off'],
  ['read', 'Read'],
  ['change', 'Change'],
];

/** The longest host shown on one line, whatever the page's width. */
const HOST_LINE = 24;

/** A host as text: a long one breaks after a dot, never inside a label. */
function hostName(element: HTMLElement, host: string): HTMLElement {
  if (host.length <= HOST_LINE) {
    element.append(host);
    return element;
  }
  for (const [index, label] of host.split('.').entries()) {
    if (index > 0) element.append('.', document.createElement('wbr'));
    element.append(label);
  }
  return element;
}

export class ChoicePart {
  readonly #do: Picks;
  readonly #sites = new Map<string, Parts>();
  readonly #lengths = new Map<number, HTMLInputElement>();
  readonly #browsers = new Map<string, HTMLInputElement>();
  /** The ask, and the browsers, whose rows are drawn. */
  #drawn = '';
  #drawnBrowsers = '';

  constructor(picks: Picks) {
    this.#do = picks;
    for (const [id, access] of [
      ['all-read', 'read'],
      ['all-off', 'off'],
    ] as const) {
      byId(id).addEventListener('click', (event) => {
        if (event.isTrusted) picks.changeAll(access);
      });
    }
  }

  draw({ key, choice, many, browsers, locked }: VisitView): void {
    byId('choice').hidden = choice === undefined;
    if (choice === undefined) return;
    this.#rows(key, choice, many);
    for (const row of choice.sites) this.#follow(row);
    byId('all').hidden = many === undefined;
    byId('more').hidden = many === undefined || many.folded.size === 0;
    say(byId('more-text'), many?.text ?? '');
    say(byId('words'), choice.words);
    say(byId('length'), choice.length);
    for (const [ms, radio] of this.#lengths) radio.checked = ms === choice.forMs;
    sayOrHide(byId('changed'), choice.changed);
    this.#where(browsers);
    for (const input of byId('choice').querySelectorAll<HTMLInputElement | HTMLButtonElement>('input, button')) {
      input.disabled =
        locked || (browsers?.rows.some(({ id, off }) => off && input === this.#browsers.get(id)) ?? false);
    }
  }

  #rows(key: string, { sites, lengths }: NonNullable<PageView['choice']>, many: VisitView['many']): void {
    const folded = many?.folded ?? new Set<string>();
    const ask = JSON.stringify([key, sites.map(({ host, askedChange }) => [host, askedChange]), lengths, [...folded]]);
    if (ask === this.#drawn) return;
    this.#drawn = ask;
    this.#sites.clear();
    this.#lengths.clear();
    const [first, more]: [HTMLElement[], HTMLElement[]] = [[], []];
    for (const [at, row] of sites.entries()) (folded.has(row.host) ? more : first).push(this.#row(row, at));
    byId('sites').replaceChildren(...first);
    byId('more-sites').replaceChildren(...more);
    byId<HTMLDetailsElement>('more').open = false;
    byId('lengths').replaceChildren(
      ...lengths.map(({ ms, text }) => {
        const { line, input } = this.#pick('length', text, () => this.#do.change({ kind: 'length', forMs: ms }));
        this.#lengths.set(ms, input);
        return line;
      }),
    );
  }

  /** A radio with its label. */
  #pick(name: string, text: string, made: () => void): { line: HTMLLabelElement; input: HTMLInputElement } {
    const line = document.createElement('label');
    line.className = 'sp-row';
    const input = document.createElement('input');
    input.type = 'radio';
    input.name = name;
    input.className = 'sp-radio';
    input.addEventListener('change', (event) => (event.isTrusted ? made() : this.#do.show()));
    line.append(input, text);
    return { line, input };
  }

  /** One site's row: its name, its picks (Change only where the agent asked it), and the tick under them. */
  #row({ host, askedChange, note }: SiteRow, at: number): HTMLElement {
    const row = document.createElement('div');
    row.className = 'sp-stack';
    row.dataset.gap = '3';
    const group = document.createElement('fieldset');
    const name = document.createElement('legend');
    name.append(hostName(document.createElement('b'), host));
    const line = document.createElement('div');
    line.className = 'sp-row';
    line.dataset.gap = '5';
    const parts: Parts = { picks: new Map() };
    for (const [access, text] of ACCESS) {
      if (access === 'change' && !askedChange) continue;
      const made = this.#pick(`site-${at}`, text, () => this.#do.change({ kind: 'access', host, access }));
      parts.picks.set(access, made.input);
      line.append(made.line);
    }
    parts.picks.get('change')?.setAttribute('aria-describedby', 'words');
    group.append(name, line);
    row.append(group);
    if (note !== undefined) {
      const where = document.createElement('p');
      where.className = 'sp-hint';
      where.id = `site-${at}-note`;
      where.textContent = note;
      group.setAttribute('aria-describedby', where.id);
      row.append(where);
    }
    if (askedChange) {
      parts.skip = this.#skip(host);
      row.append(parts.skip.line);
    }
    this.#sites.set(host, parts);
    return row;
  }

  /** The tick under a site set to Change. */
  #skip(host: string): NonNullable<Parts['skip']> {
    const line = document.createElement('label');
    line.className = 'sp-row';
    line.dataset.wrap = 'none';
    const box = document.createElement('input');
    box.type = 'checkbox';
    box.className = 'sp-checkbox';
    box.addEventListener('change', (event) =>
      event.isTrusted ? this.#do.change({ kind: 'skip', host, skip: box.checked }) : this.#do.show(),
    );
    const said = document.createElement('span');
    const text = document.createElement('span');
    said.append(text, hostName(document.createElement('span'), host));
    line.append(box, said);
    return { line, box, text };
  }

  #follow({ host, access, skip }: SiteRow): void {
    const parts = this.#sites.get(host);
    if (parts === undefined) return;
    for (const [each, radio] of parts.picks) radio.checked = each === access;
    if (parts.skip === undefined) return;
    parts.skip.line.hidden = skip === undefined;
    parts.skip.box.checked = skip?.ticked === true;
    say(parts.skip.text, `${skip?.text ?? ''} `);
  }

  /** The computer's browsers: those that may take the Allow, and the others with why not. */
  #where(browsers: VisitView['browsers']): void {
    byId('where').hidden = browsers === undefined;
    say(byId('where-text'), browsers?.picked ?? '');
    const rows = browsers?.rows ?? [];
    const drawn = JSON.stringify(rows.map(({ id, text, off }) => [id, text, off]));
    if (drawn !== this.#drawnBrowsers) {
      this.#drawnBrowsers = drawn;
      this.#browsers.clear();
      byId('browsers').replaceChildren(
        ...rows.map(({ id, text }) => {
          const { line, input } = this.#pick('browser', text, () => this.#do.pick(id));
          this.#browsers.set(id, input);
          return line;
        }),
      );
    }
    for (const { id, picked } of rows) {
      const input = this.#browsers.get(id);
      if (input !== undefined) input.checked = picked;
    }
  }
}
