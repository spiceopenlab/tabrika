// `read <url>`: an address read with no browser tab, as agent-browser 0.45 reads one (test/driver/golden/b-read.txt):
// asked for as markdown, then at the same address with `.md`, then as the markdown page its site's nearest llms.txt
// links to it, else its HTML as text. It is fetched by the driver itself, with no cookie and no sign-in of the
// person's, so it gives what anyone without an account sees; it follows a redirect itself, to a web address only, and
// from a public site to no address of this computer or its network. HTML is taken apart by the current tab, in the
// driver's own world of its page (apart.ts), as what the agent can reach may be nothing the page should see: in a
// document of its own that runs no script and loads nothing, then made into text as `read` of a page is. `--llms
// index|full` gives the site's own list for agents, or its whole text.
import { isLocalNetworkHost } from '../relay/site-names.ts';
import { apartFrom } from './apart.ts';
import { flagValue, has } from './args.ts';
import { withScheme } from './basics.ts';
import { pageText as harmless } from './events.ts';
import { Failure, oneLine, PageError, printed, refused } from './output.ts';
import { filteredText, outlineText, PAGE_NODES, type PageNode, pageText } from './page-text.ts';
import type { Call, Output, Tab } from './types.ts';

/** How long a fetch may take when nothing says, the most it may bring, and how often it may be sent elsewhere. */
const FETCH_MS = 10_000;
const MOST_BYTES = 20 * 1024 * 1024;
const MOST_REDIRECTS = 20;

/** An answer to a fetch. */
interface Fetched {
  url: string;
  type: string;
  body: string;
}

type Fetch = (url: string, init: RequestInit) => Promise<Response>;

/** An address `read` may ask for, whoever named it: the agent, or a site that sends it on. */
function webAddress(address: string, from?: string): string {
  const url = URL.canParse(address, from) ? new URL(address, from) : undefined;
  if (url === undefined || !/^https?:$/.test(url.protocol)) {
    throw new Failure(`read takes a web address, not ${oneLine(url?.href ?? address)}`);
  }
  return url.href;
}

/** Whether an address is this computer's or its network's, by its name. */
const isLocal = (address: string): boolean => isLocalNetworkHost(new URL(address).hostname);

/** Asks for an address, and for each one it is sent on to: every one is held to the same rule. */
async function answered(address: string, signal: AbortSignal, fetching: Fetch): Promise<[string, Response]> {
  let url = webAddress(address);
  for (let sent = 0; ; sent++) {
    const response = await fetching(url, {
      headers: { accept: 'text/markdown, text/plain;q=0.9, text/html;q=0.8, */*;q=0.1' },
      redirect: 'manual',
      signal,
    });
    const to = [301, 302, 303, 307, 308].includes(response.status) ? response.headers.get('location') : null;
    if (to === null) return [url, response];
    await response.body?.cancel();
    if (sent === MOST_REDIRECTS) throw new Failure(`Read request failed: ${address} redirects too many times`);
    const next = webAddress(to, url);
    // whoever runs a public site would else have what only this computer, or its network, may see
    if (isLocal(next) && !isLocal(url)) {
      throw new Failure(
        `read does not follow ${oneLine(url)} to ${oneLine(next)}, an address of this computer or its network`,
      );
    }
    url = next;
  }
}

