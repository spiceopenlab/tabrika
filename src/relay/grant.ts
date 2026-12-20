// The sites of a pairing (0.11.0): what an agent asks for, what the person keeps on the grant page, and what the relay
// holds a pairing's agent to. One normaliser, `cleanSite`, for the CLI and the relay alike. The browser's own rules
// (the extension) are the boundary; these checks give the agent a clear refusal before them, and keep what the relay
// itself runs and passes on (other sites' cookies and data, other extensions' worlds, the clipboard, other tabs'
// traces) out of a scoped pairing. From 0.14.0 a pairing runs what an agent with the relay token runs, on its sites
// alone; from 0.16.0 cookies and site data too (cookies.ts); from 0.17.0 in the frames and workers of its sites
// (children.ts).
import type { PairGrant, Site } from '../../extension/src/protocol.ts';
import { beforeSiteData, SITE_DATA_METHODS } from './cookies.ts';
import { hasMethodOverride } from './fetch-guard.ts';
import { onlySentFiles } from './files.ts';
import { ALLOWED_METHODS, CLIPBOARD_CLOSED } from './policy.ts';

export type { PairGrant, Site };

/** Whether `POST /pair` and `tabrika pair` need sites: the default of the relay's and the CLI's `sitesRequired` option.
 * True from 0.11.0: an ask that names no sites is refused, and a stored pairing without sites ends at load; tests set
 * the option themselves. */
export const SITES_REQUIRED = true;

/** The most sites one pairing may name, and the most characters their host names may hold in all. */
export const MAX_SITES = 20;
export const MAX_SITES_CHARS = 2000;

/** A pairing's length when an agent that names sites gives no `--for`: 1 hour. */
export const ASK_FOR_MS = 60 * 60_000;

/** The grant page's length menu: 15 minutes, 1 hour, 8 hours, 1 day and 7 days (the agent's own length is added). */
export const LENGTHS: readonly number[] = [15 * 60_000, 60 * 60_000, 8 * 60 * 60_000, 24 * 60 * 60_000, 7 * 86_400_000];

/** A site list Tabrika refuses: its message is said to the agent alone, as one line. */
export class GrantError extends Error {}

/** Suffixes under which strangers hold sites: a pairing names the exact site under them, never the suffix. A short
 * list of the common ones, not the public suffix list (third-party data). */
const SHARED_SUFFIXES = new Set([
  'amazonaws.com',
  'appspot.com',
  'azurewebsites.net',
  'blogspot.com',
  'cloudfront.net',
  'firebaseapp.com',
  'fly.dev',
  'github.io',
  'gitlab.io',
  'glitch.me',
  'googleusercontent.com',
  'herokuapp.com',
  'myshopify.com',
  'netlify.app',
  'ngrok-free.app',
  'ngrok.io',
  'now.sh',
  'onrender.com',
  'pages.dev',
  'repl.co',
  'surge.sh',
  'vercel.app',
  'web.app',
  'workers.dev',
]);
/** AWS's own labels under amazonaws.com: a region (`us-east-1`), S3's (`s3`, `s3-website`, `s3-us-west-2`) and those of
 * its other service hosts (`execute-api`, `elb`, `compute-1`, ...). A name there made of these labels alone is AWS's,
 * under which strangers hold buckets, APIs and machines; so is every name one label under amazonaws.com. */
const AWS_LABEL =
  /^(?:[a-z]{2}(?:-gov|-iso[a-z]?)?-[a-z]+-\d+|s3(?:-[a-z0-9-]+)?|execute-api|elb|compute(?:-\d+)?|dualstack|lambda-url|vpce)$/;
/** Names whose DNS answers with any address a name spells (`127.0.0.1.nip.io`), this computer's and private ones
 * included: never a site, nor anything under them. */
