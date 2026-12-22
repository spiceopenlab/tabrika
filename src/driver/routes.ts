// `network route` and `network unroute`: requests whose address a pattern names are answered by the driver (`--body`),
// made to fail (`--abort`) or let through, in agent-browser 0.45's words (test/driver/golden/a-route.txt). `*` and `**`
// stand for any text; a pattern with neither names a part of the address. The first route that fits a request answers
// it. The routes hold for all the agent's own tabs, their frames of another site included, until `unroute` or the
// session's end; one set in a tab of the person's holds there alone. The browser holds requests one way, so what signs the
// agent in to a site (sign-in.ts) is given here too, to the requests that are its site's own (who-asks.ts).
// Two differences from agent-browser, where its own route never takes effect: a pattern without `*` (it asks the browser
// for an address that is the pattern whole), and `--resource-type fetch` (the browser calls a page's fetch an XHR there).
import { flagValue, has } from './args.ts';
import type { Message } from './attached-tab.ts';
import { FOLLOWED, type Followed, Shared } from './followed.ts';
import { named } from './glob.ts';
import { refusedFlag } from './network.ts';
import { done, printed, refused } from './output.ts';
import type { SignIn } from './sign-in.ts';
import type { Command, Method, Tab } from './types.ts';
import { Askers, type Going, type Held, headerOf } from './who-asks.ts';

export interface Route {
  pattern: string;
  abort: boolean;
  /** What the request is answered with. */
  body: string | undefined;
  /** The site whose pages may read the answer from another one. */
  allowOrigin: string | undefined;
  /** The kinds of request it holds for, in lower case; undefined for all. */
  types: ReadonlySet<string> | undefined;
}

/** A pattern as the browser takes it: `*` for any text, a `?` of an address as itself. */
export function browserPattern(pattern: string): string {
  const literal = pattern.replace(/[\\?]/g, '\\$&').replace(/\*+/g, '*');
  return literal.includes('*') ? literal : `*${literal}*`;
}

/** Whether a pattern names an address. */
export function routes(pattern: string, url: string): boolean {
  if (!pattern.includes('*')) return url.includes(pattern);
  return named(url, pattern, true);
}

/** The kinds of request a list names; a page's fetch and its XMLHttpRequest are one kind to the browser here. */
export function typesOf(csv: string): ReadonlySet<string> {
  const types = new Set(csv.split(',').map((type) => type.trim().toLowerCase()));
  if (types.has('fetch') || types.has('xhr')) for (const type of ['fetch', 'xhr']) types.add(type);
  return types;
}

const isJson = (text: string): boolean => {
  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
};

/** The site a request comes from: the page's own, by the header that names it. */
function askerOf(headers: Readonly<Record<string, string>>): string | undefined {
  const from = headerOf(headers, 'origin') ?? headerOf(headers, 'referer');
  if (from === undefined || !URL.canParse(from)) return undefined;
  return new URL(from).origin;
}

/** What the browser is told of a request that a route fits, or none does; one that goes on does so with the headers
 * `signed` gives, if any. */
export function answerTo(held: Held, route: Route | undefined, signed?: { name: string; value: string }[]): Message {
  const { requestId, request } = held;
  if (route?.abort === true) return ['Fetch.failRequest', { requestId, errorReason: 'Failed' }];
  if (route?.body === undefined) return ['Fetch.continueRequest', { requestId, ...(signed && { headers: signed }) }];
  const headers = request?.headers ?? {};
  const { allowOrigin, body } = route;
  // `*` lets every site read it, as the header itself means it; agent-browser takes a site alone, and drops a `*`
  const open = allowOrigin === '*';
  const allowed = allowOrigin !== undefined && (open || askerOf(headers) === allowOrigin);
  const responseHeaders = [
    ...(isJson(body) ? [{ name: 'Content-Type', value: 'application/json' }] : []),
    ...(allowed ? [{ name: 'Access-Control-Allow-Origin', value: allowOrigin }] : []),
    ...(allowed && !open ? [{ name: 'Access-Control-Allow-Credentials', value: 'true' }] : []),
  ];
  const asks = headerOf(headers, 'access-control-request-method');
  if (allowed && request?.method === 'OPTIONS' && asks !== undefined) {
    // the browser asks first whether the page may: the answer itself has no body
    const names = headerOf(headers, 'access-control-request-headers');
    responseHeaders.push({ name: 'Access-Control-Allow-Methods', value: asks });
    if (names !== undefined) responseHeaders.push({ name: 'Access-Control-Allow-Headers', value: names });
    return ['Fetch.fulfillRequest', { requestId, responseCode: 204, responseHeaders, body: '' }];
  }
  return [
    'Fetch.fulfillRequest',
    { requestId, responseCode: 200, responseHeaders, body: Buffer.from(body).toString('base64') },
  ];
}

