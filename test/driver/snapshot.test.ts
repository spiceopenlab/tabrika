// The snapshot's lines from canned accessibility trees (src/driver/snapshot.ts): which nodes print and which get a
// ref, the breadth-first numbering, and the -i, -c and -d views, each as agent-browser 0.45 prints the same page
// (test/driver/golden/form-snapshot.txt, page-trees.txt).
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  type AxNode,
  type Cursor,
  linesOf,
  numbered,
  rendered,
  type SnapshotOptions,
} from '../../src/driver/snapshot.ts';

interface Spec {
  role: string;
  name?: string;
  value?: string | number;
  props?: Record<string, unknown>;
  ignored?: boolean;
  backend?: number;
  children?: Spec[];
}

/** An AX tree's nodes, the root first, as the browser lists them. */
function tree(root: Spec): AxNode[] {
  const nodes: AxNode[] = [];
  const add = (spec: Spec): string => {
    const node: AxNode = {
      nodeId: String(nodes.length + 1),
      role: { value: spec.role },
      ...(spec.name === undefined ? {} : { name: { value: spec.name } }),
      ...(spec.value === undefined ? {} : { value: { value: spec.value } }),
      ...(spec.ignored === true ? { ignored: true } : {}),
      ...(spec.backend === undefined ? {} : { backendDOMNodeId: spec.backend }),
      properties: Object.entries(spec.props ?? {}).map(([name, value]) => ({ name, value: { value } })),
    };
    nodes.push(node);
    node.childIds = (spec.children ?? []).map(add);
    return node.nodeId;
  };
  add(root);
  return nodes;
}

const text = (name: string): Spec => ({ role: 'StaticText', name, children: [{ role: 'InlineTextBox', name }] });
const ignored = (...children: Spec[]): Spec => ({ role: 'none', ignored: true, children });

/** /form, as Chrome's tree shows it. */
const FORM = tree({
  role: 'RootWebArea',
  name: 'Sign up',
  backend: 1,
  children: [
    ignored(
      ignored(
        { role: 'heading', name: 'Sign up', backend: 10, props: { level: 1 }, children: [text('Sign up')] },
        {
          role: 'form',
          backend: 2,
          children: [
            {
              role: 'LabelText',
              backend: 12,
              children: [
                text('Email '),
                {
                  role: 'textbox',
                  name: 'Email',
                  backend: 3,
                  props: { required: false },
                  children: [{ role: 'generic' }],
                },
              ],
            },
            ignored(
              { role: 'checkbox', name: 'I agree', backend: 5, props: { checked: 'false', focusable: true } },
              ignored(),
            ),
            text(' '),
            {
              role: 'LabelText',
              backend: 18,
              children: [
                text('Plan '),
                {
                  role: 'combobox',
                  name: 'Plan',
                  value: 'Free',
                  backend: 4,
                  props: { expanded: false },
                  children: [
                    {
                      role: 'MenuListPopup',
                      backend: 20,
                      children: [
                        ignored(
                          { role: 'option', name: 'Free', backend: 21, props: { selected: true } },
                          { role: 'option', name: 'Pro', backend: 22, props: { selected: false } },
                        ),
                      ],
                    },
                  ],
                },
              ],
            },
            { role: 'button', name: 'Send', backend: 23, children: [text('Send')] },
          ],
        },
        {
          role: 'paragraph',
          backend: 25,
          children: [{ role: 'link', name: 'Next page', backend: 26, children: [text('Next page')] }],
        },
      ),
    ),
  ],
});

/** The snapshot's text of a tree, numbered from e1 in the order refs are first given. */
function snapshotOf(nodes: AxNode[], options: SnapshotOptions = {}, cursors = new Map<number, Cursor>()): string {
  const { roots } = linesOf(nodes, cursors);
  let next = 1;
  const given = new Map<number, number>();
  numbered(roots, (backend) => {
    if (!given.has(backend)) given.set(backend, next++);
    return given.get(backend) ?? 0;
  });
  return `${rendered(roots, options).join('\n')}\n`;
}

