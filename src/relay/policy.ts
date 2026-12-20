// What agents may do in the person's browser, whatever they ask. A guardrail against a confused or misled agent, not a
// security boundary: an agent that holds the token can still run JavaScript in any tab it sees (Runtime.evaluate). A
// paired agent gets the same list on the sites the person kept on its card, less what grant.ts names (traces, the
// clipboard keys); the checks there and in cookies.ts (cookies and site data, from 0.16.0), and the browser's own rules
// (the extension), hold it to those sites.
import { SITE_DATA_METHODS } from './cookies.ts';

/** Answered with an empty result and never run: they would bring the browser forward, change its windows, or change
 * where it saves files. */
const DROPPED = new Set([
  'Page.bringToFront',
  'Target.activateTarget',
  'Browser.close',
  'Browser.crash',
  'Browser.crashGpuProcess',
  'Browser.setContentsSize',
  'Browser.setWindowBounds',
  'Browser.setDownloadBehavior',
  'Page.setDownloadBehavior',
]);

/** Site permissions and the person's clipboard stay closed, as before 0.16.0, until it is picked how far they open:
 * the permission methods are refused by name to every agent (`BLOCKED`), and the copy, cut and paste keys to a paired
 * one (grant.ts). Opening them is a change of these two: per-site permissions on a pairing's kept sites with the
 * clipboard still closed, or both open. */
const PERMISSIONS = ['Browser.grantPermissions', 'Browser.setPermission', 'Browser.resetPermissions'];
export const CLIPBOARD_CLOSED: boolean = true;

/** Refused by name to every agent, paired or not: they turn off the browser's certificate checks, or change a site's
 * permissions (`PERMISSIONS`). */
const BLOCKED = new Set(['Security.setIgnoreCertificateErrors', ...PERMISSIONS]);

/** The only methods that run: the ones agent-browser sends for its commands, read from its program and from a debug run
 * of every command (agent-browser 0.45), plus the turn-off of each domain it turns on, and the cookie and storage
 * methods (cookies.ts, 0.16.0). A method agent-browser starts to send in a later version is refused by name until it is
 * added here. */
const ALLOWED = new Set([
  ...Object.entries({
    Accessibility: ['enable', 'disable', 'getFullAXTree'],
    Browser: ['getVersion', 'getWindowForTarget'],
    DOM: [
      'enable',
      'disable',
      'describeNode',
      'getBoxModel',
      'getContentQuads',
      'getFrameOwner',
      'getNodeForLocation',
      'resolveNode',
      'setFileInputFiles',
    ],
    Emulation: [
      'setDeviceMetricsOverride',
      'setEmulatedMedia',
      'setFocusEmulationEnabled',
      'setGeolocationOverride',
      'setLocaleOverride',
      'setTimezoneOverride',
      'setTouchEmulationEnabled',
      'setUserAgentOverride',
    ],
    Fetch: [
      'enable',
      'disable',
      'continueRequest',
      'continueResponse',
      'continueWithAuth',
      'failRequest',
      'fulfillRequest',
    ],
    IO: ['read', 'close'],
    Input: ['dispatchKeyEvent', 'dispatchMouseEvent', 'dispatchTouchEvent', 'insertText'],
    Network: [
      'enable',
      'disable',
      'emulateNetworkConditions',
      'getResponseBody',
      'setBypassServiceWorker',
      'setExtraHTTPHeaders',
    ],
    Page: [
      'enable',
      'disable',
      'addScriptToEvaluateOnNewDocument',
      'removeScriptToEvaluateOnNewDocument',
      'captureScreenshot',
      'createIsolatedWorld',
      'getFrameTree',
      'getLayoutMetrics',
      'handleJavaScriptDialog',
      'navigate',
      'printToPDF',
      'reload',
      'setDocumentContent',
      'setWebLifecycleState',
      'startScreencast',
      'stopScreencast',
      'screencastFrameAck',
    ],
    Runtime: [
      'enable',
      'disable',
      'addBinding',
      'callFunctionOn',
      'evaluate',
      'getProperties',
      'releaseObject',
      'releaseObjectGroup',
      'runIfWaitingForDebugger',
    ],
    Target: [
      'attachToTarget',
      'closeTarget',
      'createTarget',
      'detachFromTarget',
      'getTargetInfo',
      'getTargets',
      'setAutoAttach',
      'setDiscoverTargets',
    ],
    Tracing: ['start', 'end'],
    WebMCP: ['enable', 'disable', 'invokeTool', 'cancelInvocation'],
  }).flatMap(([domain, methods]) => methods.map((method) => `${domain}.${method}`)),
  ...SITE_DATA_METHODS,
]);

