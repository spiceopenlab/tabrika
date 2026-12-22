// `read`: the current tab's page as text, in the shape agent-browser 0.45 prints it (test/driver/golden/r-read.txt).
// The page gives its body as a small tree (PAGE_TREE); the text is made here, so it is the same on every system and
// testable without a browser. What agent-browser does, as its goldens show: every element's text is kept, hidden
// ones too, but scripts and styles; a block (a paragraph, a list item, a row, a select…) is a paragraph of its own,
// set apart by a blank line; inside one, the page's own line breaks are kept, each line trimmed and its spaces
// collapsed; a heading is `#` times its level, a list item `- ` (nested ones too, unindented), preformatted text is
// fenced, and links, emphasis, cells and pictures are plain text. `read <url>` fetches an address outside the
// browser (read-url.ts).
import { flagValue, has } from './args.ts';
import { printed } from './output.ts';
import { readApart } from './own-world.ts';
import { readUrl } from './read-url.ts';
import type { Command } from './types.ts';

/** An element as the page gives it, or a text. */
export type PageNode = string | PageElement;

/** An element: its name first, then its children. An interface, as a type alias cannot name itself in a tuple. */
export interface PageElement extends ReadonlyArray<PageNode> {
  readonly 0: string;
}

/** The page's address and its body, as PAGE_TREE gives them. */
export interface PageTree {
  url: string;
  body: PageNode;
}

/** Runs in the page: an element as a tree of element names and texts. Scripts, styles and the like have no text a
 * reader sees; a form field's typed value is not in the page's own text, so it is left out. */
export const PAGE_NODES = `(body) => {
  const skip = new Set(['script', 'style', 'noscript', 'template', 'svg', 'iframe', 'object', 'embed', 'canvas']);
  const tree = (node) => {
    if (node.nodeType === Node.TEXT_NODE) return node.data;
    if (node.nodeType !== Node.ELEMENT_NODE || skip.has(node.localName)) return undefined;
    const kids = [];
    for (const child of node.childNodes) {
      const kid = tree(child);
      if (kid !== undefined && kid !== '') kids.push(kid);
    }
    return [node.localName, ...kids];
  };
  return body ? tree(body) : ['body'];
}`;

/** Runs in the page: its address and its body. */
export const PAGE_TREE = `(() => ({ url: location.href, body: (${PAGE_NODES})(document.body) }))()`;

/** One paragraph of the text. */
export type Block =
  | { kind: 'text'; text: string }
  | { kind: 'heading'; level: number; text: string }
  | { kind: 'item'; text: string }
  | { kind: 'code'; text: string };

/** The elements that start a paragraph of their own; every other one is part of the line it is in. */
const BLOCKS = new Set([
  'address',
  'article',
  'aside',
  'blockquote',
  'body',
  'caption',
  'center',
  'details',
  'dialog',
  'dir',
  'div',
  'dl',
  'fieldset',
  'figcaption',
  'figure',
  'footer',
  'form',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'header',
  'hgroup',
  'hr',
  'legend',
  'li',
  'main',
  'menu',
  'nav',
  'ol',
  'p',
  'pre',
  'search',
  'section',
  'select',
  'summary',
  'table',
  'tbody',
  'textarea',
  'tfoot',
  'thead',
  'tr',
  'ul',
]);

const HEADING = /^h([1-6])$/;

/** A paragraph's text: its own line breaks kept, each line's spaces collapsed and trimmed, empty lines left out. */
export function lines(text: string): string {
  return text
    .split('\n')
    .map((line) => line.replace(/[^\S\n]+/g, ' ').trim())
    .filter((line) => line !== '')
    .join('\n');
}

/** Every text in a node, as it stands, with a line break for each `<br>`. */
function rawText(node: PageNode): string {
  if (typeof node === 'string') return node;
  const [tag, ...children] = node;
  return tag === 'br' ? '\n' : children.map(rawText).join('');
}

/** The page's paragraphs, in order. */
export function blocks(body: PageNode): Block[] {
  const out: Block[] = [];
  let pending = '';
  /** The block elements the walk is in, the innermost last, and whether a list item has said its first line. */
  const within: { tag: string; said: boolean }[] = [];

  const flush = () => {
    const text = lines(pending);
    pending = '';
    if (text === '') return;
    const inner = within.at(-1);
    const level = HEADING.exec(inner?.tag ?? '')?.[1];
    if (level !== undefined) out.push({ kind: 'heading', level: Number(level), text: text.replace(/\n/g, ' ') });
    else if (inner?.tag === 'li' && !inner.said) {
      inner.said = true;
      out.push({ kind: 'item', text });
    } else out.push({ kind: 'text', text });
  };

  const walk = (node: PageNode) => {
    if (typeof node === 'string') {
      pending += node;
      return;
    }
    const [tag, ...children] = node;
    if (tag === 'br') {
      pending += '\n';
      return;
    }
    if (tag === 'pre') {
      flush();
      const code = rawText(node).replace(/^\n/, '').trimEnd();
      if (code !== '') out.push({ kind: 'code', text: code });
      return;
    }
    if (!BLOCKS.has(tag)) {
      for (const child of children) walk(child);
      return;
    }
    flush();
    within.push({ tag, said: false });
    for (const child of children) walk(child);
    flush();
    within.pop();
  };

  walk(body);
  flush();
  return out;
}

