// `cookies` and `storage`: the cookies the current page gets, and what its site keeps in the browser, in agent-browser
// 0.45's words (test/driver/golden/a-cookies.txt, a-storage.txt). What the relay holds back stays held back: a sign-in
// cookie's value comes empty, and `--json` says so (`valueWithheld`). The current page's cookies are those its own address
// gets, and none of a site it only embeds. `cookies clear` clears them one by one, never the browser's others:
// agent-browser clears the whole browser, which here is the person's own, signed in to their other sites. A cookie's
// value is in no error.
import { flagValue, has, strange } from './args.ts';
import { pageText } from './events.ts';
import { fileError, load } from './files.ts';
import { done, Failure, PageError, printed, refused } from './output.ts';
import type { Call, Command, Output, Session, Tab } from './types.ts';

/** A cookie as the browser gives it, as far as it is shown. */
interface Cookie {
  name: string;
  value: string;
  domain: string;
  path: string;
  expires?: number;
  size?: number;
  httpOnly?: boolean;
  secure?: boolean;
  session?: boolean;
  sameSite?: string;
  /** The relay kept the value back. */
  valueWithheld?: boolean;
  partitionKey?: unknown;
}

const SET_USAGE = [
  'Usage: agent-browser cookies set <name> <value> [--url <url>] [--domain <domain>] [--path <path>] [--http-only] [--secure] [--same-site <Strict|Lax|None>] [--expires <timestamp>]',
  '  or:  cookies set --curl <file> [--domain <domain>] [--url <url>]',
];
const CURL_USAGE = 'Usage: agent-browser cookies set --curl <file>';

const COOKIE_FLAGS = {
  '--url': 'value',
  '--domain': 'value',
  '--path': 'value',
  '--http-only': 'switch',
  '--httpOnly': 'switch',
  '--secure': 'switch',
  '--same-site': 'value',
  '--sameSite': 'value',
  '--expires': 'value',
  '--curl': 'value',
} as const;

/** What each flag of `cookies set` takes, for the one that lacks it. */
const TAKES: Readonly<Record<string, string>> = {
  '--url': '<url>',
  '--domain': '<domain>',
  '--path': '<path>',
  '--same-site': '<Strict|Lax|None>',
  '--expires': '<timestamp>',
};

const lacking = (flag: string): Output =>
  refused(`Missing arguments for: cookies set ${flag}`, `Usage: agent-browser ${flag} ${TAKES[flag]}`);

/** The cookies in a file: a list of `{name, value}` as JSON, a cURL command with its cookies, or a `Cookie` header with
 * or without its name. */