/** What runs and what is answered empty, for the checks that hold other lists to these (test/grant.test.ts). */
export const ALLOWED_METHODS: ReadonlySet<string> = ALLOWED;
export const DROPPED_METHODS: ReadonlySet<string> = DROPPED;

/** The Target methods an agent sends to one tab; every other Target or Browser method goes to the whole browser, which
 * the relay answers itself (agent.ts), and never reaches a tab's debugger. */
const TAB_TARGET = new Set(['Target.setAutoAttach', 'Target.getTargetInfo']);

/** run: on the allow list. drop: answered empty. blocked: the browser's certificate checks or a site's permissions.
 * unknown: anything else, refused by name. */
export type Verdict = 'run' | 'drop' | 'blocked' | 'unknown';

export function verdict(method: string, scope: 'browser' | 'tab' = 'browser'): Verdict {
  if (DROPPED.has(method)) return 'drop';
  if (BLOCKED.has(method)) return 'blocked';
  if (scope === 'tab' && /^(Target|Browser)\./.test(method) && !TAB_TARGET.has(method)) return 'unknown';
  return ALLOWED.has(method) ? 'run' : 'unknown';
}

const WEB = /^(https?:\/\/|about:blank$)/i;

/** For an agent limited to the web (the MCP server's): why the command is refused, or undefined. It opens and loads only
 * web addresses (never file:, so it reads no file of the Mac through the browser) and puts no file of the Mac in a form. */
export function webOnlyRefusal(method: string, params: Record<string, unknown>): string | undefined {
  if (method === 'DOM.setFileInputFiles') return `tabrika: ${method} is not for this agent: it works with the web only`;
  if (method !== 'Target.createTarget' && method !== 'Page.navigate') return undefined;
  const url = params.url;
  if (method === 'Target.createTarget' && (url === undefined || url === '')) return undefined;
  return typeof url === 'string' && WEB.test(url)
    ? undefined
    : 'tabrika: this agent opens web addresses only (http, https)';
}

/** An extension's own page, or a relay's pairing link (`/pair/…` on 127.0.0.1 or localhost, any port). */
/** A host that is this computer, as the browser reads it (`127.1` and `0x7f.1` come out as 127.x.x.x). */
const LOOPBACK = /^(127(\.\d{1,3}){3}|localhost|\[::1\]|0\.0\.0\.0)$/i;

/** For every agent: why the command is refused, or undefined. No agent opens an extension's page or a relay's pairing
 * link from its own commands. This only narrows what an agent tries: what keeps a pairing the person's is
 * the extension (it shows its consent page in no agent's or debugged tab) and the trusted click it waits for. */
export function pairingRefusal(method: string, params: Record<string, unknown>): string | undefined {
  if (method !== 'Target.createTarget' && method !== 'Page.navigate') return undefined;
  if (typeof params.url !== 'string') return undefined;
  let url: URL;
  try {
    url = new URL(params.url); // read as the browser reads it: tabs, newlines and short IPv4 forms normalised
  } catch {
    return undefined;
  }
  const refused =
    url.protocol === 'chrome-extension:' ||
    (/^https?:$/.test(url.protocol) && LOOPBACK.test(url.hostname) && /^\/pair(\/|$)/i.test(url.pathname));
  return refused ? 'tabrika: agents never open an extension page or a pairing link' : undefined;
}

/** An IPv4 address the browser reads as this computer's, a private network's or a link-local one: 0/8 (0.0.0.0 reaches
 * this computer), 127/8, 10/8, 172.16/12, 192.168/16, 169.254/16 and 100.64/10 (a carrier's or a private overlay
 * network's shared space). */