/** The decoder of the characters an answer says it is in; UTF-8 when it names none, or one no one knows. */
function decoderOf(type: string): TextDecoder {
  const [, charset = 'utf-8'] = /;\s*charset\s*=\s*["']?([^\s;"']+)/i.exec(type) ?? [];
  try {
    return new TextDecoder(charset);
  } catch {
    return new TextDecoder();
  }
}

/** An answer's body as text, counted as it comes: what a site says of its length, or packs it into, is not relied on. */
async function bodyOf(url: string, response: Response): Promise<string> {
  const reader = response.body?.getReader();
  if (reader === undefined) return '';
  const decoder = decoderOf(response.headers.get('content-type') ?? '');
  let text = '';
  for (let size = 0; ; ) {
    const { done, value } = await reader.read();
    if (done) return text + decoder.decode();
    size += value.length;
    if (size > MOST_BYTES) {
      await reader.cancel();
      throw new Failure(`${url} is over ${MOST_BYTES / 1024 / 1024} MB: too long to read`);
    }
    text += decoder.decode(value, { stream: true });
  }
}

const tooLong = (address: string) => new Failure(`Read request failed: ${address} took too long to answer`);

/** Fetches an address; undefined for one that does not answer with a text, or not in time, when `soft`. */
async function got(address: string, signal: AbortSignal, fetching: Fetch, soft: boolean): Promise<Fetched | undefined> {
  try {
    const [url, response] = await answered(address, signal, fetching);
    if (!response.ok) {
      await response.body?.cancel();
      throw new Failure(`Read failed with HTTP ${response.status}`);
    }
    return { url, type: response.headers.get('content-type') ?? '', body: await bodyOf(url, response) };
  } catch (error) {
    if (soft) return undefined;
    if (signal.aborted) throw tooLong(address);
    if (error instanceof Failure) throw error;
    const cause = (error as Error).cause;
    throw new Failure(`Read request failed: ${oneLine(cause instanceof Error ? cause.message : String(error))}`);
  }
}

const isMarkdown = ({ type }: Fetched): boolean => /^text\/(x-)?markdown\b/i.test(type);
const isHtml = ({ type }: Fetched): boolean => /^(text\/html|application\/xhtml\+xml)\b/i.test(type);

/** The nearest list for agents above an address: `llms.txt` or `llms-full.txt` in its folder, then in each one above. */
async function nearest(url: string, name: string, signal: AbortSignal, fetching: Fetch): Promise<Fetched | undefined> {
  const { origin, pathname } = new URL(url);
  const folders = pathname.split('/').slice(1, -1);
  if (!pathname.endsWith('/') && pathname !== '/') folders.push(pathname.split('/').at(-1) ?? '');
  for (let depth = folders.length; depth >= 0 && !signal.aborted; depth--) {
    const place = `${origin}/${[...folders.slice(0, depth), name].join('/')}`;
    const found = await got(place, signal, fetching, true);
    // a site that answers any address with its home page has no list
    if (found !== undefined && !isHtml(found)) return found;
  }
  return undefined;
}

/** The address of the page's markdown, when a list links to one for it: the same path, with or without `.md`. */
export function linkedTo(list: string, listUrl: string, url: string): string | undefined {
  const plain = (path: string) => path.replace(/(\/index)?(\.(md|mdx|html?))?\/?$/i, '');
  const wanted = new URL(url);
  for (const [, link] of list.matchAll(/\]\(\s*<?([^)\s>]+)/g)) {
    try {
      const at = new URL(link ?? '', listUrl);
      if (
        at.origin === wanted.origin &&
        at.pathname !== wanted.pathname &&
        plain(at.pathname) === plain(wanted.pathname)
      ) {
        return at.href;
      }
    } catch {
      // a link that is no address
    }
  }
  return undefined;
}

/** A line's heading, by its one to six `#` and the space after them; those that end it are none of its text. */
function headingOf(line: string): { level: number; text: string } | undefined {
  let level = 0;
  while (level <= 6 && line[level] === '#') level++;
  const rest = line.slice(level);
  if (level === 0 || level > 6 || rest.trimStart() === rest) return undefined;
  const text = rest.trim();
  let { length } = text;
  while (length > 0 && text[length - 1] === '#') length--;
  return { level, text: text.slice(0, length).trimEnd() };
}

