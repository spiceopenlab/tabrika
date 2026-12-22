// What signs the agent's pages in to a site over HTTP: a name and a password (`set credentials`), or the headers of
// `set headers` that sign one in (`Authorization`, a cookie, a key or a token). agent-browser sends them with whatever
// a page asks of any site; here they go to the one site the agent set them for: the one the tab showed then, or, when
// it showed none yet, the first the agent opens after. A site it goes on to is not sent what is another's. And they go
// only with what that site's own page asks, or the agent itself (who-asks.ts): a page of another site that asks it for
// something gets its answer as a stranger does.
//
// A name and a password go as the `Authorization` header they make (Basic), from the first request on. The browser is
// never given them to answer a site that asks: it would keep them for its profile, and sign the person's own tabs in
// with them long after the agent left.

/** An address's site as the browser tells sites apart, for the web's own addresses; undefined for any other. */
export function originOf(url: string): string | undefined {
  if (!URL.canParse(url)) return undefined;
  const { protocol, origin } = new URL(url);
  return protocol === 'http:' || protocol === 'https:' ? origin : undefined;
}

/** Whether a site is another by its address, or the same: its own host over https is, when it was over http. */
export const sameSite = (before: string, now: string): boolean =>
  now === before || now.replace(/^https:/, 'http:') === before;

const SIGNS =
  /^(proxy-)?authorization$|^cookie$|(^|[-_])(api-?key|access-?key|subscription-?key|token|secret|auth(orization|entication)?|password|session)([-_]|$)/i;

/** Whether a header signs whoever sends it in, by its name. */
export const signsIn = (name: string): boolean => SIGNS.test(name);

export type Header = readonly [name: string, value: string];

export class SignIn {
  private readonly headers: readonly Header[];
  /** Whether a header of the page's own with such a name stays as the page gave it. */
  private readonly yields: boolean;
  private site: string | undefined;

  constructor(headers: readonly Header[], yields = false) {
    this.headers = headers;
    this.yields = yields;
  }

  /** A name and a password, as a site that asks for them takes them; a page that signs itself in keeps its own way. */
  static named(username: string, password: string): SignIn {
    return new SignIn([['Authorization', `Basic ${Buffer.from(`${username}:${password}`).toString('base64')}`]], true);
  }

  /** The agent opened an address, or was there when it set this: this is for its site, unless it has one already. */
  opened(url: string): void {
    this.site ??= originOf(url);
  }

  /** Whether an address is of the site this is for. */
  isFor(url: string): boolean {
    const origin = originOf(url);
    return origin !== undefined && this.site !== undefined && sameSite(this.site, origin);
  }

  /** A request's headers with the sign-in's own among them. */
  among(headers: Readonly<Record<string, string>>): { name: string; value: string }[] {
    const named = (name: string) => (each: Header) => each[0].toLowerCase() === name.toLowerCase();
    const asked = Object.entries(headers);
    const given = this.yields ? this.headers.filter(([name]) => !asked.some(named(name))) : this.headers;
    const others = asked.filter(([name]) => !given.some(named(name)));
    return [...others, ...given].map(([name, value]) => ({ name, value }));
  }
}
