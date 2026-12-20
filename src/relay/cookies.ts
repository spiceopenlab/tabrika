// Cookies and site data (0.16.0). Every agent runs the cookie and storage methods, and none gets the value of a sign-in
// cookie (`COOKIE_VALUES`). A pairing reads the cookies the browser sends to one of the sites the person kept on its
// card, and changes cookies, storage and site data only on a Write site whose first change the person allowed, or on
// one of its subdomains: never a parent domain's, a sibling's or another site's. A pairing made before 0.16.0 keeps
// the refusals it was allowed under until it ends.
import type { Site } from '../../extension/src/protocol.ts';
import { compare } from '../version/version.ts';
import type { Params } from './cdp.ts';
import { firstChangeWaits } from './fetch-guard.ts';

/** The cookie and storage methods, on the relay's allow list (policy.ts) from 0.16.0. */
export const SITE_DATA_METHODS: ReadonlySet<string> = new Set([
  'Network.getCookies',
  'Network.getAllCookies',
  'Network.setCookie',
  'Network.setCookies',
  'Network.deleteCookies',
  'Network.clearBrowserCookies',
  'Network.clearBrowserCache',
  'Storage.getCookies',
  'Storage.setCookies',
  'Storage.clearCookies',
  'Storage.clearDataForOrigin',
  'Storage.clearDataForStorageKey',
  'DOMStorage.enable',
  'DOMStorage.disable',
  'DOMStorage.getDOMStorageItems',
  'DOMStorage.setDOMStorageItem',
  'DOMStorage.removeDOMStorageItem',
  'DOMStorage.clear',
]);

/** The answers that list cookies: an agent gets each as `heardCookies` gives it. */
export const COOKIE_LISTS: ReadonlySet<string> = new Set([
  'Network.getCookies',
  'Network.getAllCookies',
  'Storage.getCookies',
]);

/** The clears the relay runs itself for a pairing, each with the read it starts with: it reads the cookies, then
 * deletes those the pairing may change (`deletions`), never the rest of the browser's. */
export const COOKIE_CLEARS: ReadonlyMap<string, string> = new Map([
  ['Network.clearBrowserCookies', 'Network.getAllCookies'],
  ['Storage.clearCookies', 'Storage.getCookies'],
]);

/** What an agent gets of a cookie's value. `withheld`: never the value of a sign-in (HttpOnly) cookie, which is
 * emptied and marked `valueWithheld`, for a pairing and for an agent with the relay token alike; the agent works signed
 * in through the browser, and the network events it hears keep losing their cookie and sign-in headers (policy.ts
 * `eventWithoutCookies`, grant.ts `redactEvent`). The other picks: `full`, every value (B); `write-sites`, every value
 * of a cookie the pairing may change, and A's rule on the rest (C), an agent with the relay token counting every site
 * as one it may change. B and C give full values in answers only: the events keep A's stripping until the relay holds
 * a map of each request to its hosts, which strips them off the kept sites alone. */
export type CookieValues = 'withheld' | 'full' | 'write-sites';
export const COOKIE_VALUES: CookieValues = 'withheld';

/** The first version whose pairings use cookies and site data. */
export const SITE_DATA_SINCE = '0.16.0';

/** Whether a pairing made under this Tabrika version uses cookies and site data: one made under 0.16.0 or later. A
 * record with no version, or one that cannot be read, was made earlier. */
export function siteDataOpen(version: string | undefined): boolean {
  if (version === undefined) return false;
  try {
    return compare(version, SITE_DATA_SINCE) >= 0;
  } catch {
    return false;
  }
}

/** What a pairing made before 0.16.0 is told when it sends a cookie or storage method: as before 0.16.0. */
export const beforeSiteData = (method: string): string =>
  `tabrika: ${method} is blocked: agents never touch cookies, site data or browser settings in a pairing made before Tabrika ${SITE_DATA_SINCE}; ask the person for a new pairing`;

/** A pairing as its cookie and site data commands are checked: its agent, its sites, and whether the person allowed the
 * first change on one of its Write sites (0.13.0). */
export interface SiteDataScope {
  readonly agent: string;
  readonly sites: readonly Site[];
  writeAllowed(site: string): boolean;
}

type Json = Record<string, unknown>;
const isObject = (value: unknown): value is Json =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** Whether `host` is `site` or one of its subdomains, label by label (grant.ts `covers`). */
const under = (site: string, host: string): boolean => host === site || host.endsWith(`.${site}`);

const listOf = (sites: readonly Site[]): string => sites.map(({ host }) => host).join(', ');

/** A cookie's domain as the browser keeps it: its host in lower case, and whether it is a domain cookie (a leading dot:
 * sent to the host's subdomains too) or a host-only one (sent to that host alone). */