export function cookiesIn(text: string): { name: string; value: string }[] {
  const trimmed = text.trim();
  if (trimmed.startsWith('[')) {
    try {
      const list = JSON.parse(trimmed) as { name?: unknown; value?: unknown }[];
      return list
        .filter((each) => typeof each?.name === 'string' && each.name !== '')
        .map(({ name, value }) => ({ name: String(name), value: String(value ?? '') }));
    } catch {
      return [];
    }
  }
  const header = /^curl\s/.test(trimmed)
    ? (/(?:-b|--cookie)[\s=]+(['"])(.*?)\1/s.exec(trimmed)?.[2] ??
      /(?:-H|--header)[\s=]+(['"])cookie:\s*(.*?)\1/is.exec(trimmed)?.[2] ??
      '')
    : trimmed.replace(/^cookie:/i, '');
  return header.split(/;\s*/).flatMap((pair) => {
    const equals = pair.indexOf('=');
    return equals <= 0 ? [] : [{ name: pair.slice(0, equals).trim(), value: pair.slice(equals + 1).trim() }];
  });
}

/** Which site a cookie set by hand is for: the flags', else the current page's. */
async function siteOf(call: Call, session: Session): Promise<Record<string, unknown>> {
  const [url, domain, path] = ['--url', '--domain', '--path'].map((flag) => flagValue(call, flag));
  const site = url ?? (domain === undefined ? (await (await session.tabs.current()).where()).url : undefined);
  return {
    ...(site === undefined ? {} : { url: site }),
    ...(domain === undefined ? {} : { domain }),
    ...(path === undefined ? {} : { path }),
  };
}

/** `cookies set <name> <value> [flags]` and `cookies set --curl <file>`. */
async function setCookies(call: Call, session: Session): Promise<Output> {
  const strangeFlag = strange(call, COOKIE_FLAGS);
  const [, name, value, ...more] = call.words;
  if (strangeFlag !== undefined) {
    // a value that starts with a dash is read as a flag: one that may be it is not said, as it signs someone in
    const plain = value !== undefined && more.length === 0 && /^--[a-z]+(-[a-z]+)*$/.test(strangeFlag);
    const what = plain ? ` '${strangeFlag}'` : ' (a value that starts with a dash goes after `--`)';
    return refused(`cookies set: unknown flag${what}`, ...SET_USAGE);
  }
  const send = async (cookies: Record<string, unknown>[]): Promise<Output> => {
    const tab = await session.tabs.current();
    await tab.send('Network.setCookies', { cookies });
    return { ...done(), data: { set: true } };
  };

  const file = flagValue(call, '--curl');
  if (file !== undefined) {
    if (file === '') {
      return refused('Missing arguments for: cookies set --curl', `${CURL_USAGE} [--domain <domain>] [--url <url>]`);
    }
    let text: string;
    try {
      text = (await load(file, call.cwd)).toString('utf8');
    } catch (error) {
      return refused(`cookies --curl: cannot read '${file}': ${fileError(error)}`, CURL_USAGE);
    }
    if (text.trim() === '') return refused('cookies --curl: cookies file is empty', CURL_USAGE);
    const cookies = cookiesIn(text);
    if (cookies.length === 0) return refused('cookies --curl: no cookies found in input', CURL_USAGE);
    const site = await siteOf(call, session);
    const path = site.domain !== undefined && site.path === undefined ? { path: '/' } : {};
    return send(cookies.map((cookie) => ({ ...cookie, ...site, ...path })));
  }

  if (name === undefined || value === undefined) return refused('Missing arguments for: cookies set', ...SET_USAGE);
  if (more.length > 0) return refused('cookies set: unexpected argument', ...SET_USAGE);
  for (const flag of ['--url', '--domain', '--path']) if (call.flags.get(flag) === '') return lacking(flag);
  const sameSite = flagValue(call, '--same-site', '--sameSite');
  if (sameSite !== undefined && !['Strict', 'Lax', 'None'].includes(sameSite)) return lacking('--same-site');
  const expires = flagValue(call, '--expires');
  if (expires !== undefined && !/^\d+(\.\d+)?$/.test(expires)) return lacking('--expires');
  return send([
    {
      name,
      value,
      ...(await siteOf(call, session)),
      ...(has(call, '--http-only', '--httpOnly') ? { httpOnly: true } : {}),
      ...(has(call, '--secure') ? { secure: true } : {}),
      ...(sameSite === undefined ? {} : { sameSite }),
      ...(expires === undefined ? {} : { expires: Number(expires) }),
    },
  ]);
}

/** The cookies the tab's page gets: asked by its address, as the browser counts those of each frame otherwise. */
async function pageCookies(tab: Tab): Promise<Cookie[]> {
  const { url } = await tab.where();
  if (!/^https?:/i.test(url)) return [];
  const { cookies } = (await tab.send('Network.getCookies', { urls: [url] })) as { cookies?: Cookie[] };
  return cookies ?? [];
}

const shown = (cookie: Cookie): Record<string, unknown> => ({
  name: cookie.name,
  value: cookie.value,
  domain: cookie.domain,
  path: cookie.path,
  expires: cookie.expires ?? -1,
  size: cookie.size,
  httpOnly: cookie.httpOnly === true,
  secure: cookie.secure === true,
  session: cookie.session === true,
  sameSite: cookie.sameSite,
  ...(cookie.valueWithheld === true ? { valueWithheld: true } : {}),
});

/** `cookies [get]`, `cookies set …` and `cookies clear`. */
export const COOKIES: Command = {
  flags: COOKIE_FLAGS,
  async run(call, session) {
    // a flag where the word goes is taken for it, as agent-browser takes it
    const word = call.words[0] ?? strange(call, COOKIE_FLAGS) ?? 'get';
    switch (word) {
      case 'get': {
        const cookies = await pageCookies(await session.tabs.current());
        return {
          ...printed(...cookies.map(({ name, value }) => pageText(`${name}=${value}`))),
          data: { cookies: cookies.map(shown) },
        };
      }
      case 'set':
        return setCookies(call, session);
      case 'clear': {
        const tab = await session.tabs.current();
        for (const { name, domain, path, partitionKey } of await pageCookies(tab)) {
          await tab.send('Network.deleteCookies', {
            name,
            domain,
            path,
            ...(partitionKey === undefined ? {} : { partitionKey }),
          });
        }
        return { ...printed('✓ Cookies cleared'), data: { cleared: true } };
      }
      default:
        // `name=value`, given with no `set`: the value is not said
        return refused(`Unknown subcommand: ${word.replace(/=.*/s, '=…')}`, 'Valid options: get, set, clear');
    }
  },
};

const STORAGE_USAGE = 'storage <local|session> [get [key] | set <key> <value> | clear | <key>]';

/** Runs a script on the page's storage; a page that has none (about:blank) says so by its error. */
async function inStorage(session: Session, script: string): Promise<unknown> {
  try {
    return await (await session.tabs.current()).evaluate(script);
  } catch (error) {
    // as agent-browser says it: without the page's words
    if (error instanceof PageError) throw new Failure('Storage error: Uncaught');
    throw error;
  }
}

/** `storage local|session [get [key] | set <key> <value> | clear | <key>]`. */
export const STORAGE: Command = {
  // a key or a value may start with a dash
  dashWords: true,
  async run(call, session) {
    const [area, word = 'get', ...rest] = call.words;
    if (area === undefined) return refused('Missing arguments for: storage', `Usage: agent-browser ${STORAGE_USAGE}`);
    if (area !== 'local' && area !== 'session') {
      return refused(`Unknown subcommand: ${area}`, 'Valid options: local, session');
    }
    const store = `${area}Storage`;
    // a word that is no action is the key to read
    const known = word === 'get' || word === 'set' || word === 'clear';
    const [action, args] = known ? [word, rest] : ['get', [word, ...rest]];
    const most = action === 'get' ? 1 : action === 'set' ? 2 : 0;
    if (action === 'set' && args.length < 2) {
      return refused(
        `Missing arguments for: storage ${area} set`,
        'Usage: agent-browser storage <local|session> set <key> <value>',
      );
    }
    if (args.length > most) {
      // what comes after the value may be the rest of it, which is not said
      const what = action === 'set' ? 'a value of several words goes in quotes' : args[most];
      return refused(`Unexpected argument: ${what}`, `Usage: agent-browser ${STORAGE_USAGE}`);
    }
    const [key, value] = args.map((arg) => JSON.stringify(arg));
    if (action === 'set') {
      await inStorage(session, `${store}.setItem(${key}, ${value})`);
      return { ...done(), data: { set: true } };
    }
    if (action === 'clear') {
      await inStorage(session, `${store}.clear()`);
      return { ...printed('✓ Storage cleared'), data: { cleared: true } };
    }
    if (key !== undefined) {
      const held = (await inStorage(session, `${store}.getItem(${key})`)) as string | null;
      return { ...printed(pageText(`${args[0]}: ${held}`)), data: { key: args[0], value: held } };
    }
    const entries = (await inStorage(session, `Object.entries({ ...${store} })`)) as [string, string][];
    entries.sort(([a], [b]) => (a < b ? -1 : 1));
    return {
      ...printed(
        ...(entries.length === 0
          ? ['No storage entries']
          : entries.map(([name, held]) => pageText(`${name}: ${held}`))),
      ),
      data: { data: Object.fromEntries(entries) },
    };
  },
};