/** What becomes of the requests of the agent's own tabs, or of one tab of the person's. */
interface Rules {
  routes: Route[];
  signIn?: SignIn;
}

/** The session's routes, and what signs its pages in, as both have the browser hold the requests. One host serves one
 * agent's session, so the host's one `Routes` is the session's. */
export class Routes {
  private readonly rules = new Shared<Rules>(() => ({ routes: [] }));
  /** Who asks in each tab whose requests it answers. */
  private readonly askers = new WeakMap<Tab, Askers>();
  private readonly followed: Followed;

  constructor(followed: Followed = FOLLOWED) {
    this.followed = followed;
  }

  /** What has the browser hold the requests of a tab that a route names, or all of them while there is a sign-in to
   * give; a frame or a worker with a session of its own (`child`) gets no sign-in. */
  message(tab: Tab, child = false): Message {
    const { routes: list, signIn } = this.rules.of(tab);
    const patterns = list.map(({ pattern }) => ({ urlPattern: browserPattern(pattern) }));
    if (signIn !== undefined && !child) {
      return ['Fetch.enable', { patterns: [...patterns, { urlPattern: '*' }], handleAuthRequests: true }];
    }
    return patterns.length === 0 ? ['Fetch.disable', {}] : ['Fetch.enable', { patterns }];
  }

  /** The message above, when there is something to hold the requests for. */
  list(tab: Tab, child = false): Message[] {
    const message = this.message(tab, child);
    return message[0] === 'Fetch.enable' ? [message] : [];
  }

  /** What has the browser hold no request of a tab any more, when it does; those it holds then go on. */
  back(tab: Tab): Message[] {
    return this.list(tab).length === 0 ? [] : [['Fetch.disable', {}]];
  }

  /** Answers the requests of a tab's page that the browser holds. */
  follow(tab: Tab): void {
    this.askersOf(tab);
  }

  private askersOf(tab: Tab): Askers {
    const known = this.askers.get(tab);
    if (known !== undefined) return known;
    const askers = new Askers(tab);
    this.askers.set(tab, askers);
    tab.on((method, params, from) => {
      const send = (what: Method, how: Record<string, unknown>) =>
        tab.frames === undefined ? tab.send(what, how) : tab.frames.sendTo(from, what, how);
      const signIn = from === tab.sessionId ? this.rules.of(tab).signIn : undefined;
      if (method === 'Fetch.authRequired') {
        // a site the agent signs in to has had what it was to have: it is asked no more, and its page says so. Any
        // other, and a proxy, is the browser's own to answer, as if nothing were set
        const { requestId, request, authChallenge } = params as Held & { authChallenge?: { source?: string } };
        const ours = authChallenge?.source !== 'Proxy' && signIn?.isFor(String(request?.url ?? '')) === true;
        const authChallengeResponse = { response: ours ? 'CancelAuth' : 'Default' };
        send('Fetch.continueWithAuth', { requestId, authChallengeResponse }).catch(() => {});
        return;
      }
      if (method !== 'Fetch.requestPaused') return;
      const held = params as Held;
      const route = this.fitting(tab, held);
      const goesOn = (signed?: { name: string; value: string }[]) => {
        const [answer, told] = answerTo(held, route, signed);
        // a request the page gave up meanwhile takes no answer; one whose answer the browser refuses goes on
        send(answer, told).catch(() =>
          answer === 'Fetch.continueRequest' && signed === undefined
            ? undefined
            : send('Fetch.continueRequest', { requestId: held.requestId }).catch(() => {}),
        );
      };
      if (signIn === undefined || route?.abort === true || route?.body !== undefined) {
        goesOn();
        return;
      }
      askers
        .signs(held, (url) => signIn.isFor(url))
        .then(
          (signs) => goesOn(signs ? signIn.among(held.request?.headers ?? {}) : undefined),
          () => goesOn(),
        );
    });
    return askers;
  }