function localIpv4(parts: readonly number[]): boolean {
  const [a = -1, b = -1] = parts;
  return (
    a === 0 ||
    a === 127 ||
    a === 10 ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 169 && b === 254) ||
    (a === 100 && b >= 64 && b <= 127)
  );
}

/** Names only this computer or a local network answers to: these, and any name under one of `LOCAL_SUFFIXES`. */
const LOCAL_NAMES = new Set(['localhost', 'localhost.localdomain', 'home.arpa']);
const LOCAL_SUFFIXES = ['.localhost', '.local', '.lan', '.internal', '.home.arpa'];

/** The 8 groups of an IPv6 address as the URL parser writes it (`::1`, `fe80::1`, `::ffff:7f00:1`); undefined when it
 * is not one. */
function ipv6Groups(text: string): number[] | undefined {
  const halves = text.split('::');
  if (halves.length > 2) return undefined;
  const read = (half: string | undefined) => (half === undefined || half === '' ? [] : half.split(':'));
  const head = read(halves[0]);
  const tail = read(halves[1]);
  const missing = 8 - head.length - tail.length;
  if (halves.length === 1 ? missing !== 0 : missing < 1) return undefined;
  const groups = [...head, ...Array<string>(halves.length === 1 ? 0 : missing).fill('0'), ...tail];
  if (!groups.every((group) => /^[0-9a-f]{1,4}$/i.test(group))) return undefined;
  return groups.map((group) => Number.parseInt(group, 16));
}

/** Whether a host, as the URL parser gives it, names this computer, a private network or a link-local address:
 * `localhost`, `localhost.localdomain`, a name with no dot (`router`, `ip6-localhost`), a `.localhost`, `.local`,
 * `.lan`, `.internal` or `.home.arpa` name, an IPv4 address above, or the IPv6 loopback, unspecified, fc00::/7,
 * fe80::/10 and an IPv4 address mapped into IPv6. It reads the name only: a public name that resolves to a local address
 * is not caught. */
export function isLocalNetworkHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/\.$/, '');
  if (LOCAL_NAMES.has(host) || LOCAL_SUFFIXES.some((suffix) => host.endsWith(suffix))) return true;
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(host)) return localIpv4(host.split('.').map(Number));
  // a name with no dot is one of the local network's (the browser and the network complete it), never a public site
  if (!host.startsWith('[') || !host.endsWith(']')) return host !== '' && !host.includes('.');
  const groups = ipv6Groups(host.slice(1, -1));
  if (groups === undefined) return true; // an IPv6 form the parser would not write: never let it through
  const [first = 0] = groups;
  const allZero = (from: number, to: number) => groups.slice(from, to).every((group) => group === 0);
  if (allZero(0, 7) && (groups[7] === 0 || groups[7] === 1)) return true; // :: and ::1
  if ((first & 0xfe00) === 0xfc00 || (first & 0xffc0) === 0xfe80) return true;
  if (allZero(0, 5) && groups[5] === 0xffff) {
    const [high = 0, low = 0] = groups.slice(6);
    return localIpv4([high >> 8, high & 0xff, low >> 8, low & 0xff]);
  }
  return false;
}

/** For a paired agent: why the command is refused, or undefined. It opens no page on this computer, on a private
 * network or on a link-local address (the person's own and the office's web services, the relay's own pages), by
 * `Page.navigate` or `Target.createTarget`. A guard on the addresses the agent names, not a sandbox: a public name that
 * resolves to a local address, or a site that redirects to one, is not caught. An agent with the relay token is not
 * held to this. */
export function localNetworkRefusal(
  agent: string,
  method: string,
  params: Record<string, unknown>,
): string | undefined {
  if (method !== 'Target.createTarget' && method !== 'Page.navigate') return undefined;
  if (typeof params.url !== 'string' || params.url === '') return undefined;
  let url: URL;
  try {
    url = new URL(params.url); // read as the browser reads it: short IPv4 forms and hex come out as 127.0.0.1
  } catch {
    return undefined; // not an address the browser opens; the other checks refuse what it is
  }
  // a paired agent opens web addresses only: its sites (grant.ts, openRefusal) refuse every other scheme, in their own words
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return undefined;
  return isLocalNetworkHost(url.hostname)
    ? `tabrika: ${agent} may not open local or private network addresses`
    : undefined;
}