/** A paragraph as it is printed. */
export function blockText(block: Block): string {
  switch (block.kind) {
    case 'heading':
      return `${'#'.repeat(block.level)} ${block.text}`;
    case 'item':
      return `- ${block.text}`;
    case 'code':
      return `\`\`\`\n${block.text}\n\`\`\``;
    default:
      return block.text;
  }
}

const joined = (each: readonly Block[]): string => each.map(blockText).join('\n\n');

/** The page as `read` prints it. */
export function pageText(body: PageNode): string {
  return joined(blocks(body));
}

/** A heading and what follows it up to the next heading; the text before the first heading is one too, with none. */
interface Section {
  heading?: Extract<Block, { kind: 'heading' }>;
  blocks: Block[];
}

function sections(all: readonly Block[]): Section[] {
  const out: Section[] = [{ blocks: [] }];
  for (const block of all) {
    if (block.kind === 'heading') out.push({ heading: block, blocks: [block] });
    else out.at(-1)?.blocks.push(block);
  }
  return out.filter((section) => section.blocks.length > 0);
}

/** `read --filter <text>`: the sections whose heading holds the text, each with the sections under it, and those
 * whose own text holds it, in the page's order; case does not count. */
export function filteredText(body: PageNode, filter: string): string {
  const wanted = filter.toLowerCase();
  const all = sections(blocks(body));
  const kept = new Set<number>();
  all.forEach((section, at) => {
    const { heading } = section;
    if (heading?.text.toLowerCase().includes(wanted)) {
      kept.add(at);
      for (let next = at + 1; next < all.length; next++) {
        const under = all[next]?.heading;
        if (under === undefined || under.level <= heading.level) break;
        kept.add(next);
      }
    } else if (
      joined(section.blocks.filter((block) => block.kind !== 'heading'))
        .toLowerCase()
        .includes(wanted)
    ) {
      kept.add(at);
    }
  });
  if (kept.size === 0) return 'No matching page sections';
  return all
    .filter((_section, at) => kept.has(at))
    .map((section) => joined(section.blocks))
    .join('\n\n');
}

/** `read --outline`: the page's headings, indented by level, under its address; with a filter, only those that hold
 * its text. */
export function outlineText(body: PageNode, url: string, filter?: string): string {
  const headings = blocks(body).filter((block) => block.kind === 'heading');
  if (headings.length === 0) return 'No headings found';
  const wanted = filter?.toLowerCase();
  const kept = wanted === undefined ? headings : headings.filter(({ text }) => text.toLowerCase().includes(wanted));
  if (kept.length === 0) return 'No matching headings';
  return [
    '# Outline',
    '',
    `Source: ${url}`,
    '',
    ...kept.map(({ level, text }) => `${'  '.repeat(level - 1)}- ${text}`),
  ].join('\n');
}

/** `read`, of the current tab: the page's text, its sections that hold a text (`--filter`), or its outline. */
export const READ_PAGE: Command = {
  flags: {
    '--raw': 'switch',
    '--require-md': 'switch',
    '--llms': 'value',
    '--outline': 'switch',
    '--filter': 'value',
    '--timeout': 'value',
  },
  async run(call, session) {
    const [url] = call.words;
    if (url !== undefined) return readUrl(call, url, () => session.tabs.current());
    const tab = await session.tabs.current();
    // what the server sent is no longer in the page it made: these fetch the page's address
    if (has(call, '--require-md', '--llms')) return readUrl(call, (await tab.where()).url, async () => tab);
    if (has(call, '--raw')) return printed(String(await tab.evaluate('document.documentElement.outerHTML')));
    const page = (await readApart(tab, PAGE_TREE)) as Partial<PageTree> | undefined;
    const body = page?.body ?? ['body'];
    const filter = flagValue(call, '--filter');
    if (has(call, '--outline')) return printed(outlineText(body, String(page?.url ?? ''), filter));
    return printed(filter === undefined ? pageText(body) : filteredText(body, filter));
  },
};