function domainOf(value: unknown): { host: string; dotted: boolean } | undefined {
  if (typeof value !== 'string') return undefined;
  const text = value.trim().toLowerCase();
  const host = text.replace(/^\./, '').replace(/\.$/, '');
  return host === '' ? undefined : { host, dotted: text.startsWith('.') };
}

/** The host of a web address (`http:`, `https:`, `ws:` or `wss:`), as the browser reads it, in lower case; its port
 * and scheme count for nothing. Undefined for any other. */
function webHost(url: unknown): string | undefined {
  if (typeof url !== 'string') return undefined;
  try {
    const parsed = new URL(url);
    if (!/^(https?|wss?):$/.test(parsed.protocol)) return undefined;
    return parsed.hostname.replace(/\.$/, '').toLowerCase() || undefined;
  } catch {
    return undefined;
  }
}

/** The host of a storage origin (`https://crm.example.com:8443`): an `http:` or `https:` one alone. */
function originHost(value: unknown): string | undefined {
  const host = webHost(value);
  return host !== undefined && /^https?:/i.test(String(value)) ? host : undefined;
}

/** The hosts a storage key names: its origin's, and for a partitioned key its top-level site's
 * (`https://crm.example.com/^0https://other.example`); the ancestor bit (`^3`) names none. Undefined for a key with
 * any other part (an opaque top-level site, a nonce), which names no site Tabrika can check. */
function keyHosts(value: unknown): (string | undefined)[] | undefined {
  if (typeof value !== 'string') return undefined;
  const [origin, ...parts] = value.split('^');
  const hosts = [originHost(origin)];
  for (const part of parts) {
    if (part.startsWith('0')) hosts.push(originHost(part.slice(1)));
    else if (!/^3[01]$/.test(part)) return undefined;
  }
  return hosts;
}

/** The hosts a DOMStorage storage id names, by its storage key and its origin, each given. */
function storageIdHosts(value: unknown): (string | undefined)[] | undefined {
  if (!isObject(value)) return undefined;
  const { storageKey, securityOrigin } = value;
  if (storageKey === undefined && securityOrigin === undefined) return undefined;
  const fromKey = storageKey === undefined ? [] : keyHosts(storageKey);
  if (fromKey === undefined) return undefined;
  return [...fromKey, ...(securityOrigin === undefined ? [] : [originHost(securityOrigin)])];
}

/** Whether a host is on one of the pairing's sites (itself or a subdomain). */
const kept = (sites: readonly Site[], host: string | undefined): boolean =>
  host !== undefined && sites.some((site) => under(site.host, host));

/** Whether a cookie's partition is one of these sites': none (an unpartitioned cookie), or a top-level site (a scheme
 * and a registrable domain, `https://example.com`) that is one of them or under one, or the site one of them sits
 * under, its own partition (crm.example.com's is `https://example.com`). Never a partition under another site
 * (`https://other.example`: the cookie as that site embeds it), nor one Tabrika cannot read. */
function partitionOn(sites: readonly Site[], partitionKey: unknown): boolean {
  if (partitionKey === undefined) return true;
  const top = originHost(isObject(partitionKey) ? partitionKey.topLevelSite : partitionKey);
  return top !== undefined && sites.some(({ host }) => under(host, top) || under(top, host));
}

/** A pairing's Write sites whose first change the person allowed. */
const writable = (scope: SiteDataScope): Site[] =>
  scope.sites.filter(({ host, write }) => write && scope.writeAllowed(host));

/** Whether the browser sends a cookie of this domain to one of the pairing's sites: a cookie of a kept site or of one
 * of its subdomains, or a domain cookie of a parent the kept site sits under (`.example.com` for crm.example.com);
 * never a host-only cookie of a parent, nor a sibling's. */
export function sentToSites(sites: readonly Site[], domain: unknown): boolean {
  const cookie = domainOf(domain);
  return (
    cookie !== undefined &&
    sites.some(({ host }) => under(host, cookie.host) || (cookie.dotted && under(cookie.host, host)))
  );
}

/** Why the pairing may not change a cookie or site data of `host` with `method`, or undefined: it changes them on a
 * Write site whose first change the person allowed, or on one of its subdomains, alone. `named` is what the agent gave
 * (a domain), else the host. */
function changeRefusal(
  scope: SiteDataScope,
  method: string,
  host: string | undefined,
  named?: string,
): string | undefined {
  const { agent, sites } = scope;
  const site = host === undefined ? undefined : sites.find((each) => under(each.host, host));
  const what = named ?? host ?? 'that address';
  if (site === undefined) {
    return `tabrika: ${agent} may not use ${method} on ${what}: it changes cookies and site data only on its Write sites and their subdomains, never a parent domain or another site; its sites are ${listOf(sites)}`;
  }
  if (!site.write) return `tabrika: ${agent} may not use ${method} on ${what}: ${site.host} is Read`;
  if (!scope.writeAllowed(site.host))
    return `tabrika: ${agent} may not use ${method} on ${what}: ${firstChangeWaits(site.host)}`;
  return undefined;
}