  async add(tab: Tab, route: Route): Promise<void> {
    const rules = this.rules.of(tab);
    rules.routes.push(route);
    try {
      await this.tell(tab);
    } catch (error) {
      rules.routes = rules.routes.filter((each) => each !== route);
      throw error;
    }
  }

  /** Drops the routes on a pattern, or all of them. */
  async drop(tab: Tab, pattern?: string): Promise<void> {
    const rules = this.rules.of(tab);
    rules.routes = pattern === undefined ? [] : rules.routes.filter((route) => route.pattern !== pattern);
    await this.tell(tab);
  }

  /** Sets what signs the tab's pages in, for the site it shows now and those the agent opens after; or that nothing
   * does. */
  async signIn(tab: Tab, signIn: SignIn | undefined): Promise<void> {
    const rules = this.rules.of(tab);
    const before = rules.signIn;
    if (signIn === undefined && before === undefined) return;
    const { url } = signIn === undefined ? { url: '' } : await tab.where();
    signIn?.opened(url);
    const use = (next: SignIn | undefined) => {
      if (next === undefined) delete rules.signIn;
      else rules.signIn = next;
    };
    use(signIn);
    try {
      await this.tell(tab);
      this.askersOf(tab).page(url);
    } catch (error) {
      use(before);
      throw error;
    }
  }

  /** The agent takes a tab somewhere, signed when that is on the site it signs in to: to an address it named (the first
   * says which site that is, when none was shown yet), to the page shown again or back to one it signed; to an address a
   * page's link named, when that page's site (`by`) is the one. Until the function it gives is called. */
  async going(tab: Tab, where: Going, by?: string): Promise<() => void> {
    const { signIn } = this.rules.of(tab);
    if (signIn === undefined || (by !== undefined && !signIn.isFor(by))) return () => {};
    if (by === undefined && typeof where === 'object') signIn.opened(where.to);
    return this.askersOf(tab).goes(where);
  }

  /** Tells the browser which requests to hold, in each tab that the rules of this one are for. */
  private async tell(tab: Tab): Promise<void> {
    await tab.watch?.();
    this.follow(tab);
    await this.followed.send(tab, (child) => this.message(tab, child));
  }

  private fitting(tab: Tab, { request, resourceType }: Held): Route | undefined {
    const type = String(resourceType ?? '').toLowerCase();
    return this.rules
      .of(tab)
      .routes.find(
        ({ pattern, types }) => routes(pattern, String(request?.url ?? '')) && (types === undefined || types.has(type)),
      );
  }
}

/** The routes of this host's session. */
export const ROUTES = new Routes();

const ROUTE_FLAGS = {
  '--abort': 'switch',
  '--body': 'value',
  '--allow-origin': 'value',
  '--resource-type': 'value',
} as const;
const ROUTE_USAGE = 'network route <url> [--abort|--body <json> [--allow-origin <origin>]] [--resource-type <csv>]';

/** `network route <pattern>`. */
export const routeCommand = (all: Routes = ROUTES): Command => ({
  flags: ROUTE_FLAGS,
  async run(call, session) {
    const [, pattern] = call.words;
    if (pattern === undefined) {
      return refused('Missing arguments for: network route', `Usage: agent-browser ${ROUTE_USAGE}`);
    }
    const wrong = refusedFlag(call, ROUTE_FLAGS, 'network route', ROUTE_USAGE);
    if (wrong !== undefined) return wrong;
    const [body, allowOrigin, types] = ['--body', '--allow-origin', '--resource-type'].map((flag) =>
      flagValue(call, flag),
    );
    if (allowOrigin !== undefined && body === undefined) {
      return refused(
        'Missing arguments for: network route --allow-origin',
        'Usage: agent-browser network route <url> --body <json> --allow-origin <origin>',
      );
    }
    await all.add(await session.tabs.current(), {
      pattern,
      abort: has(call, '--abort'),
      body,
      allowOrigin,
      types: types === undefined ? undefined : typesOf(types),
    });
    return { ...done(), data: { routed: pattern } };
  },
});

/** `network unroute [pattern]`. */
export const unrouteCommand = (all: Routes = ROUTES): Command => ({
  async run(call, session) {
    const wrong = refusedFlag(call, {}, 'network unroute', 'network unroute [url]');
    if (wrong !== undefined) return wrong;
    const [, pattern] = call.words;
    await all.drop(await session.tabs.current(), pattern);
    return { ...printed('✓ Done'), data: { unrouted: pattern ?? 'all' } };
  },
});