/** A path on another computer's shared folder: `\\host\share`, `//host/share`, and the `\\?\` and `\\.\` device forms. */
const SHARE_PATH = /^[\\/]{2}/;

/** Whether a URL or a path reaches a shared folder on another computer: `file://host/…` with a host that is not this
 * computer, or a `\\host\…` or `//host/…` path. */
function onAnotherComputer(value: unknown): boolean {
  if (typeof value !== 'string') return false;
  const text = value.trim();
  if (SHARE_PATH.test(text)) return true;
  if (!/^file:/i.test(text)) return false;
  try {
    const { hostname } = new URL(text);
    return hostname !== '' && hostname.toLowerCase() !== 'localhost';
  } catch {
    return true; // a file: URL the browser might read in its own way
  }
}

/** For every agent, on every system: why the command is refused, or undefined. No agent opens, uploads from or
 * downloads to a shared folder on another computer: Windows sends the person's sign-in (NTLM) to any host such a path
 * names, and a Mac gains nothing from them either. */
export function shareRefusal(method: string, params: Record<string, unknown>): string | undefined {
  const values =
    method === 'Target.createTarget' || method === 'Page.navigate'
      ? [params.url]
      : method === 'DOM.setFileInputFiles'
        ? Array.isArray(params.files)
          ? params.files
          : []
        : method === 'Browser.setDownloadBehavior' || method === 'Page.setDownloadBehavior'
          ? [params.downloadPath]
          : [];
  return values.some(onAnotherComputer) ? 'tabrika: a shared folder on another computer is not allowed' : undefined;
}

const COOKIE_HEADER = /^(cookie|cookie2|set-cookie|set-cookie2)$/i;
const COOKIE_LINE = /^(cookie|cookie2|set-cookie|set-cookie2)\s*:[^\r\n]*(\r?\n)?/gim;
type Json = Record<string, unknown>;
const isObject = (value: unknown): value is Json =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** Headers as an object ({ name: value }) or as a list ([{ name, value }]), without the cookie ones. */
function withoutCookieHeaders(headers: unknown): unknown {
  if (Array.isArray(headers))
    return headers.filter(
      (header) => !(isObject(header) && typeof header.name === 'string' && COOKIE_HEADER.test(header.name)),
    );
  if (isObject(headers))
    return Object.fromEntries(Object.entries(headers).filter(([name]) => !COOKIE_HEADER.test(name)));
  return headers;
}

/** A command's parameters without a cookie header it would send or store: a cookie changes only through the cookie
 * methods, under their rules (cookies.ts), never in a header that goes to every request of a tab or in a mock. */
export function commandWithoutCookies(method: string, params: Json): Json {
  if (method === 'Network.setExtraHTTPHeaders') return { ...params, headers: withoutCookieHeaders(params.headers) };
  if (method === 'Fetch.continueRequest' && params.headers !== undefined)
    return { ...params, headers: withoutCookieHeaders(params.headers) };
  if (
    (method === 'Fetch.fulfillRequest' || method === 'Fetch.continueResponse') &&
    params.responseHeaders !== undefined
  )
    return { ...params, responseHeaders: withoutCookieHeaders(params.responseHeaders) };
  return params;
}

/** An event's parameters without the person's cookies, HttpOnly ones included, that Chrome puts in network events. */
export function eventWithoutCookies(method: string, params: Json): Json {
  if (!method.startsWith('Network.') && !method.startsWith('Fetch.')) return params;
  const clean = (value: unknown, depth: number): unknown => {
    if (depth > 3 || !isObject(value)) return value;
    const out: Json = {};
    for (const [key, field] of Object.entries(value)) {
      if (/^(associatedCookies|blockedCookies|exemptedCookies|cookiePartitionKey)$/.test(key)) continue;
      if (/^(headers|requestHeaders|responseHeaders)$/.test(key)) out[key] = withoutCookieHeaders(field);
      else if (/^(headersText|requestHeadersText)$/.test(key) && typeof field === 'string')
        out[key] = field.replace(COOKIE_LINE, '');
      else out[key] = clean(field, depth + 1);
    }
    return out;
  };
  return clean(params, 0) as Json;
}
