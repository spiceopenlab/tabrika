// `state save <path>` and `state load <path>`: a site's sign-in kept in a file and put back, in agent-browser 0.45's
// words and file (cookies, then each origin's localStorage and sessionStorage). agent-browser saves every cookie of the
// browser, which is one it started; here the browser is the person's own, so a save holds the cookies the current page
// is sent and its storage, and nothing of their other sites; a load puts back what the file holds for the current
// page's site, and for those named after the path. The file holds sign-ins: only the person may read it. A cookie whose
// value the relay keeps back is left out and counted, never saved as an empty one. The saved states
// agent-browser keeps in a folder of its own (list, show, rename, clear, clean) belong to its sessions, which this
// driver does not have.
import { apartFrom } from './apart.ts';
import { strange } from './args.ts';
import { type BasicSession, withScheme } from './basics.ts';
import { fileError, load, save } from './files.ts';
import { Failure, NotHere, printed, refused } from './output.ts';
import type { Call, Command, Output, Tab } from './types.ts';

type Item = { name: string; value: string };

/** What a page keeps for its origin. */
interface Stored {
  origin: string;
  localStorage: Item[];
  sessionStorage: Item[];
}

/** A cookie as the browser gives it and the file keeps it. */
type Cookie = Record<string, unknown> & { name: string; value: string; domain: string };

/** Runs apart from the page's scripts: its origin and what it stores; a page that may store nothing (about:blank, a
 * sandbox) has none. */
const STORED = `(() => {
  const all = (name) => {
    try {
      return Object.entries(window[name]).map(([name, value]) => ({ name, value: String(value) }));
    } catch {
      return [];
    }
  };
  return { origin: location.origin, localStorage: all('localStorage'), sessionStorage: all('sessionStorage') };
})()`;

/** Runs apart from the page's scripts: puts back what a file says an origin stored, in a page of that origin alone;
 * whether it is one. It is asked here, in the same turn, as the tab may have gone elsewhere since anything else was. */
const restore = ({ origin, localStorage, sessionStorage }: Stored): string =>
  `(() => {
    if (location.origin !== ${JSON.stringify(origin)}) return false;
    for (const [name, items] of ${JSON.stringify([
      ['localStorage', localStorage],
      ['sessionStorage', sessionStorage],
    ])}) for (const item of items) window[name].setItem(item.name, item.value);
    return true;
  })()`;

/** A web page's address, or a site as an agent names it; undefined for any other (`file:`, `about:`, an extension's). */
function siteOf(address: string): URL | undefined {
  const url = URL.canParse(address) ? new URL(address) : undefined;
  return url !== undefined && /^https?:$/.test(url.protocol) ? url : undefined;
}

async function saveState(call: Call, tab: Tab, path: string): Promise<Output> {
  const here = siteOf((await tab.where()).url);
  // with no address the browser gives the cookies of every frame's site too, as an advertiser's or another sign-in's
  const { cookies = [] } = (here === undefined ? {} : await tab.send('Network.getCookies', { urls: [here.href] })) as {
    cookies?: Cookie[];
  };
  const known = cookies.filter((cookie) => cookie.valueWithheld !== true);
  const stored = (await (await apartFrom(tab))(STORED)) as Stored;
  const kept = stored.localStorage.length + stored.sessionStorage.length > 0 ? [stored] : [];
  try {
    await save(path, `${JSON.stringify({ cookies: known, origins: kept }, null, 2)}\n`, {
      cwd: call.cwd,
      secret: true,
    });
  } catch (error) {
    throw new Failure(`Failed to write state to ${path}: ${fileError(error)}`);
  }
  const without = cookies.length - known.length;
  const note =
    without === 0 ? '' : `⚠ ${without} sign-in cookie(s) left out: Tabrika keeps their values from this agent\n`;
  return { ...printed(`✓ State saved to ${path}`), stderr: note, data: { path, saved: true } };
}

const isItem = (value: unknown): value is Item =>
  typeof (value as Item | undefined)?.name === 'string' && typeof (value as Item).value === 'string';

/** A state file's cookies and storage; what is in it otherwise is left alone, and never said: it holds sign-ins. */
export function readState(text: string): { cookies: Cookie[]; origins: Stored[] } {
  let read: { cookies?: unknown; origins?: unknown };
  try {
    read = JSON.parse(text) as typeof read;
  } catch {
    throw new Failure('Invalid state file: it is not JSON');
  }
  if (typeof read !== 'object' || read === null || Array.isArray(read)) {
    throw new Failure('Invalid state file: it holds no cookies and no origins');
  }
  const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
  return {
    cookies: list(read.cookies).filter(
      (cookie): cookie is Cookie => isItem(cookie) && typeof (cookie as Partial<Cookie>).domain === 'string',
    ),
    origins: list(read.origins)
      .filter((each): each is Stored => typeof (each as Stored | undefined)?.origin === 'string')
      .map(({ origin, localStorage, sessionStorage }) => ({
        origin,
        localStorage: list(localStorage).filter(isItem),
        sessionStorage: list(sessionStorage).filter(isItem),
      })),
  };
}

/** A cookie as the browser takes it back: a session's has no end. */
export function settable(cookie: Cookie): Record<string, unknown> {
  const { name, value, domain, path, expires, httpOnly, secure, sameSite, partitionKey } = cookie;
  return {
    name,
    value,
    domain,
    ...(typeof path === 'string' ? { path } : {}),
    ...(typeof expires === 'number' && expires > 0 ? { expires } : {}),
    ...(typeof httpOnly === 'boolean' ? { httpOnly } : {}),
    ...(typeof secure === 'boolean' ? { secure } : {}),
    ...(typeof sameSite === 'string' ? { sameSite } : {}),
    ...(partitionKey === undefined ? {} : { partitionKey }),
  };
}