/** Why the pairing may not read the storage of these hosts with `method`, or undefined: each is on one of its sites. */
function readRefusal(
  scope: SiteDataScope,
  method: string,
  hosts: (string | undefined)[] | undefined,
): string | undefined {
  if (hosts !== undefined && hosts.length > 0 && hosts.every((host) => kept(scope.sites, host))) return undefined;
  const off = hosts?.find((host) => host !== undefined && !kept(scope.sites, host));
  return `tabrika: ${scope.agent} may not use ${method} on ${off ?? 'that storage'}: its sites are ${listOf(scope.sites)}`;
}

/** Why the pairing may not change the storage of these hosts with `method`, or undefined. */
function hostsRefusal(
  scope: SiteDataScope,
  method: string,
  hosts: (string | undefined)[] | undefined,
): string | undefined {
  if (hosts === undefined || hosts.length === 0) {
    return `tabrika: ${scope.agent} may not use ${method} on that storage: it names no site Tabrika can check`;
  }
  for (const host of hosts) {
    const refused = changeRefusal(scope, method, host);
    if (refused !== undefined) return refused;
  }
  return undefined;
}

/** Why the pairing may not set or delete this cookie, or undefined: it names a domain or a url, each on a Write site
 * whose first change the person allowed, and a partition key, if any, of such a site (`partitionOn`). A delete names
 * its domain, which CDP matches exactly: a url alone deletes the cookies of that name whose domain matches it, a
 * parent domain's shared with other sites among them. */
function cookieRefusal(scope: SiteDataScope, method: string, cookie: unknown): string | undefined {
  const { agent } = scope;
  const { domain, url, partitionKey } = isObject(cookie) ? cookie : {};
  if (method === 'Network.deleteCookies' && domain === undefined) {
    return `tabrika: ${agent} may not use Network.deleteCookies without a domain: a url alone deletes the cookies of that name of a parent domain too; name the cookie's exact domain`;
  }
  if (domain === undefined && url === undefined) {
    return `tabrika: ${agent} may not use ${method} without a domain or url: a pairing names the site of each cookie it changes`;
  }
  const byDomain = domain === undefined ? undefined : domainOf(domain);
  const refused =
    (domain === undefined
      ? undefined
      : changeRefusal(scope, method, byDomain?.host, byDomain === undefined ? 'that domain' : String(domain).trim())) ??
    (url === undefined ? undefined : changeRefusal(scope, method, webHost(url)));
  if (refused !== undefined || partitionOn(writable(scope), partitionKey)) return refused;
  return `tabrika: ${agent} may not use ${method} with that partitionKey: a partitioned cookie it changes is one of its Write site's own partition, never one under another site`;
}

/** Why a clear may not take these storage types: cookies, alone or in `all`, go through Network.deleteCookies, as a
 * clear by origin would take a parent domain's cookies too. */
function typesRefusal(scope: SiteDataScope, method: string, types: unknown): string | undefined {
  const named = typeof types === 'string' ? types.split(',').map((type) => type.trim().toLowerCase()) : [];
  return named.includes('cookies') || named.includes('all')
    ? `tabrika: ${scope.agent} may not use ${method} with cookies in storageTypes: it would clear a parent domain's cookies too; name the other types, and delete its cookies with Network.deleteCookies`
    : undefined;
}

/** Why a pairing may not run this cookie or storage method, or undefined (grant.ts `checkCommand` asks, after the
 * checks of the tab it goes to). */
