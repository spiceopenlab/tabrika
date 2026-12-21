// A paired agent's network mocks (0.14.0): the Fetch domain on the sites the person kept on its card. The browser
// pauses each request the agent asked to intercept. The agent hears only those to one of its sites, from a tab, or a
// frame or worker the relay kept (children.ts, 0.17.0), on one of them; the relay itself lets every other one go on as
// it was, unseen, in the session it paused in. The agent's answers run only on a request it was shown there, never send
// it to another host or to Tabrika's own port, and on a Read site (or a Write site before the person allowed its first
// change) change no method, send no body and no method-override header, as the browser's own rules hold the page there.
import type { Site } from '../../extension/src/protocol.ts';
import type { Params } from './cdp.ts';
import { ownPortRefusal } from './site-names.ts';

/** How many paused requests an agent keeps, newest last: the oldest is forgotten past it. */
const KEPT_PAUSES = 2000;

/** The headers that ask a server to take a request as another method than its own, in any case. */
const METHOD_OVERRIDE = /^x-(?:http-method-override|http-method|method-override)$/i;

/** The methods a request to a Read site keeps, as the browser's rules give it (extension/src/grant-rules.ts). */
const READ_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

/** The agent's answers to a paused request: each runs only on a request it was shown. */
export const FETCH_ANSWERS: ReadonlySet<string> = new Set([
  'Fetch.continueRequest',
  'Fetch.continueResponse',
  'Fetch.continueWithAuth',
  'Fetch.failRequest',
  'Fetch.fulfillRequest',
]);

type Json = Record<string, unknown>;
const isObject = (value: unknown): value is Json =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** Each header's name and value, from headers as an object ({ name: value }) or a list ([{ name, value }]). */
function headerEntries(headers: unknown): [string, unknown][] {
  if (Array.isArray(headers)) {
    return headers.flatMap((each): [string, unknown][] =>
      isObject(each) && typeof each.name === 'string' ? [[each.name, each.value]] : [],
    );
  }
  return isObject(headers) ? Object.entries(headers) : [];
}

/** Whether headers, as an object or a list, name a method-override header (`X-HTTP-Method-Override`, `X-HTTP-Method`,
 * `X-Method-Override`, any case). */
export function hasMethodOverride(headers: unknown): boolean {
  return headerEntries(headers).some(([name]) => METHOD_OVERRIDE.test(name.trim()));
}

/** Why a change on a Write site waits (0.13.0): the person allows its first change there, on the card the page's first
 * change brings. Said of a Fetch change here, and of a cookie or site data change (cookies.ts). */
export const firstChangeWaits = (site: string): string =>
  `the person has not allowed its first change on ${site} yet; it asks them when the page first changes it`;

/** The host of an `http:` or `https:` address, as the browser reads it, in lower case; undefined for any other. */
function webHost(url: unknown): string | undefined {
  if (typeof url !== 'string') return undefined;
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return undefined;
    return parsed.hostname.replace(/\.$/, '') || undefined;
  } catch {
    return undefined;
  }
}

/** A Fetch event as the relay takes it: shown to the agent, kept from it, or kept from it and answered by the relay
 * with this command in the session it paused in. */
export type Heard = 'show' | 'hide' | { answer: { method: string; params: Params } };

/** A paused request the agent was shown: its host. */
interface Shown {
  readonly host: string;
}

export class FetchGuard {
  private readonly agent: string;
  /** The kept site a host is on (itself or one of its subdomains), if any. */
  private readonly siteOf: (host: string) => Site | undefined;
  /** Whether the person allowed the first change on this Write site (0.13.0). */
  private readonly writeAllowed: (site: string) => boolean;
  /** The relay's own port, to which no answer sends a request. */
  private readonly ownPort: number | undefined;
  /** The paused requests the agent may answer, each as `<session> <request id>`, oldest first. */
  private readonly shown = new Map<string, Shown>();

  constructor(
    agent: string,
    siteOf: (host: string) => Site | undefined,
    writeAllowed: (site: string) => boolean,
    ownPort?: number,
  ) {
    this.agent = agent;
    this.siteOf = siteOf;
    this.writeAllowed = writeAllowed;
    this.ownPort = ownPort;
  }