/** Markdown as the paragraphs `read` makes of a page, for its outline and its filter. */
export function markdownNodes(text: string): PageNode {
  const nodes: PageNode[] = [];
  let code: string[] | undefined;
  let paragraph: string[] = [];
  const flush = () => {
    if (paragraph.length > 0) nodes.push(['p', paragraph.join('\n')]);
    paragraph = [];
  };
  for (const line of text.split(/\r?\n/)) {
    if (/^\s*(```|~~~)/.test(line)) {
      flush();
      if (code === undefined) code = [];
      else {
        nodes.push(['pre', code.join('\n')]);
        code = undefined;
      }
    } else if (code !== undefined) code.push(line);
    else {
      const heading = headingOf(line);
      if (heading !== undefined) {
        flush();
        nodes.push([`h${heading.level}`, heading.text]);
      } else if (line.trim() === '') flush();
      else paragraph.push(line);
    }
  }
  if (code !== undefined) nodes.push(['pre', code.join('\n')]);
  flush();
  return ['body', ...nodes];
}

/** The page's own words, whatever it came as; `nodes` is what its outline and its filter read. */
interface Text {
  from: Fetched;
  nodes: PageNode;
  /** Its text as it came, for one that is not HTML. */
  plain?: string;
}

/** Runs in the driver's own world: takes the HTML kept there apart, as the tree `read` makes text of; null when the
 * site's own rules let no script do it. Such a site (Trusted Types) hands a plain text to its own policy, or tells the
 * page how the text begins: so it is given only as passed by a policy of the driver's, or where no such rule is. (Made
 * when it is needed: page-text.ts and this file import each other.) */
const takenApart = (): string => `(() => {
  const html = globalThis.tabrikaHtml.join('');
  delete globalThis.tabrikaHtml;
  let passed = html;
  try {
    if (globalThis.trustedTypes === undefined) new DOMParser().parseFromString('', 'text/html');
    else {
      globalThis.tabrikaPolicy ??= trustedTypes.createPolicy('tabrika-read', { createHTML: (text) => text });
      passed = globalThis.tabrikaPolicy.createHTML(html);
    }
  } catch {
    return null;
  }
  return (${PAGE_NODES})(new DOMParser().parseFromString(passed, 'text/html').body);
})()`;

/** How much of the HTML goes to the browser at once: a message holds a megabyte, and a character may take seven. */
const PIECE = 128 * 1024;

async function textOf(from: Fetched, tab: () => Promise<Tab>): Promise<Text> {
  if (!isHtml(from)) return { from, nodes: markdownNodes(from.body), plain: from.body.trimEnd() };
  const apart = await apartFrom(await tab());
  await apart('void (globalThis.tabrikaHtml = [])');
  for (let at = 0; at < from.body.length; at += PIECE) {
    await apart(`void globalThis.tabrikaHtml.push(${JSON.stringify(from.body.slice(at, at + PIECE))})`);
  }
  let nodes: PageNode | null | undefined;
  try {
    nodes = (await apart(takenApart())) as PageNode | null | undefined;
  } catch (error) {
    if (!(error instanceof PageError)) throw error;
    nodes = null;
  }
  if (nodes === null) {
    throw new Failure(
      "The current page's rules let no script take HTML apart: open another page first, or read it with --raw",
    );
  }
  return { from, nodes: nodes ?? ['body'] };
}

const USAGE =
  'Usage: agent-browser read [url] [--raw] [--require-md] [--llms <index|full>] [--outline] [--filter <text>] [--timeout <ms>]';

/** `read <url>`, and `read` of the current page's address with a flag that is about what its server sends. */
export async function readUrl(
  call: Call,
  address: string,
  tab: () => Promise<Tab>,
  fetching: Fetch = fetch,
): Promise<Output> {
  const llms = has(call, '--llms') ? (flagValue(call, '--llms') ?? '') : undefined;
  if (llms !== undefined && llms !== 'index' && llms !== 'full') {
    return refused(`Invalid read --llms value '${llms}': expected index or full`, USAGE);
  }
  const ms = Number(flagValue(call, '--timeout') ?? FETCH_MS);
  if (!Number.isInteger(ms) || ms <= 0) {
    return refused(`Invalid read timeout: ${flagValue(call, '--timeout')}`, USAGE);
  }
  const url = webAddress(withScheme(address));
  const signal = AbortSignal.timeout(ms);
  const filter = flagValue(call, '--filter');
  const outline = has(call, '--outline');

  let page: Text;
  if (llms !== undefined) {
    const name = llms === 'index' ? 'llms.txt' : 'llms-full.txt';
    const found = await nearest(url, name, signal, fetching);
    if (found === undefined) throw signal.aborted ? tooLong(url) : new Failure(`${name} failed with HTTP 404`);
    page = await textOf(found, tab);
  } else {
    let from = await got(url, signal, fetching, false);
    if (from === undefined) throw new Failure(`Read request failed for ${url}`);
    if (!isMarkdown(from) && isHtml(from) && !has(call, '--raw')) {
      from = (await markdownOf(from, signal, fetching)) ?? from;
    }
    if (has(call, '--require-md') && !isMarkdown(from)) {
      if (signal.aborted) throw tooLong(url);
      throw new Failure(`Expected text/markdown, got ${oneLine(from.type.split(';')[0]?.trim() ?? '') || 'no type'}`);
    }
    if (has(call, '--raw')) return said(from, from.body.replace(/\n$/, ''));
    page = await textOf(from, tab);
  }
  const { from, nodes, plain } = page;
  if (outline) return said(from, outlineText(nodes, from.url, filter));
  if (filter !== undefined) return said(from, filteredText(nodes, filter));
  return said(from, plain ?? pageText(nodes));
}

/** A page's markdown, where its site keeps one: beside it, or where its list for agents says. The page is there already:
 * a site that does not answer these in time has none. */
async function markdownOf(page: Fetched, signal: AbortSignal, fetching: Fetch): Promise<Fetched | undefined> {
  const at = new URL(page.url);
  if (!/\.md$/i.test(at.pathname) && !at.pathname.endsWith('/')) {
    const beside = new URL(at);
    beside.pathname += '.md';
    const found = await got(beside.href, signal, fetching, true);
    if (found !== undefined && !isHtml(found)) return { ...found, type: 'text/markdown' };
  }
  const list = await nearest(page.url, 'llms.txt', signal, fetching);
  const link = list === undefined ? undefined : linkedTo(list.body, list.url, page.url);
  const found = link === undefined ? undefined : await got(link, signal, fetching, true);
  return found !== undefined && !isHtml(found) ? { ...found, type: 'text/markdown' } : undefined;
}

/** What is printed of it: a site's text, without the characters that would act on a terminal. */
const said = (from: Fetched, content: string): Output => ({
  ...printed(harmless(content)),
  data: { content, contentType: from.type, finalUrl: from.url },
});