export function siteDataRefusal(scope: SiteDataScope, method: string, params: Params): string | undefined {
  const { agent, sites } = scope;
  if (params.browserContextId !== undefined) {
    return `tabrika: ${agent} may not use ${method} with browserContextId in a pairing scoped to sites: its cookies and site data are this profile's alone`;
  }
  switch (method) {
    case 'Network.getCookies': {
      if (params.urls === undefined) return undefined;
      const urls: unknown[] = Array.isArray(params.urls) ? params.urls : [params.urls];
      const off = urls.find((url) => !kept(sites, webHost(url)));
      return off === undefined
        ? undefined
        : `tabrika: ${agent} may not use Network.getCookies for ${webHost(off) ?? 'that address'}: its sites are ${listOf(sites)}`;
    }
    case 'Network.getAllCookies':
    case 'Storage.getCookies':
    case 'DOMStorage.enable':
    case 'DOMStorage.disable':
      return undefined;
    case 'Network.setCookie':
    case 'Network.deleteCookies':
      return cookieRefusal(scope, method, params);
    case 'Network.setCookies':
    case 'Storage.setCookies': {
      if (!Array.isArray(params.cookies)) return `tabrika: ${agent} may not use ${method} without a list of cookies`;
      for (const cookie of params.cookies as unknown[]) {
        const refused = cookieRefusal(scope, method, cookie);
        if (refused !== undefined) return refused;
      }
      return undefined;
    }
    case 'Network.clearBrowserCookies':
    case 'Storage.clearCookies': {
      const writes = sites.filter(({ write }) => write);
      const [first] = writes;
      if (first === undefined) return `tabrika: ${agent} may not use ${method}: its sites are Read (${listOf(sites)})`;
      return writes.some(({ host }) => scope.writeAllowed(host))
        ? undefined
        : `tabrika: ${agent} may not use ${method}: ${firstChangeWaits(first.host)}`;
    }
    case 'Network.clearBrowserCache':
      return `tabrika: ${agent} may not use Network.clearBrowserCache: it clears every site's cache; clear one of your sites with Storage.clearDataForOrigin`;
    case 'Storage.clearDataForOrigin':
      return (
        typesRefusal(scope, method, params.storageTypes) ?? hostsRefusal(scope, method, [originHost(params.origin)])
      );
    case 'Storage.clearDataForStorageKey':
      return (
        typesRefusal(scope, method, params.storageTypes) ?? hostsRefusal(scope, method, keyHosts(params.storageKey))
      );
    case 'DOMStorage.getDOMStorageItems':
      return readRefusal(scope, method, storageIdHosts(params.storageId));
    case 'DOMStorage.setDOMStorageItem':
    case 'DOMStorage.removeDOMStorageItem':
    case 'DOMStorage.clear':
      return hostsRefusal(scope, method, storageIdHosts(params.storageId));
  }
  return `tabrika: ${agent} may not use ${method} in a pairing scoped to sites`;
}

/** Whether a pairing may change this cookie: one of a Write site whose first change the person allowed, or of one of
 * its subdomains, in such a site's partition if it has one. */
function changeable(scope: SiteDataScope, cookie: Json): boolean {
  const domain = domainOf(cookie.domain);
  const site = domain === undefined ? undefined : scope.sites.find(({ host }) => under(host, domain.host));
  return site?.write === true && scope.writeAllowed(site.host) && partitionOn(writable(scope), cookie.partitionKey);
}

/** The cookies of a read answer (`{ cookies: [...] }`), objects alone. */
const cookiesOf = (answer: unknown): Json[] =>
  isObject(answer) && Array.isArray(answer.cookies) ? (answer.cookies as unknown[]).filter(isObject) : [];

/** A list of cookies as the agent gets it: for a pairing (`scope`), the cookies the browser sends to its sites alone,
 * each partitioned one in one of their partitions; for every agent, each value as `values` gives it (`COOKIE_VALUES`).
 * Anything but a list answers an empty one. */
export function heardCookies(answer: unknown, scope?: SiteDataScope, values: CookieValues = COOKIE_VALUES): Json {
  const cookies = cookiesOf(answer)
    .filter(
      (cookie) =>
        scope === undefined ||
        (sentToSites(scope.sites, cookie.domain) && partitionOn(scope.sites, cookie.partitionKey)),
    )
    .map((cookie) => {
      const full =
        values === 'full' ||
        (values === 'write-sites' && (scope === undefined || changeable(scope, cookie))) ||
        cookie.httpOnly === false;
      return full ? cookie : { ...cookie, value: '', valueWithheld: true };
    });
  return { ...(isObject(answer) ? answer : {}), cookies };
}

/** The cookies of a read answer that a pairing may change, each as Network.deleteCookies deletes it alone: its name,
 * its exact domain and path, and its partition key. */
export function deletions(scope: SiteDataScope, answer: unknown): Params[] {
  return cookiesOf(answer)
    .filter((cookie) => changeable(scope, cookie))
    .map(({ name, domain, path, partitionKey }) => ({
      name,
      domain,
      ...(path === undefined ? {} : { path }),
      ...(partitionKey === undefined ? {} : { partitionKey }),
    }));
}

/** Whether a DOMStorage event reaches a pairing: one of a storage of its sites (its origin, and a partitioned key's
 * top-level site). Any other event does. */
export function storageEventHeard(sites: readonly Site[], method: string, params: unknown): boolean {
  if (!method.startsWith('DOMStorage.')) return true;
  const hosts = storageIdHosts(isObject(params) ? params.storageId : undefined);
  return hosts !== undefined && hosts.length > 0 && hosts.every((host) => kept(sites, host));
}
