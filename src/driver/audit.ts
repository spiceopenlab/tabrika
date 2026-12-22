// The accessibility checks `a11y` runs in the page (a11y.ts): one function, sent to the page as its text. They are
// Tabrika's own, a small part of what axe-core checks, and each keeps the name axe-core gives the same rule, so what is
// written about it is found by that name. A check says what breaks it for sure; what only an eye can tell (text over a
// picture) is left as not settled.

/** An element that breaks a check, as a selector that finds it and the start of its markup. */
export interface Offender {
  target: string;
  html: string;
}

/** What a check came to. */
export interface Checked {
  id: string;
  impact: 'critical' | 'serious' | 'moderate' | 'minor';
  help: string;
  tags: string[];
  /** Whether the page had anything the check is about. */
  applied: boolean;
  violations: Offender[];
  /** What the check could not settle. */
  unsettled: Offender[];
}

/** Runs in the page: checks the document, or one element of it; undefined when the selector finds none. */
export function audit(selector: string | undefined, tags: string[] | undefined): Checked[] | undefined {
  const scope = selector === undefined ? document.documentElement : document.querySelector(selector);
  if (scope === null) return undefined;
  const whole = selector === undefined;

  /** The elements of the scope, those of the open shadow roots in it too. */
  const elements: Element[] = [];
  const collect = (root: Element | ShadowRoot) => {
    if (root instanceof Element) elements.push(root);
    for (const each of root.querySelectorAll('*')) {
      elements.push(each);
      if (each.shadowRoot) collect(each.shadowRoot);
    }
  };
  collect(scope);
  const all = (css: string) => elements.filter((each) => each.matches(css));
  const heard = (each: Element) =>
    each.checkVisibility({ visibilityProperty: true }) && each.closest('[aria-hidden="true"], [inert]') === null;
  const seen = (css: string) => all(css).filter(heard);

  const words = (text: string | null | undefined) => (text ?? '').replace(/\s+/g, ' ').trim();
  const byId = (each: Element, id: string) => (each.getRootNode() as Document | ShadowRoot).getElementById?.(id);
  /** Whether an element has text of its own, not of an element in it. */
  const wordy = (each: Element) =>
    !each.matches('script, style, noscript, template') &&
    [...each.childNodes].some((node) => node.nodeType === Node.TEXT_NODE && words(node.textContent) !== '');
  /** The name an assistive program says of an element; '' when it has none. */
  const nameOf = (each: Element): string => {
    const labelled = words(each.getAttribute('aria-labelledby'));
    const by =
      labelled === ''
        ? ''
        : words(
            labelled
              .split(' ')
              .map((id) => byId(each, id)?.textContent)
              .join(' '),
          );
    if (by !== '') return by;
    const own = words(each.getAttribute('aria-label'));
    if (own !== '') return own;
    if (each instanceof HTMLImageElement) return words(each.alt) || words(each.title);
    if (each instanceof HTMLInputElement && /^(button|submit|reset)$/.test(each.type)) {
      return words(each.value) || (each.type === 'button' ? words(each.title) : each.type);
    }
    const labels = (each as HTMLInputElement).labels;
    const label = labels ? words([...labels].map((one) => one.textContent).join(' ')) : '';
    if (label !== '') return label;
    const field = each.matches('input, select, textarea');
    if (field) return words(each.getAttribute('title')) || words(each.getAttribute('placeholder'));
    const inside = [...each.childNodes].map((node) =>
      node instanceof Element ? (node.getAttribute('aria-hidden') === 'true' ? '' : nameOf(node)) : node.textContent,
    );
    return words(inside.join(' ')) || words(each.getAttribute('title'));
  };

  /** A selector that finds the element again. */
  const selectorOf = (each: Element): string => {
    if (each.id !== '' && document.querySelectorAll(`#${CSS.escape(each.id)}`).length === 1) {
      return `#${CSS.escape(each.id)}`;
    }
    const tag = each.localName;
    const { parentElement } = each;
    if (parentElement === null || document.getElementsByTagName(tag).length === 1) return tag;
    const place = [...parentElement.children].indexOf(each) + 1;
    return `${selectorOf(parentElement)} > ${tag}:nth-child(${place})`;
  };
  const offender = (each: Element): Offender => ({
    target: selectorOf(each),
    html: each.outerHTML.slice(0, 200),
  });

  const checks: Checked[] = [];
  /** Runs a check over what it is about: `breaks` says true for what breaks it, 'unsettled' for what it cannot tell. */
  const check = (
    id: string,
    impact: Checked['impact'],
    of: string,
    help: string,
    about: Element[],
    breaks: (each: Element) => boolean | 'unsettled',
  ) => {
    const its = of.split(' ');
    if (tags !== undefined && !its.some((tag) => tags.includes(tag))) return;
    const found = about.map((each) => ({ each, broken: breaks(each) }));
    const those = (kind: true | 'unsettled') =>
      found.filter(({ broken }) => broken === kind).map(({ each }) => offender(each));
    checks.push({
      id,
      impact,
      help,
      tags: its,
      applied: about.length > 0,
      violations: those(true),
      unsettled: those('unsettled'),
    });
  };
  const nameless = (each: Element) => nameOf(each) === '';
  const html = whole ? [document.documentElement] : [];

  // the document
  check(
    'html-has-lang',
    'serious',
    'wcag2a wcag311',
    '<html> element must have a lang attribute',
    html,
    (each) => words(each.getAttribute('lang')) === '',
  );
  check(
    'document-title',
    'serious',
    'wcag2a wcag242',
    'Documents must have <title> element to aid in navigation',
    html,
    () => words(document.title) === '',
  );
  check(
    'meta-viewport',
    'moderate',
    'wcag2aa wcag144',
    'Zooming and scaling must not be disabled',
    whole ? [...document.querySelectorAll('meta[name="viewport"]')] : [],
    (each) => {
      const content = (each.getAttribute('content') ?? '').toLowerCase().replace(/\s/g, '');
      const most = /maximum-scale=([\d.]+)/.exec(content)?.[1];
      return /user-scalable=(no|0)(,|;|$)/.test(content) || (most !== undefined && Number(most) < 2);
    },
  );

  // names
  const named: [string, Checked['impact'], string, string, string][] = [
    ['image-alt', 'critical', 'wcag2a wcag111', 'Images must have alternative text', 'img, [role="img"]'],
    [
      'input-image-alt',
      'critical',
      'wcag2a wcag111',
      'Image buttons must have alternative text',
      'input[type="image"]',
    ],
    ['button-name', 'critical', 'wcag2a wcag412', 'Buttons must have discernible text', 'button, [role="button"]'],
    ['link-name', 'serious', 'wcag2a wcag244', 'Links must have discernible text', 'a[href], [role="link"]'],
    ['select-name', 'critical', 'wcag2a wcag412', 'Select element must have an accessible name', 'select'],
    ['frame-title', 'serious', 'wcag2a wcag412', 'Frames must have an accessible name', 'iframe, frame'],
    [
      'label',
      'critical',
      'wcag2a wcag412',
      'Form elements must have labels',
      'input:not([type="hidden"], [type="button"], [type="submit"], [type="reset"], [type="image"]), textarea',
    ],
  ];
  for (const [id, impact, of, help, css] of named) {
    check(id, impact, of, help, seen(css), (each) => {
      // a picture said to be a decoration needs no name
      if (id === 'image-alt' && (each.getAttribute('alt') === '' || /^(none|presentation)$/.test(each.role ?? ''))) {
        return false;
      }
      if (id === 'input-image-alt') return words(each.getAttribute('alt')) === '' && nameless(each);
      return nameless(each);
    });
  }

  // roles, and what is hidden from an assistive program
  const roles = new Set(
    'alert alertdialog application article banner blockquote button caption cell checkbox code columnheader combobox complementary contentinfo definition deletion dialog directory document emphasis feed figure form generic grid gridcell group heading img image insertion link list listbox listitem log main mark marquee math menu menubar menuitem menuitemcheckbox menuitemradio meter navigation none note option paragraph presentation progressbar radio radiogroup region row rowgroup rowheader scrollbar search searchbox separator slider spinbutton status strong subscript suggestion superscript switch tab table tablist tabpanel term textbox time timer toolbar tooltip tree treegrid treeitem'.split(
      ' ',
    ),
  );
  check(
    'aria-roles',
    'critical',
    'wcag2a wcag412',
    'ARIA roles used must conform to valid values',
    seen('[role]').filter((each) => words(each.getAttribute('role')) !== ''),
    (each) =>
      !words(each.getAttribute('role'))
        .toLowerCase()
        .split(' ')
        .some((role) => roles.has(role) || /^(doc|graphics)-/.test(role)),
  );
  const reached =
    'a[href], button, input:not([type="hidden"]), select, textarea, iframe, [tabindex], [contenteditable]';
  check(
    'aria-hidden-focus',
    'serious',
    'wcag2a wcag412',
    'ARIA hidden element must not be focusable or contain focusable elements',
    all('[aria-hidden="true"]'),
    (each) =>
      [each, ...each.querySelectorAll(reached)].some(
        (one) =>
          one.matches(reached) &&
          (one as HTMLElement).tabIndex >= 0 &&
          !one.matches(':disabled') &&
          one.closest('[inert]') === null &&
          one.checkVisibility({ visibilityProperty: true }),
      ),
  );
  const ids = new Map<string, number>();
  for (const { id } of elements) if (id !== '') ids.set(id, (ids.get(id) ?? 0) + 1);
  check(
    'duplicate-id-aria',
    'critical',
    'wcag2a wcag412',
    'IDs used in ARIA and labels must be unique',
    all('[id]').filter(({ id }) => {
      const at = CSS.escape(id);
      return (
        id !== '' &&
        document.querySelector(
          `[for="${at}"], [aria-labelledby~="${at}"], [aria-describedby~="${at}"], [aria-controls~="${at}"]`,
        ) !== null
      );
    }),
    ({ id }) => (ids.get(id) ?? 0) > 1,
  );
  check(
    'tabindex',
    'serious',
    'best-practice',
    'Elements should not have tabindex greater than zero',
    all('[tabindex]'),
    (each) => (each as HTMLElement).tabIndex > 0,
  );

  // structure
  check(
    'list',
    'serious',
    'wcag2a wcag131',
    '<ul> and <ol> must only directly contain <li>, <script> or <template> elements',
    seen('ul:not([role]), ol:not([role])'),
    (each) => [...each.children].some((child) => !child.matches('li, script, template')),
  );
  check(
    'listitem',
    'serious',
    'wcag2a wcag131',
    '<li> elements must be contained in a <ul> or <ol>',
    seen('li:not([role])'),
    (each) => each.parentElement?.matches('ul, ol, menu, [role="list"]') !== true && each.assignedSlot === null,
  );
  const headings = seen('h1, h2, h3, h4, h5, h6, [role="heading"]');
  const level = (each: Element | undefined) =>
    each === undefined ? 0 : Number(each.getAttribute('aria-level') ?? /^h([1-6])$/.exec(each.localName)?.[1] ?? 2);
  check('empty-heading', 'minor', 'best-practice', 'Headings should not be empty', headings, nameless);
  check(
    'heading-order',
    'moderate',
    'best-practice',
    'Heading levels should only increase by one',
    headings,
    (each) => {
      const before = headings[headings.indexOf(each) - 1];
      return before !== undefined && level(each) > level(before) + 1;
    },
  );
  check(
    'page-has-heading-one',
    'moderate',
    'best-practice',
    'Page should contain a level-one heading',
    html,
    () => !headings.some((each) => level(each) === 1),
  );
  const mains = seen('main, [role="main"]');
  check(
    'landmark-one-main',
    'moderate',
    'best-practice',
    'Document should have one main landmark',
    html,
    () => mains.length !== 1,
  );
  const landmark =
    'main, nav, aside, header, footer, search, dialog, form[aria-label], form[aria-labelledby], section[aria-label], section[aria-labelledby], [role="main"], [role="navigation"], [role="complementary"], [role="banner"], [role="contentinfo"], [role="search"], [role="form"], [role="region"], [role="dialog"], [role="alertdialog"], [role="alert"], [role="status"], [role="log"], [aria-live]';
  /** The outermost elements with something to read and no landmark around it. */
  const outside: Element[] = [];
  const walk = (each: Element) => {
    if (each.matches(landmark) || each.matches('script, style, noscript, template') || !heard(each)) return;
    if (each !== document.body && each.querySelector(landmark) === null) {
      const inside = [each, ...each.querySelectorAll('*')];
      if (inside.some((one) => (wordy(one) || one.matches('img, input, select, button')) && heard(one))) {
        outside.push(each);
      }
      return;
    }
    for (const child of each.children) walk(child);
  };
  if (whole && document.body) walk(document.body);
  check(
    'region',
    'moderate',
    'best-practice',
    'All page content should be contained by landmarks',
    whole ? [...outside, ...seen(landmark)] : [],
    (each) => outside.includes(each),
  );

  // colours: read as the browser paints them, whatever the way they are written
  const brush = document.createElement('canvas').getContext('2d', { willReadFrequently: true });
  const read = new Map<string, number[]>();
  const colour = (css: string): number[] => {
    let parts = read.get(css);
    if (parts === undefined && brush !== null) {
      brush.clearRect(0, 0, 1, 1);
      brush.fillStyle = css;
      brush.fillRect(0, 0, 1, 1);
      parts = [...brush.getImageData(0, 0, 1, 1).data];
      read.set(css, parts);
    }
    return parts ?? [0, 0, 0, 0];
  };
  const over = (top: number[], under: number[]) => {
    const alpha = (top[3] ?? 0) / 255;
    return [0, 1, 2].map((part) => (top[part] ?? 0) * alpha + (under[part] ?? 0) * (1 - alpha)).concat(255);
  };
  const light = (parts: number[]) => {
    const [r = 0, g = 0, b = 0] = parts.slice(0, 3).map((part) => {
      const of1 = part / 255;
      return of1 <= 0.04045 ? of1 / 12.92 : ((of1 + 0.055) / 1.055) ** 2.4;
    });
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  };
  /** Whether text stands out from what is behind it; 'unsettled' when that is not one plain colour. */
  const faint = (each: Element): boolean | 'unsettled' => {
    const style = getComputedStyle(each);
    const layers: number[][] = [];
    for (let at: Element | null = each; at !== null; at = at.parentElement) {
      const { backgroundImage, backgroundColor, opacity, filter, mixBlendMode, position } = getComputedStyle(at);
      if (backgroundImage !== 'none' || opacity !== '1' || filter !== 'none' || mixBlendMode !== 'normal') {
        return 'unsettled';
      }
      const parts = colour(backgroundColor);
      if ((parts[3] ?? 0) > 0) layers.push(parts);
      if (parts[3] === 255) break;
      // what a box taken out of its place lies over is not what is around it in the document
      if (position === 'absolute' || position === 'fixed') return 'unsettled';
    }
    const behind = layers.reduceRight((under, layer) => over(layer, under), [255, 255, 255, 255]);
    const [a, b] = [light(over(colour(style.color), behind)), light(behind)];
    const ratio = (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
    const size = Number.parseFloat(style.fontSize);
    const large = size >= 24 || (size >= 18.66 && Number(style.fontWeight) >= 700);
    return ratio < (large ? 3 : 4.5);
  };
  check(
    'color-contrast',
    'serious',
    'wcag2aa wcag143',
    'Elements must meet minimum color contrast ratio thresholds',
    elements.filter(
      (each) =>
        [...each.childNodes].some((node) => node.nodeType === Node.TEXT_NODE && words(node.textContent) !== '') &&
        !each.matches('script, style, noscript, template, title, option, :disabled, :disabled *') &&
        each.closest('head, svg') === null &&
        heard(each),
    ),
    faint,
  );
  return checks;
}