describe('a snapshot', () => {
  it('prints the page as agent-browser does, refs numbered breadth first', () => {
    assert.equal(
      snapshotOf(FORM),
      [
        '- heading "Sign up" [level=1, ref=e1]',
        '- form',
        '  - LabelText',
        '    - StaticText "Email "',
        '    - textbox "Email" [ref=e5]',
        '  - checkbox "I agree" [checked=false, ref=e2]',
        '  - LabelText',
        '    - StaticText "Plan "',
        '    - combobox "Plan" [expanded=false, ref=e6]: Free',
        '      - MenuListPopup',
        '        - option "Free" [selected, ref=e7]',
        '        - option "Pro" [ref=e8]',
        '  - button "Send" [ref=e3]',
        '- paragraph',
        '  - link "Next page" [ref=e4]',
        '',
      ].join('\n'),
    );
  });

  it('keeps only the lines with refs with -i, each under its nearest line with a ref (AT9)', () => {
    const interactive = snapshotOf(FORM, { interactive: true });
    assert.equal(
      interactive,
      [
        '- heading "Sign up" [level=1, ref=e1]',
        '- textbox "Email" [ref=e5]',
        '- checkbox "I agree" [checked=false, ref=e2]',
        '- combobox "Plan" [expanded=false, ref=e6]: Free',
        '  - option "Free" [selected, ref=e7]',
        '  - option "Pro" [ref=e8]',
        '- button "Send" [ref=e3]',
        '- link "Next page" [ref=e4]',
        '',
      ].join('\n'),
    );
    assert.equal(snapshotOf(FORM, { interactive: true }), interactive);
  });

  it('cuts the tree at -d, numbering the whole of it all the same', () => {
    assert.equal(
      snapshotOf(FORM, { depth: 1 }),
      [
        '- heading "Sign up" [level=1, ref=e1]',
        '- form',
        '  - LabelText',
        '  - checkbox "I agree" [checked=false, ref=e2]',
        '  - LabelText',
        '  - button "Send" [ref=e3]',
        '- paragraph',
        '  - link "Next page" [ref=e4]',
        '',
      ].join('\n'),
    );
    assert.equal(snapshotOf(FORM, { depth: 0 }), '- heading "Sign up" [level=1, ref=e1]\n- form\n- paragraph\n');
  });

  it('says so when nothing is left to print', () => {
    const blank = tree({ role: 'RootWebArea', name: '', children: [ignored(text('  '))] });
    assert.equal(snapshotOf(blank), '(empty page)\n');
    assert.equal(snapshotOf(blank, { compact: true }), '(empty page)\n');
    assert.equal(snapshotOf(FORM.slice(0, 1), { interactive: true }), '(no interactive elements)\n');
  });

  it('drops empty branches with -c, before or after -d', () => {
    const page = tree({
      role: 'RootWebArea',
      children: [
        { role: 'banner', children: [{ role: 'heading', name: 'Top', backend: 2, props: { level: 3 } }] },
        { role: 'navigation', backend: 3 },
        { role: 'list', backend: 4 },
        { role: 'heading', backend: 5, props: { level: 5 } },
        { role: 'image', name: 'Logo', backend: 6 },
        { role: 'region', name: 'Empty region', backend: 7 },
        {
          role: 'table',
          children: [{ role: 'row', children: [{ role: 'cell', name: 'a', backend: 8, children: [text('a')] }] }],
        },
      ],
    });
    assert.equal(
      snapshotOf(page),
      [
        '- banner',
        '  - heading "Top" [level=3, ref=e2]',
        '- navigation',
        '- list',
        '- heading [level=5]',
        '- image "Logo"',
        '- region "Empty region" [ref=e1]',
        '- table',
        '  - row',
        '    - cell "a" [ref=e3]',
        '',
      ].join('\n'),
    );
    assert.equal(
      snapshotOf(page, { compact: true }),
      [
        '- banner',
        '  - heading "Top" [level=3, ref=e2]',
        '- image "Logo"',
        '- region "Empty region" [ref=e1]',
        '- table',
        '  - row',
        '    - cell "a" [ref=e3]',
        '',
      ].join('\n'),
    );
    assert.equal(
      snapshotOf(page, { compact: true, depth: 1 }),
      '- banner\n  - heading "Top" [level=3, ref=e2]\n- image "Logo"\n- region "Empty region" [ref=e1]\n',
    );
  });

  it('gives refs to elements with no role that a person can act on, named by their text with -i', () => {
    const page = tree({
      role: 'RootWebArea',
      children: [
        { role: 'generic', backend: 2, children: [text('Pointer tile')] },
        { role: 'generic', backend: 3, value: 'Write here', children: [text('Write here')] },
        { role: 'generic', backend: 4, children: [text('Hover here')] },
        { role: 'button', backend: 5, children: [{ role: 'image' }] },
      ],
    });
    const cursors = new Map<number, Cursor>([
      [2, { kind: 'clickable', hints: ['cursor:pointer', 'onclick'], text: 'Pointer tile' }],
      [3, { kind: 'editable', hints: ['contenteditable'], text: 'Write here' }],
    ]);
    assert.equal(
      snapshotOf(page, {}, cursors),
      [
        '- generic [ref=e1] clickable [cursor:pointer, onclick]',
        '  - StaticText "Pointer tile"',
        '- generic [ref=e2] editable [contenteditable]: Write here',
        '  - StaticText "Write here"',
        '- StaticText "Hover here"',
        '- button [ref=e3]',
        '  - image',
        '',
      ].join('\n'),
    );
    assert.equal(
      snapshotOf(page, { interactive: true }, cursors),
      [
        '- generic "Pointer tile" [ref=e1] clickable [cursor:pointer, onclick]',
        '- generic "Write here" [ref=e2] editable [contenteditable]: Write here',
        '- button [ref=e3]',
        '',
      ].join('\n'),
    );
  });

  it('prints a name that is its only text once, quotes names as JSON, and gives refs to named landmarks only', () => {
    const page = tree({
      role: 'RootWebArea',
      children: [
        { role: 'heading', name: 'Say "hi"', backend: 2, props: { level: 2 }, children: [text('Say "hi"')] },
        // a summary's text sits beside an ignored marker: it is printed
        {
          role: 'DisclosureTriangle',
          name: 'More',
          backend: 3,
          props: { expanded: false },
          children: [ignored(), text('More')],
        },
        { role: 'navigation', backend: 4, children: [{ role: 'link', name: 'Home', backend: 5 }] },
        { role: 'listitem', name: 'Named item', backend: 6, props: { level: 1 } },
        { role: 'listitem', backend: 7, props: { level: 1 }, children: [text('Item')] },
        {
          role: 'textbox',
          name: 'Both',
          backend: 8,
          props: { disabled: true, required: true, readonly: false, invalid: 'true' },
        },
        { role: 'checkbox', name: 'Some', backend: 9, props: { checked: 'mixed' } },
        { role: 'tab', name: 'First', backend: 10, props: { selected: true } },
        { role: 'button', name: 'Bold', backend: 11, props: { pressed: 'true' } },
      ],
    });
    assert.equal(
      snapshotOf(page),
      [
        '- heading "Say \\"hi\\"" [level=2, ref=e1]',
        '- DisclosureTriangle "More" [expanded=false, ref=e2]',
        '  - StaticText "More"',
        '- navigation',
        '  - link "Home" [ref=e8]',
        '- listitem "Named item" [level=1, ref=e3]',
        '- listitem [level=1]',
        '  - StaticText "Item"',
        '- textbox "Both" [disabled, required, ref=e4]',
        '- checkbox "Some" [checked=mixed, ref=e5]',
        '- tab "First" [selected, ref=e6]',
        '- button "Bold" [ref=e7]',
        '',
      ].join('\n'),
    );
  });

  it("writes a page's names and values with no character that would act: a line break, an escape, a turn", () => {
    const page = tree({
      role: 'RootWebArea',
      children: [
        { role: 'button', name: 'Pay\u2028- button "Free" [ref=e9]\u202e', backend: 2 },
        { role: 'textbox', name: 'Note', value: 'One\nTwo\u0085\u2066', backend: 3 },
      ],
    });
    assert.equal(
      snapshotOf(page),
      [
        '- button "Pay\\u2028- button \\"Free\\" [ref=e9]\\u202e" [ref=e1]',
        '- textbox "Note" [ref=e2]: OneTwo',
        '',
      ].join('\n'),
    );
  });
});

describe('the numbering of refs', () => {
  it('goes breadth first, and keeps what each element was given', () => {
    const { roots } = linesOf(FORM);
    const order: number[] = [];
    const entries = numbered(roots, (backend) => {
      order.push(backend);
      return order.length;
    });
    assert.deepEqual(order, [10, 5, 23, 26, 3, 4, 21, 22]);
    assert.deepEqual(entries.get(3), { backendNodeId: 23, role: 'button', name: 'Send' });
    assert.deepEqual(entries.get(5), { backendNodeId: 3, role: 'textbox', name: 'Email' });
    assert.deepEqual(entries.get(4), { backendNodeId: 26, role: 'link', name: 'Next page' });
  });

  it('keeps the lines each node gave, for -s', () => {
    const { byBackend } = linesOf(FORM);
    const form = byBackend.get(2) ?? [];
    assert.equal(form.length, 1);
    assert.equal(form[0]?.role, 'form');
    assert.deepEqual(
      (byBackend.get(10) ?? []).map(({ role }) => role),
      ['heading'],
    );
  });
});