/** Whether a page of this host is sent the domain's cookies: its own, or those a site it is under keeps for all the sites
 * under it, which the browser writes with a dot first (`.example.com`). */
export function takes(host: string, domain: string): boolean {
  const over = domain.replace(/^\./, '').toLowerCase();
  if (over === '' || host === over) return over !== '';
  return domain.startsWith('.') && /[a-z]/.test(host.split('.').at(-1) ?? '') && host.endsWith(`.${over}`);
}

/** How many of the sites left out are named. */
const NAMED = 5;

/** The sites a file holds something for that nobody asked for, as far as it names them as sites. */
function leftOut(cookies: readonly Cookie[], origins: readonly Stored[]): string {
  const sites = new Set<string>();
  for (const { origin } of origins) sites.add(siteOf(origin)?.origin ?? 'an address that is no web site');
  for (const { domain } of cookies) {
    const host = domain.replace(/^\./, '').toLowerCase();
    const named = [...sites].some((site) => URL.canParse(site) && takes(new URL(site).hostname, domain));
    if (!named) sites.add(/^[a-z0-9.-]{1,253}$/.test(host) ? host : 'an address that is no web site');
  }
  const more = sites.size - NAMED;
  return `${[...sites].slice(0, NAMED).join(', ')}${more > 0 ? ` and ${more} more` : ''}`;
}

/** Puts back what a file holds for the current page's site and for the sites the agent names, and for no other: the
 * file may come from anyone, and its cookies and addresses with it. agent-browser puts back all of it, in a browser of
 * its own; this one is the person's. */
async function loadState(call: Call, session: BasicSession, path: string, named: readonly string[]): Promise<Output> {
  const asked: URL[] = [];
  for (const each of named) {
    const site = siteOf(withScheme(each));
    if (site === undefined) return refused(`Not a web site: ${each}`, `Usage: agent-browser ${LOAD_USAGE}`);
    asked.push(site);
  }
  let text: string;
  try {
    text = (await load(path, call.cwd)).toString('utf8');
  } catch (error) {
    throw new Failure(`Failed to read state from ${path}: ${fileError(error)}`);
  }
  const { cookies, origins } = readState(text);
  let tab: Tab = await session.tabs.current();
  const here = siteOf((await tab.where()).url);
  // the page the tab shows comes first: the tab need not come back to it
  const sites = here === undefined ? asked : [here, ...asked];
  const wanted = (cookie: Cookie) => sites.some(({ hostname }) => takes(hostname, cookie.domain));
  const ours = cookies.filter(wanted);
  const stored = [...new Set(sites.map(({ origin }) => origin))].flatMap((origin) =>
    origins.filter((each) => each.origin === origin && each.localStorage.length + each.sessionStorage.length > 0),
  );
  const [others, elsewhere] = [
    cookies.filter((cookie) => !wanted(cookie)),
    origins.filter(({ origin }) => !sites.some((site) => site.origin === origin)),
  ];
  const left = others.length + elsewhere.length === 0 ? '' : leftOut(others, elsewhere);
  if (left !== '' && ours.length + stored.length === 0) {
    throw new Failure(
      `Nothing put back: ${path} is for ${left}. Open that site first, or name it: ${LOAD_USAGE.replace('<path>', path)}`,
    );
  }
  if (ours.length > 0) await tab.send('Network.setCookies', { cookies: ours.map(settable) });
  const skipped: string[] = [];
  for (const each of stored) {
    // only a page of the origin may write its storage: the tab goes there, unless it is there already
    if (siteOf((await tab.where()).url)?.origin !== each.origin) tab = await session.tabs.go(`${each.origin}/`);
    if ((await (await apartFrom(tab))(restore(each))) !== true) skipped.push(each.origin);
  }
  return {
    ...printed(
      `✓ State path set to ${path}`,
      ...skipped.map((origin) => `  Skipped ${origin}: its page goes elsewhere`),
    ),
    stderr: left === '' ? '' : `⚠ left out what the file holds for ${left}: name a site to put its own back\n`,
    data: { loaded: true, path, skippedOrigins: skipped },
  };
}

const LOAD_USAGE = 'state load <path> [site...]';
const WORDS = ['save', 'load', 'list', 'clear', 'show', 'clean', 'rename'];

export const STATE: Command = {
  async run(call, session) {
    const [word, path, ...named] = call.words;
    if (word === undefined) {
      return refused('Missing arguments for: state', `Usage: agent-browser state <${WORDS_USAGE}> ...`);
    }
    if (!WORDS.includes(word)) return refused(`Unknown subcommand: ${word}`, `Valid options: ${WORDS.join(', ')}`);
    if (word !== 'save' && word !== 'load') {
      throw new NotHere(`state ${word}`, 'it keeps no saved states of its own; state save and state load take a file');
    }
    const usage = `Usage: agent-browser state ${word} <path>`;
    const unknown = strange(call);
    if (unknown !== undefined) return refused(`unknown flag '${unknown}' for state ${word}`, usage);
    if (path === undefined) return refused(`Missing arguments for: state ${word}`, usage);
    return word === 'save'
      ? saveState(call, await session.tabs.current(), path)
      : loadState(call, session as BasicSession, path, named);
  },
};

/** The words in the order agent-browser's usage gives them. */
const WORDS_USAGE = 'save|load|list|clear|show|clean|rename';