const ANY_ADDRESS = ['nip.io', 'sslip.io', 'xip.io', 'localtest.me', 'lvh.me'];
/** A two-letter country code under one of these, such as `co.uk` or `or.mu`. */
const COUNTRY_SUFFIX = /^(co|com|org|net|ac|gov|edu|or|ne|me|ltd|plc)\.[a-z]{2}$/;
/** A DNS label as Chrome's rules take it: letters, digits and hyphens, an international name in its `xn--` form. */
const LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const PUBLIC_ONLY = 'Tabrika holds agents to public site names';

/** A site, cleaned: lower case, the host of a pasted web address, no trailing dot, an international name in its `xn--`
 * form (the URL parser's, as Chrome's rules take it); or why it cannot be asked, as the line the agent reads. */
export function cleanSite(value: string): { host: string } | { refused: string } {
  const text = value.trim();
  const refused = (why: string) => ({ refused: `tabrika: ${text} cannot be asked: ${why}` });
  if (text.includes('*')) return refused('a * names no one site; name each site this task needs');
  const pasted = /^[a-z][a-z0-9+.-]*:\/\//i.test(text);
  if (pasted && !/^https?:\/\//i.test(text))
    return refused('it is not a web address; give a host such as crm.example.com');
  let host: string;
  try {
    host = new URL(pasted ? text : `http://${text}`).hostname;
  } catch {
    return refused('it is not a site name; give a host such as crm.example.com');
  }
  host = host.replace(/\.$/, '');
  if (host.startsWith('[') || /^\d{1,3}(\.\d{1,3}){3}$/.test(host))
    return refused(`it is an IP address; ${PUBLIC_ONLY}`);
  if (host === 'localhost' || host.endsWith('.localhost')) return refused(`it is this computer; ${PUBLIC_ONLY}`);
  if (host.endsWith('.local') || host.endsWith('.internal'))
    return refused(`it is a local network name; ${PUBLIC_ONLY}`);
  const labels = host.split('.');
  if (labels.length < 2) return refused(`it has no dot; ${PUBLIC_ONLY}`);
  if (host.length > 253 || !labels.every((label) => LABEL.test(label)) || /^\d+$/.test(labels.at(-1) ?? '')) {
    return refused('it is not a site name; give a host such as crm.example.com');
  }
  if (ANY_ADDRESS.some((name) => covers(name, host))) {
    return refused(`it can point at this computer or a private network address; ${PUBLIC_ONLY}`);
  }
  if (SHARED_SUFFIXES.has(host) || COUNTRY_SUFFIX.test(host) || awsOwn(host)) {
    return refused(`strangers hold sites under it; ask the exact site, such as app.${host}`);
  }
  return { host };
}

/** Whether `host` is one of AWS's own names under amazonaws.com (`AWS_LABEL`). */
function awsOwn(host: string): boolean {
  if (!host.endsWith('.amazonaws.com')) return false;
  const labels = host.slice(0, -'.amazonaws.com'.length).split('.');
  return labels.length === 1 || labels.every((label) => AWS_LABEL.test(label));
}

/** Whether `host` is `site` or one of its subdomains, label by label (`crm.example.com` covers `app.crm.example.com`,
 * never `notcrm.example.com`). */
export const covers = (site: string, host: string): boolean => host === site || host.endsWith(`.${site}`);

/** Sorted by host, in code point order: the order sites are held, sent and printed in. */
const byHost = (a: Site, b: Site): number => (a.host < b.host ? -1 : a.host > b.host ? 1 : 0);

/** The list's own rules: no site under another, at most MAX_SITES, at most MAX_SITES_CHARS in all. */
function checkList(sites: readonly Site[]): void {
  for (const outer of sites) {
    const under = sites.find((inner) => inner !== outer && covers(outer.host, inner.host));
    if (under !== undefined) {
      throw new GrantError(
        `tabrika: ${under.host} cannot be asked: it is under ${outer.host}, also asked; ask only the one you need`,
      );
    }
  }
  const chars = sites.reduce((sum, { host }) => sum + host.length, 0);
  if (sites.length > MAX_SITES || chars > MAX_SITES_CHARS) {
    throw new GrantError(`tabrika: at most ${MAX_SITES} sites; ask for the ones this task needs`);
  }
}

/** The sites of `--read` and `--write` (each value a comma list), cleaned and sorted by host; a host in both is Write.
 * Each change it makes goes to `notes` as the line the CLI prints. Throws a GrantError for a site it cannot ask. */
export function parseSites(read: readonly string[], write: readonly string[], notes: string[] = []): Site[] {
  const asked = new Map<string, boolean>();
  const take = (values: readonly string[], writes: boolean) => {
    for (const value of values.flatMap((each) => each.split(','))) {
      const text = value.trim();
      if (text === '') continue;
      const clean = cleanSite(text);
      if ('refused' in clean) throw new GrantError(clean.refused);
      if (clean.host !== text) notes.push(`tabrika: took ${clean.host} from ${text}`);
      if (writes && asked.get(clean.host) === false) {
        notes.push(`tabrika: ${clean.host} is in --read and --write; asking Write`);
      }
      asked.set(clean.host, writes || asked.get(clean.host) === true);
    }
  };
  take(read, false);
  take(write, true);
  const sites = [...asked].map(([host, writes]) => ({ host, write: writes })).sort(byHost);
  checkList(sites);
  return sites;
}

/** The sites an ask holds (`POST /pair`'s `sites`, a stored pairing's): each in its clean form only, sorted by host,
 * under the list's rules. Throws a GrantError naming what is wrong. */
export function takeSites(value: unknown): Site[] {
  if (!Array.isArray(value) || value.length === 0) throw new GrantError('tabrika: sites is a list of {host, write}');
  const sites: Site[] = [];
  for (const each of value as unknown[]) {
    const { host, write } = (typeof each === 'object' && each !== null ? each : {}) as Record<string, unknown>;
    if (typeof host !== 'string' || typeof write !== 'boolean') {
      throw new GrantError('tabrika: sites is a list of {host, write}');
    }
    const clean = cleanSite(host);
    if ('refused' in clean) throw new GrantError(clean.refused);
    if (clean.host !== host)
      throw new GrantError(`tabrika: ${host} is not a site as Tabrika writes it (${clean.host})`);
    if (sites.some((site) => site.host === host)) throw new GrantError(`tabrika: ${host} is named twice`);
    sites.push({ host, write });
  }
  sites.sort(byHost);
  checkList(sites);
  return sites;
}

/** A remote link's sites part: `w:<host>` or `r:<host>` for each site, sorted by host, joined by commas. */
export const sitesText = (sites: readonly Site[]): string =>
  [...sites]
    .sort(byHost)
    .map(({ host, write }) => `${write ? 'w' : 'r'}:${host}`)
    .join(',');

/** The sites of a remote link's sites part, which must stand exactly as `sitesText` writes it; throws a GrantError. */
export function sitesFromText(text: string): Site[] {
  const sites = takeSites(
    text.split(',').map((part) => {
      const [, access, host] = /^([rw]):(.+)$/.exec(part) ?? [];
      if (access === undefined || host === undefined) throw new GrantError("tabrika: the link's sites cannot be read");
      return { host, write: access === 'w' };
    }),
  );
  if (sitesText(sites) !== text) throw new GrantError("tabrika: the link's sites are not as Tabrika writes them");
  return sites;
}

/** The lengths the grant page offers for an ask: the menu, and the agent's own length. */
export const menuLengths = (askedForMs: number): number[] =>
  [...new Set([...LENGTHS, askedForMs])].sort((a, b) => a - b);

/** Why the relay does not take the grant page's answer to an ask, or undefined when it does: every kept site was
 * asked, Write only where asked, at least one kept, and the length is on the menu. */
export function checkAnswer(ask: { sites: readonly Site[]; forMs: number }, answer: unknown): string | undefined {
  const { sites, forMs } = (typeof answer === 'object' && answer !== null ? answer : {}) as Record<string, unknown>;
  if (!Array.isArray(sites) || sites.length === 0) return 'no site kept';
  for (const kept of sites as unknown[]) {
    const { host, write } = (typeof kept === 'object' && kept !== null ? kept : {}) as Record<string, unknown>;
    const asked = ask.sites.find((site) => site.host === host);
    if (typeof host !== 'string' || asked === undefined) return `a site that was not asked: ${String(host)}`;
    if (typeof write !== 'boolean') return `a site that was not asked: ${host}`;
    if (write && !asked.write) return `Write on a site asked Read: ${host}`;
  }
  if (typeof forMs !== 'number' || !menuLengths(ask.forMs).includes(forMs)) return 'a length not on the menu';
  return undefined;
}

/** The grant the relay keeps from an answer `checkAnswer` took: each kept site once, sorted by host. */
export function keptGrant(answer: PairGrant): PairGrant {
  const kept = new Map<string, boolean>();
  for (const { host, write } of answer.sites) kept.set(host, write || kept.get(host) === true);
  return { sites: [...kept].map(([host, write]) => ({ host, write })).sort(byHost), forMs: answer.forMs };
}

/** The sites in words: "crm.example.com (read), mail.example.com (write)". */
export const sitesWords = (sites: readonly Site[]): string =>
  sites.map(({ host, write }) => `${host} (${write ? 'write' : 'read'})`).join(', ');

/** What `tabrika pair` and `tabrika status` print of a pairing's grant, its end in this computer's zone (or the one
 * `offsetMinutes` east of UTC): "Allowed until 2026-12-18 10:45 +04:00: crm.example.com (read)". */
export function grantText(sites: readonly Site[], until: string, offsetMinutes?: number): string {
  const end = Date.parse(until);
  const offset = offsetMinutes ?? -new Date(end).getTimezoneOffset();
  const local = new Date(end + offset * 60_000).toISOString(); // UTC fields shifted to the zone
  const sign = offset < 0 ? '-' : '+';
  const zone = `${sign}${String(Math.floor(Math.abs(offset) / 60)).padStart(2, '0')}:${String(Math.abs(offset) % 60).padStart(2, '0')}`;
  return `Allowed until ${local.slice(0, 10)} ${local.slice(11, 16)} ${zone}: ${sitesWords(sites)}`;
}

// ---------------------------------------------------------------------------------------------------------------------
// What a scoped pairing's agent may run

/** The methods a scoped pairing's agent may send (0.14.0): every method the relay runs for an agent with its token
 * (policy.ts), so that a pairing does on its sites what a local agent does, but a trace (`Tracing.*`): one taken from a
 * tab records the browser's other tabs. The cookie and storage methods hold to cookies.ts's rules (0.16.0); the
 * permission methods are refused by name to every agent. A method Chrome adds later is refused until the relay's own
 * list names it. */
export const SCOPED_METHODS: ReadonlySet<string> = new Set(
  [...ALLOWED_METHODS].filter((method) => !method.startsWith('Tracing.')),
);

/** What the relay answers `{}` for and never runs, for every agent (policy.ts), a scoped pairing's included: they would
 * bring the browser forward, change its windows, or change where it saves files (a pairing's downloads go where the
 * person's go). The rest of what it drops for every agent (closing or crashing the browser) a scoped pairing is
 * refused by name. */
export const SCOPED_DROPS: ReadonlySet<string> = new Set([
  'Page.bringToFront',
  'Browser.setWindowBounds',
  'Browser.setContentsSize',
  'Target.activateTarget',
  'Page.setDownloadBehavior',
  'Browser.setDownloadBehavior',
]);

/** A scoped pairing as its commands are checked: its agent and sites; the address of each request its tabs made, by
 * request id, as the relay heard it; the execution contexts and world names it may name (`Worlds`); why its answer to a
 * paused request is refused in this session (fetch-guard.ts); whether a stream handle is one the relay gave it in
 * this session (`Page.printToPDF`); its upload folder, where the files it sent are (files.ts); and why a cookie or
 * storage command is refused (cookies.ts), absent for a pairing made before 0.16.0, which is refused them all. */
export interface ScopedGrant {
  agent: string;
  sites: readonly Site[];
  uploads?: string;
  requestUrl?: (requestId: string) => string | undefined;
  context?: (context: unknown) => boolean;
  worldName?: (name: string) => boolean;
  fetch?: (method: string, params: Record<string, unknown>) => string | undefined;
  stream?: (handle: unknown) => boolean;
  siteData?: (method: string, params: Record<string, unknown>) => string | undefined;
}

const listOf = (sites: readonly Site[]): string => sites.map(({ host }) => host).join(', ');

/** The host a web address names, read with the URL parser as the browser reads it; undefined when it has none. */
function hostOf(url: string): string | undefined {
  try {
    return new URL(url).hostname.replace(/\.$/, '') || undefined;
  } catch {
    return undefined;
  }
}

const isKept = (sites: readonly Site[], host: string | undefined): boolean =>
  host !== undefined && sites.some((site) => covers(site.host, host.toLowerCase()));

/** Why a scoped pairing may not open this address, or undefined: `about:blank`, or an `http:` or `https:` address whose
 * host is a kept site. */
export function openRefusal(grant: ScopedGrant, url: unknown): string | undefined {
  if (url === undefined || url === '' || url === 'about:blank') return undefined;
  let parsed: URL | undefined;
  try {
    parsed = new URL(String(url));
  } catch {
    parsed = undefined;
  }
  const web = parsed !== undefined && (parsed.protocol === 'http:' || parsed.protocol === 'https:');
  const host = web ? parsed?.hostname.replace(/\.$/, '') : undefined;
  if (web && isKept(grant.sites, host)) return undefined;
  const named = web ? host : (parsed?.protocol ?? 'that address');
  return `tabrika: ${grant.agent} may not open ${named}: its sites are ${listOf(grant.sites)}; ask the person for a new pairing that names it`;
}

/** The fields that name an execution context. */
const CONTEXT_FIELDS = ['contextId', 'executionContextId', 'uniqueContextId'] as const;

/** What a tab outside the pairing's sites still takes: a navigation (to a kept site or about:blank, `openRefusal`), a
 * reload (refused there, as opening the page again) and a close. */
const OFF_SITE_METHODS = new Set(['Page.navigate', 'Page.reload', 'Target.closeTarget']);

/** CDP's modifier bits: Ctrl and Meta (Command), and Shift. */
const CTRL_OR_META = 2 | 4;
const SHIFT = 8;
/** The keys that copy, cut or paste with Ctrl or Meta held, by `key` or `code`, and by Windows virtual key code (the
 * one Chrome's editing shortcuts read): C 67, V 86, X 88; Insert 45 and Delete 46. */
const CLIPBOARD_LETTERS = /^(?:[cvx]|Key[CVX])$/i;
const CLIPBOARD_CODES = new Set([67, 86, 88]);

/** Whether a key event reads or writes the person's clipboard: Ctrl or Meta with C, V or X; Shift or Ctrl with Insert
 * (paste and copy on Windows and Linux); Shift with Delete (cut there); the Copy, Cut and Paste keys. */
function clipboardKey(params: Record<string, unknown>): boolean {
  const modifiers = typeof params.modifiers === 'number' ? params.modifiers : 0;
  const names = [params.key, params.code].filter((name): name is string => typeof name === 'string');
  const code = params.windowsVirtualKeyCode;
  if (names.some((name) => /^(?:Copy|Cut|Paste)$/.test(name))) return true;
  if ((modifiers & CTRL_OR_META) !== 0) {
    if (names.some((name) => CLIPBOARD_LETTERS.test(name))) return true;
    if (typeof code === 'number' && CLIPBOARD_CODES.has(code)) return true;
  }
  const insert = names.includes('Insert') || code === 45;
  const del = names.includes('Delete') || code === 46;
  return (insert && (modifiers & (SHIFT | CTRL_OR_META)) !== 0) || (del && (modifiers & SHIFT) !== 0);
}

/** Why a scoped pairing's agent may not run this command, or undefined. `tabHost`: the host of the tab it goes to, or of
 * the frame or worker the relay kept for it there (children.ts), when it goes to one (empty for about:blank, the scheme
 * for an address that is not a web one). Applied after the relay's own checks (policy.ts), which every agent has. */
export function checkCommand(
  grant: ScopedGrant,
  method: string,
  params: Record<string, unknown>,
  tabHost?: string,
): string | undefined {
  const { agent } = grant;
  const notHere = (what: string) => `tabrika: ${agent} may not use ${what} in a pairing scoped to sites`;
  if (method.startsWith('Tracing.'))
    return `${notHere(method)}: a trace taken from a tab records the browser's other tabs`;
  if (!SCOPED_METHODS.has(method)) return `${notHere(method)}; it is not available in a scoped pairing`;
  // A tab whose page is outside the sites (a redirect, a link the page followed) takes nothing but a way out.
  if (tabHost !== undefined && tabHost !== '' && !isKept(grant.sites, tabHost) && !OFF_SITE_METHODS.has(method)) {
    return `tabrika: ${agent} may not use ${method} in a tab outside its sites (${tabHost}): its sites are ${listOf(grant.sites)}; navigate the tab to one of them, or close it`;
  }
  if (SITE_DATA_METHODS.has(method)) {
    return grant.siteData === undefined ? beforeSiteData(method) : grant.siteData(method, params);
  }
  switch (method) {
    case 'Page.navigate':
      return openRefusal(grant, params.url);
    case 'Page.reload':
      return tabHost === undefined || tabHost === '' || isKept(grant.sites, tabHost)
        ? undefined
        : `tabrika: ${agent} may not open ${tabHost}: its sites are ${listOf(grant.sites)}; ask the person for a new pairing that names it`;
    case 'Target.createTarget': {
      const extra = ['browserContextId', 'newWindow', 'forTab'].find(
        (field) => params[field] !== undefined && params[field] !== false,
      );
      if (extra !== undefined) return `${notHere(`Target.createTarget with ${extra}`)}: it opens its own tabs only`;
      return openRefusal(grant, params.url);
    }
    case 'Target.attachToTarget':
    case 'Target.setAutoAttach':
      return params.flatten === true ? undefined : `${notHere(`${method} without flatten: true`)}`;
    case 'Network.setBypassServiceWorker':
      return params.bypass === true ? undefined : `${notHere('Network.setBypassServiceWorker with bypass off')}`;
    case 'Network.getResponseBody': {
      const url = typeof params.requestId === 'string' ? grant.requestUrl?.(params.requestId) : undefined;
      const host = url === undefined ? undefined : hostOf(url);
      return isKept(grant.sites, host)
        ? undefined
        : `tabrika: ${agent} may not use Network.getResponseBody on ${host ?? 'that request'}: its sites are ${listOf(grant.sites)}`;
    }
    case 'Input.dispatchKeyEvent':
      if (!CLIPBOARD_CLOSED) break;
      if (params.commands !== undefined && !(Array.isArray(params.commands) && params.commands.length === 0))
        return `${notHere('Input.dispatchKeyEvent with commands')}: a paste reads the person's clipboard`;
      if (clipboardKey(params))
        return `${notHere('Input.dispatchKeyEvent with a copy, cut or paste key')}: it reaches the person's clipboard; type the text with Input.insertText`;
      break;
    case 'Page.createIsolatedWorld':
      if (params.grantUniversalAccess === true) return `${notHere('Page.createIsolatedWorld with universal access')}`;
      break;
    case 'DOM.setFileInputFiles':
      return grant.uploads !== undefined && onlySentFiles(grant.uploads, params.files)
        ? undefined
        : `tabrika: ${agent} uploads only files it sent: run tabrika upload, which sends them`;
    case 'Network.setExtraHTTPHeaders':
      if (hasMethodOverride(params.headers))
        return `${notHere('Network.setExtraHTTPHeaders with a method-override header')}: it would change what a request does`;
      break;
    case 'Fetch.continueRequest':
    case 'Fetch.continueResponse':
    case 'Fetch.continueWithAuth':
    case 'Fetch.failRequest':
    case 'Fetch.fulfillRequest':
      return grant.fetch === undefined
        ? `tabrika: ${agent} may use ${method} only on a request Tabrika showed it in this tab`
        : grant.fetch(method, params);
    case 'IO.read':
    case 'IO.close':
      return grant.stream?.(params.handle) === true
        ? undefined
        : `tabrika: ${agent} may use ${method} only on a stream Tabrika gave it in this tab (Page.printToPDF with transferMode ReturnAsStream)`;
    case 'Runtime.addBinding':
      if (typeof params.executionContextName === 'string' && !(grant.worldName?.(params.executionContextName) ?? false))
        return `${notHere('Runtime.addBinding in a world it did not make')}`;
      break;
  }
  for (const field of CONTEXT_FIELDS) {
    if (params[field] !== undefined && !(grant.context?.(params[field]) ?? false)) {
      return `${notHere(`${method} in that execution context`)}: only a page's main world or a world it made`;
    }
  }
  return undefined;
}

/** The Network events a scoped pairing's agent hears; every other Network event never reaches it. */
const SCOPED_NETWORK_EVENTS = new Set([
  'Network.requestWillBeSent',
  'Network.requestWillBeSentExtraInfo',
  'Network.responseReceived',
  'Network.responseReceivedExtraInfo',
  'Network.loadingFinished',
  'Network.loadingFailed',
  'Network.webSocketWillSendHandshakeRequest',
  'Network.webSocketHandshakeResponseReceived',
]);
const SIGN_IN_HEADER = /^(cookie|cookie2|authorization|proxy-authorization|set-cookie|set-cookie2)$/i;
const SIGN_IN_FIELD = /^(associatedCookies|blockedCookies|exemptedCookies|headersText|requestHeadersText)$/;

type Json = Record<string, unknown>;
const isObject = (value: unknown): value is Json =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** Headers, as an object or a list of {name, value}, without the sign-in ones. */
function withoutSignIn(headers: unknown): unknown {
  if (Array.isArray(headers)) {
    return headers.filter(
      (each) => !(isObject(each) && typeof each.name === 'string' && SIGN_IN_HEADER.test(each.name)),
    );
  }
  if (isObject(headers))
    return Object.fromEntries(Object.entries(headers).filter(([name]) => !SIGN_IN_HEADER.test(name)));
  return headers;
}

/** How deep `redacted` reads an event: an object or a list deeper is dropped, never passed on unread. */
const MAX_DEPTH = 6;

/** A value without its sign-in headers and cookie fields, down to MAX_DEPTH; an object or list below that is dropped
 * (undefined), a plain value kept (its name was read one level up). */
function redacted(value: unknown, depth = 0): unknown {
  const container = Array.isArray(value) || isObject(value);
  if (depth > MAX_DEPTH) return container ? undefined : value;
  if (Array.isArray(value)) return value.map((each) => redacted(each, depth + 1));
  if (!isObject(value)) return value;
  const out: Json = {};
  for (const [key, field] of Object.entries(value)) {
    if (SIGN_IN_FIELD.test(key)) continue;
    const kept = /^(headers|requestHeaders|responseHeaders)$/.test(key)
      ? withoutSignIn(field)
      : redacted(field, depth + 1);
    if (kept !== undefined) out[key] = kept;
  }
  return out;
}

/** An event as a scoped pairing's agent hears it: a listed Network event, or a Fetch pause its Fetch map showed it
 * (fetch-guard.ts), without its sign-in headers (`cookie`, `authorization`, `proxy-authorization`, `set-cookie`, any
 * case) and cookie fields; undefined for any other Network or Fetch event; any other event as it is. */
export function redactEvent<E extends { method: string; params?: unknown }>(event: E): E | undefined {
  const pause = event.method === 'Fetch.requestPaused' || event.method === 'Fetch.authRequired';
  if (!pause && event.method.startsWith('Fetch.')) return undefined;
  if (!pause && !event.method.startsWith('Network.')) return event;
  if (!pause && !SCOPED_NETWORK_EVENTS.has(event.method)) return undefined;
  return { ...event, params: redacted(event.params) };
}

/** The execution contexts a scoped pairing's agent may name: each page's main world, and the worlds it made itself
 * (`Page.createIsolatedWorld`, a script's `worldName`); never another extension's world, nor a password manager's.
 * Kept by the session the contexts belong to. */
export class Worlds {
  private readonly names = new Set<string>();
  private readonly allowed = new Map<string, Set<unknown>>();

  /** The agent asked for a world of this name. */
  made(name: unknown): void {
    if (typeof name === 'string' && name !== '') this.names.add(name);
  }

  /** The agent made this context (Page.createIsolatedWorld's answer). */
  madeContext(session: string, id: unknown): void {
    if (typeof id === 'number') this.of(session).add(id);
  }

  /** Whether a command in this session may name this context (an id, or a unique id). */
  allows(session: string, context: unknown): boolean {
    return this.allowed.get(session)?.has(context) === true;
  }

  /** Whether the agent made a world of this name. */
  hasName(name: string): boolean {
    return this.names.has(name);
  }

  /** Whether an event of this session reaches the agent: a new context only when it is a main world or one the agent
   * made (it is then kept); another Runtime event only for a context it may name. */
  event(session: string, method: string, params: unknown): boolean {
    if (!method.startsWith('Runtime.') || !isObject(params)) return true;
    if (method === 'Runtime.executionContextsCleared') {
      this.allowed.delete(session);
      return true;
    }
    if (method === 'Runtime.executionContextCreated') {
      const context = isObject(params.context) ? params.context : {};
      const aux = isObject(context.auxData) ? context.auxData : {};
      const origin = typeof context.origin === 'string' ? context.origin : '';
      // An extension's page in a frame is a main world too, of the extension's origin: never the agent's.
      const mine =
        !/^[a-z-]+-extension:/i.test(origin) &&
        (aux.isDefault === true ||
          this.of(session).has(context.id) ||
          (aux.type === 'isolated' && typeof context.name === 'string' && this.names.has(context.name)));
      if (!mine) return false;
      this.of(session).add(context.id);
      if (context.uniqueId !== undefined) this.of(session).add(context.uniqueId);
      return true;
    }
    const id =
      params.executionContextId ??
      (isObject(params.exceptionDetails) ? params.exceptionDetails.executionContextId : undefined);
    if (id === undefined) return true;
    const known = this.allows(session, id);
    if (method === 'Runtime.executionContextDestroyed') {
      this.allowed.get(session)?.delete(id);
      if (params.executionContextUniqueId !== undefined)
        this.allowed.get(session)?.delete(params.executionContextUniqueId);
    }
    return known;
  }

  private of(session: string): Set<unknown> {
    let set = this.allowed.get(session);
    if (set === undefined) {
      set = new Set();
      this.allowed.set(session, set);
    }
    return set;
  }
}