  /** What becomes of a Fetch event heard in `session`; undefined for an event that pauses nothing. A pause of a request
   * to a kept site, off Tabrika's own port, in a tab on a kept site (`tabKept`), is shown and its id kept. Any other is
   * kept from the agent and
   * answered: a request goes on as it was, a response as it came, and a sign-in ask gets the browser's own answer. */
  heard(session: string, method: string, params: Params, tabKept = true): Heard | undefined {
    if (method !== 'Fetch.requestPaused' && method !== 'Fetch.authRequired') return undefined;
    const { requestId } = params;
    if (typeof requestId !== 'string') return 'hide';
    const url = isObject(params.request) ? params.request.url : undefined;
    const host = webHost(url);
    const own = host !== undefined && ownPortRefusal(this.agent, new URL(String(url)), this.ownPort) !== undefined;
    if (tabKept && host !== undefined && !own && this.siteOf(host) !== undefined) {
      const key = `${session} ${requestId}`;
      this.shown.delete(key);
      this.shown.set(key, { host });
      for (const oldest of this.shown.keys()) {
        if (this.shown.size <= KEPT_PAUSES) break;
        this.shown.delete(oldest);
      }
      return 'show';
    }
    if (method === 'Fetch.authRequired') {
      return {
        answer: {
          method: 'Fetch.continueWithAuth',
          params: { requestId, authChallengeResponse: { response: 'Default' } },
        },
      };
    }
    // At the response stage once it holds the response's status or its error (CDP, Fetch.requestPaused). A response
    // that failed fails as it came: Fetch.failRequest takes the same error reasons.
    const { responseStatusCode, responseErrorReason } = params;
    if (responseErrorReason !== undefined && responseStatusCode === undefined) {
      return { answer: { method: 'Fetch.failRequest', params: { requestId, errorReason: responseErrorReason } } };
    }
    const stage = responseStatusCode === undefined ? 'Fetch.continueRequest' : 'Fetch.continueResponse';
    return { answer: { method: stage, params: { requestId } } };
  }

  /** Why the agent may not send this answer in `session`, or undefined. It answers a request it was shown there, keeps
   * it on its own host and off Tabrika's own port, and gives response headers as a list it can read; on a Read site, or
   * a Write site before the person allowed its first change, it keeps the request's method (GET, HEAD or OPTIONS),
   * sends no body and no method-override header. */
  refusal(session: string, method: string, params: Params): string | undefined {
    const { agent } = this;
    const shown = typeof params.requestId === 'string' ? this.shown.get(`${session} ${params.requestId}`) : undefined;
    if (shown === undefined) {
      return `tabrika: ${agent} may use ${method} only on a request Tabrika showed it in this tab: a Fetch.requestPaused or Fetch.authRequired on one of its sites`;
    }
    if (params.binaryResponseHeaders !== undefined) {
      return `tabrika: ${agent} may not use ${method} with binaryResponseHeaders in a pairing scoped to sites; give responseHeaders`;
    }
    if (method !== 'Fetch.continueRequest') return undefined;
    if (params.url !== undefined && webHost(params.url) !== shown.host) {
      return `tabrika: ${agent} may not send a request for ${shown.host} to another address: Fetch.continueRequest keeps it on ${shown.host}`;
    }
    const own = params.url === undefined ? undefined : ownPortRefusal(agent, new URL(String(params.url)), this.ownPort);
    if (own !== undefined) return own;
    const host = headerEntries(params.headers).find(([name]) => name.trim().toLowerCase() === 'host')?.[1];
    if (host !== undefined && webHost(`http://${String(host)}`) !== shown.host) {
      return `tabrika: ${agent} may not send a request for ${shown.host} with another Host header`;
    }
    const site = this.siteOf(shown.host);
    if (site?.write === true && this.writeAllowed(site.host)) return undefined;
    const why = site?.write === true ? firstChangeWaits(site.host) : `${site?.host ?? shown.host} is Read`;
    if (params.method !== undefined && !READ_METHODS.has(String(params.method))) {
      return `tabrika: ${agent} may not make a request for ${shown.host} a ${String(params.method)}: ${why}`;
    }
    if (params.postData !== undefined) return `tabrika: ${agent} may not send postData to ${shown.host}: ${why}`;
    if (hasMethodOverride(params.headers)) {
      return `tabrika: ${agent} may not send a method-override header to ${shown.host}: ${why}`;
    }
    return undefined;
  }

  /** The agent's answer in `session` ran: its request no longer waits (a request taken on to its response stage pauses
   * again). */
  answered(session: string, params: Params): void {
    if (typeof params.requestId === 'string') this.shown.delete(`${session} ${params.requestId}`);
  }
}
