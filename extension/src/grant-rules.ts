// The browser's hold on a pairing that names its sites (0.11.0): the rules that keep the agent's tabs to its sites,
// which tabs are the pairing's, and when the rules are set, checked and dropped. Plain data and no browser call here,
// so the tests run it in Node; background.ts applies the rules as session rules of chrome.declarativeNetRequest, one
// change at a time. Each rule carries the pairing's tab ids, so the person's own tabs, other profiles and the
// extension's own connections get none of them.
import { isBlank } from './blank-address.ts';
import { isCredential } from './device-knock.ts';
import { isHubId } from './hubs.ts';
import type { DeviceRef, ExtensionMessage, OsCheck, PairEndWhy, PairingItem, PairPrompt, Site } from './protocol.ts';
import type { SitePermission } from './site-permissions.ts';

/** The first rule id of the lowest block; each pairing takes the block of `BLOCK` ids from its `firstId`. */
export const FIRST_ID = 1000;
export const BLOCK = 16;
/** A block wins over a header edit (Chrome applies the matching rule of the highest priority), and the block of
 * Tabrika's own port over every other rule of the pairing. */
const OWN_PORT_PRIORITY = 3;
const BLOCK_PRIORITY = 2;
const HEADERS_PRIORITY = 1;

export type ResourceType =
  | 'main_frame'
  | 'sub_frame'
  | 'stylesheet'
  | 'script'
  | 'image'
  | 'font'
  | 'object'
  | 'xmlhttprequest'
  | 'ping'
  | 'csp_report'
  | 'media'
  | 'websocket'
  | 'webtransport'
  | 'webbundle'
  | 'other';

/** Every resource type Chrome names. A rule names its types, `main_frame` included where it applies: one that names
 * none skips page loads. */
export const ALL_TYPES: readonly ResourceType[] = [
  'main_frame',
  'sub_frame',
  'stylesheet',
  'script',
  'image',
  'font',
  'object',
  'xmlhttprequest',
  'ping',
  'csp_report',
  'media',
  'websocket',
  'webtransport',
  'webbundle',
  'other',
];

/** What other sites still give the agent's tabs, without a sign-in. */
const LOADS: readonly ResourceType[] = ['script', 'stylesheet', 'image', 'font', 'media'];

/** The methods a Read site gets from the agent's tabs. */
const READ_METHODS = ['get', 'head', 'options'] as const;

/** The host of any address that only this computer or a local network answers to, as the relay's policy reads one: a
 * name with no dot; `localhost.localdomain`, `home.arpa` or a name under `.localhost`, `.local`, `.lan`, `.internal` or
 * `.home.arpa`; an IPv4 address in 0/8, 127/8, 10/8, 172.16/12, 192.168/16, 169.254/16 or 100.64/10; the IPv6 loopback,
 * unspecified, fc00::/7 and fe80::/10 addresses, and every IPv4-mapped one. RE2, Chrome's syntax for `regexFilter`: no
 * lookaround and no backreference. Four patterns, one rule each, since Chrome refuses a regex that compiles past its
 * memory limit, and with it the whole change of rules: the one pattern of 0.11.0 to 0.13.1 was refused
 * (`memoryLimitExceeded`), so a pairing opened no tab at all. Each of the four passes `isRegexSupported`. Chrome writes
 * a host in lower case, an IPv4 address in dotted decimal and an IPv6 address compressed, before a rule reads it. */
const SCHEME = '^[a-z][a-z0-9+.-]*://(?:[^/?#]*@)?';
const PORT_AND_END = '\\.?(?::[0-9]+)?(?:[/?#]|$)';
const hostOf = (host: string): string => `${SCHEME}(?:${host})${PORT_AND_END}`;
/** Each pattern's rule id in a pairing's block, from its `firstId` (`+8` was the file rule, `RETIRED`). */
const LOCAL_RULES: readonly { offset: number; regexFilter: string }[] = [
  { offset: 7, regexFilter: hostOf('[^/?#:@.\\[]+') },
  {
    offset: 9,
    regexFilter: hostOf('(?:[^/?#:@]*\\.)?(?:localhost|local|lan|internal|home\\.arpa|localhost\\.localdomain)'),
  },
  {
    offset: 10,
    regexFilter: hostOf(
      '(?:0|10|127)\\.[0-9.]+|192\\.168\\.[0-9.]+|172\\.(?:1[6-9]|2[0-9]|3[01])\\.[0-9.]+|169\\.254\\.[0-9.]+|' +
        '100\\.(?:6[4-9]|[7-9][0-9]|1[01][0-9]|12[0-7])\\.[0-9.]+',
    ),
  },
  {
    offset: 11,
    regexFilter: hostOf('\\[(?:::1?|::ffff:[0-9a-f:.]+|f[cd][0-9a-f]{2}:[0-9a-f:.]*|fe[89ab][0-9a-f]:[0-9a-f:.]*)\\]'),
  },
];
export const LOCAL_ADDRESSES: readonly string[] = LOCAL_RULES.map(({ regexFilter }) => regexFilter);

/** Any address on this port, whatever its host and scheme: the relay's own (`+12`), which its agents and pairing links
 * use, on this computer under every name that points at it. */
const onPort = (port: number): string => `${SCHEME}[^/?#@]*:${port}(?:[/?#]|$)`;

/** Any address whose host has a dot (`+13`): Chrome reads a site as a suffix, and a name with no dot (`nas`) is held
 * exactly, never the names under it. */
const DOTTED_HOST = `${SCHEME}[^/?#:@]*\\.[^/?#:@.]+${PORT_AND_END}`;

/** Whether a site is a name with no dot that is held exactly (site-names.ts `exactSite`; an IP address has a dot or
 * brackets, and Chrome matches it as a whole). */
const dotless = (host: string): boolean => host !== 'localhost' && !/[.[]/.test(host);

/** The sites that are this computer's or a private network's, which the person kept on the card: `LOCAL_ADDRESSES`
 * would block them. */
const localHosts = (sites: readonly Site[]): string[] =>
  sortedHosts(sites).filter((host) => LOCAL_ADDRESSES.some((pattern) => new RegExp(pattern).test(`http://${host}/`)));

/** Ids of a pairing's block no rule takes any more, from its `firstId`: `+8` blocked a page or frame a site sent as a
 * file to save until 0.14.0, when a pairing's downloads opened. It stays unused, so that no other rule moves, and a rule
 * read back there is removed (`connectPlan`). */
const RETIRED = [8];

export interface RuleCondition {
  tabIds: number[];
  resourceTypes: ResourceType[];
  excludedRequestDomains?: string[];
  requestDomains?: string[];
  initiatorDomains?: string[];
  excludedRequestMethods?: ('get' | 'head' | 'options')[];
  regexFilter?: string;
}

export interface HeaderEdit {
  header: string;
  operation: 'remove';
}

export interface RuleAction {
  type: 'block' | 'modifyHeaders';
  requestHeaders?: HeaderEdit[];
  responseHeaders?: HeaderEdit[];
}

/** A session rule, in the shape chrome.declarativeNetRequest takes. */
export interface Rule {
  id: number;
  priority: number;
  action: RuleAction;
  condition: RuleCondition;
}

/** A pairing whose sites this profile's rules hold, as the extension keeps it in its storage: its id, agent, sites
 * (sorted by host) and end (ISO 8601, the relay's clock, which is this computer's), its block of rule ids, and the
 * tabs its rules carry now, which mean nothing after the browser restarts or the extension reloads. From 0.13.0 a
 * Write site keeps the Read rules until the person allowed its first change (`writeAllowed`, sorted), and `writeAsks`
 * holds the asks of its Write sites (`firstWritePlan`). From 0.18.0 `port` is the relay's own, as its last list said it:
 * no rule opens a local address before it is known (`rulesFor`); and `permissions` holds the site permissions set for the
 * pairing, undone as it ends (site-permissions.ts). From 0.23.0 `device` is the device whose passkey allowed the pairing
 * in this profile, which alone may answer its first changes from elsewhere (device-writes.ts): kept from the Allow this
 * profile took, never from the relay's list. A pairing allowed on the computer, or held since before, has none. */
export interface HeldGrant {
  id: string;
  agent: string;
  sites: Site[];
  until: string;
  firstId: number;
  tabIds: number[];
  writeAllowed: string[];
  writeAsks: WriteAsk[];
  port?: number;
  permissions?: SitePermission[];
  device?: DeviceRef;
}

/** The ask before the first change on a Write site (0.13.0): when the person was last asked (ms since the epoch), and
 * how it ended, if it did: `refused` keeps the site Read for the rest of the pairing; `no answer` asks again at the next
 * blocked change, at most once in `ASK_AGAIN_MS`. No answer yet: it is open. */
export interface WriteAsk {
  site: string;
  at: number;
  answer?: 'refused' | 'no answer';
}

/** The rule ids of the block from `firstId`. */
export function blockIds(firstId: number): number[] {
  return Array.from({ length: BLOCK }, (_, at) => firstId + at);
}

/** The lowest block from `FIRST_ID` that no held pairing has. */
export function nextFirstId(grants: readonly { firstId: number }[]): number {
  const taken = new Set(grants.map(({ firstId }) => firstId));
  let firstId = FIRST_ID;
  while (taken.has(firstId)) firstId += BLOCK;
  return firstId;
}

const sortedHosts = (sites: readonly Site[]): string[] => sites.map(({ host }) => host).sort();

/** The rules of a pairing on its open tabs (`tabIds`): none while it has none, since Chrome takes no empty `tabIds`.
 * `firstId`: blocks pages, frames and plugins off its sites; `+1`: requests and sockets off its sites; `+2`: scripts,
 * styles, images, fonts and media off its sites lose the request's `cookie` and `authorization` and the answer's
 * `set-cookie`; `+3` and `+4` (with a Read site): anything but GET, HEAD and OPTIONS to and from a Read site; `+5` and
 * `+6`: sockets to and from a Read site, which a method does not hold; `+7` and `+9` to `+11`: anything to a local or
 * private address (`LOCAL_ADDRESSES`, one rule per pattern) but the pairing's own sites (0.18.0), which they skip only
 * once the relay's port is known (`port`); `+8` is unused (`RETIRED`); `+12`: anything to the relay's own port, whatever
 * the host; `+13` (with a site whose name has no dot): anything to a name under it. A Write site the person has not
 * allowed its first change on (`writeAllowed`, 0.13.0; none when not given) gets the Read rules, `+3` to `+6`: a missed
 * signal leaves a site Read, never Write. */
export function rulesFor(
  grant: { sites: readonly Site[]; port?: number | undefined },
  at: { firstId: number; tabIds: readonly number[]; writeAllowed?: readonly string[] | undefined },
): Rule[] {
  const tabIds = [...new Set(at.tabIds)].sort((a, b) => a - b);
  if (tabIds.length === 0) return [];
  const { firstId } = at;
  const sites = sortedHosts(grant.sites);
  const allowed = new Set(at.writeAllowed ?? []);
  const read = sortedHosts(grant.sites.filter(({ host, write }) => !write || !allowed.has(host)));
  const block = (id: number, condition: Omit<RuleCondition, 'tabIds'>): Rule => ({
    id,
    priority: BLOCK_PRIORITY,
    action: { type: 'block' },
    condition: { tabIds: [...tabIds], ...condition },
  });
  const rules: Rule[] = [
    block(firstId, { resourceTypes: ['main_frame', 'sub_frame', 'object'], excludedRequestDomains: [...sites] }),
    block(firstId + 1, {
      resourceTypes: ['xmlhttprequest', 'websocket', 'webtransport', 'ping', 'csp_report', 'webbundle', 'other'],
      excludedRequestDomains: [...sites],
    }),
    {
      id: firstId + 2,
      priority: HEADERS_PRIORITY,
      action: {
        type: 'modifyHeaders',
        requestHeaders: [
          { header: 'cookie', operation: 'remove' },
          { header: 'authorization', operation: 'remove' },
        ],
        responseHeaders: [{ header: 'set-cookie', operation: 'remove' }],
      },
      condition: { tabIds: [...tabIds], resourceTypes: [...LOADS], excludedRequestDomains: [...sites] },
    },
  ];
  if (read.length > 0) {
    const methods = { resourceTypes: [...ALL_TYPES], excludedRequestMethods: [...READ_METHODS] };
    const sockets: ResourceType[] = ['websocket', 'webtransport'];
    rules.push(
      block(firstId + 3, { ...methods, requestDomains: [...read] }),
      block(firstId + 4, { ...methods, initiatorDomains: [...read] }),
      block(firstId + 5, { resourceTypes: [...sockets], requestDomains: [...read] }),
      block(firstId + 6, { resourceTypes: [...sockets], initiatorDomains: [...read] }),
    );
  }
  const { port } = grant;
  const local = port === undefined ? [] : localHosts(grant.sites);
  const kept = local.length === 0 ? {} : { excludedRequestDomains: local };
  rules.push(
    ...LOCAL_RULES.map(({ offset, regexFilter }) =>
      block(firstId + offset, { resourceTypes: [...ALL_TYPES], regexFilter, ...kept }),
    ),
  );
  if (port !== undefined) {
    const own = block(firstId + 12, { resourceTypes: [...ALL_TYPES], regexFilter: onPort(port) });
    rules.push({ ...own, priority: OWN_PORT_PRIORITY });
  }
  const exact = sites.filter(dotless);
  if (exact.length > 0) {
    rules.push(block(firstId + 13, { resourceTypes: [...ALL_TYPES], requestDomains: exact, regexFilter: DOTTED_HOST }));
  }
  rules.sort((a, b) => a.id - b.id);
  return rules;
}

/** A rule as the browser reads it back (`getSessionRules`). */
export interface ReadRule {
  id: number;
  action?: unknown;
  condition?: unknown;
}

/** Whether `got` says what `want` says: each field `want` sets, arrays as sets; `tabIds` holds at least the wanted. */
function says(want: unknown, got: unknown, key = ''): boolean {
  if (Array.isArray(want)) {
    if (!Array.isArray(got)) return false;
    const all = want.every((each) => got.some((other) => says(each, other)));
    return key === 'tabIds' ? all : all && got.every((other) => want.some((each) => says(each, other)));
  }
  if (typeof want === 'object' && want !== null) {
    if (typeof got !== 'object' || got === null) return false;
    return Object.entries(want).every(([field, value]) => says(value, (got as Record<string, unknown>)[field], field));
  }
  return want === got;
}

/** Whether the rules read back hold the pairing on each of its open tabs: each rule it needs is there as built, with
 * its Write sites allowed so far. A pairing with no open tab needs none. */
export function rulesHold(
  grant: Pick<HeldGrant, 'sites' | 'firstId' | 'port'> & { writeAllowed?: readonly string[] | undefined },
  readBack: readonly ReadRule[],
  tabIds: readonly number[],
): boolean {
  return rulesFor(grant, { firstId: grant.firstId, tabIds, writeAllowed: grant.writeAllowed }).every((want) => {
    const got = readBack.find(({ id }) => id === want.id);
    return got !== undefined && says(want, got);
  });
}

/** What the extension does to hold, check or drop a pairing. `hold`: keep it in storage; `alarm`: its end; `setRules`:
 * its rules on these tabs, in one change that removes its block and adds it back; `removeRules`: rules no held pairing
 * has; `closeTabs`: close its tabs; `dropIfClosed`: read its tabs again, and drop its rules only when none is left
 * (`whenClosedPlan`); `dropRules`: remove its rules, its alarm and its record; `grantHeld`: read its rules back again and
 * tell the relay it is held, or close its tabs and tell it lost when they do not read back (`heldPlan`); `grantLost`
 * and `pairEnd`: tell the relay. */
export type GrantStep =
  | { hold: HeldGrant }
  | { alarm: { id: string; when: number } }
  | { setRules: { id: string; tabIds: number[] } }
  | { removeRules: number[] }
  | { closeTabs: string }
  | { dropIfClosed: string }
  | { dropRules: string }
  | { grantHeld: string }
  | { grantLost: string }
  | { pairEnd: { id: string; why: PairEndWhy } };

/** What this connection to the relay already heard of each pairing: held or lost. A plan does not say it again. */
export type Said = Readonly<Record<string, 'held' | 'lost'>>;

const endOf = (grant: { until: string }): number => Date.parse(grant.until);

/** A pairing ends here: its tabs close, then they are read again, and its rules go only once none is left. */
export function closePlan(id: string): GrantStep[] {
  return [{ closeTabs: id }, { dropIfClosed: id }];
}

/** After a pairing's tabs were closed, its tabs still open (`left`): none, and its rules, alarm and record go; any (a
 * tab the browser did not close), and the rules stay on them with its record, so that its alarm or the next start
 * closes them again. */
export function whenClosedPlan(id: string, left: readonly number[]): GrantStep[] {
  return left.length === 0 ? [{ dropRules: id }] : [{ setRules: { id, tabIds: [...left] } }];
}

/** When the worker starts, before it connects: each live pairing's alarm, and the expired ones closed, then dropped.
 * No rule is set from stored tab ids: rules outlive a worker's sleep, and the agents' tabs are taken back by their
 * owners (`restorePlan`). */
export function startPlan(grants: readonly HeldGrant[], now: number): GrantStep[] {
  return grants.flatMap((grant): GrantStep[] => {
    const when = endOf(grant);
    return when > now ? [{ alarm: { id: grant.id, when } }] : closePlan(grant.id);
  });
}

/** The pairings read when the worker starts: in the same browser session (`sameSession`, a mark in the session's
 * storage) as kept; after a browser restart or an extension reload, with no tab ids, which then mean nothing, and no
 * relay port, which may have changed: no local address opens until the relay says it again. */
export function grantsAtStart(stored: unknown, sameSession: boolean): HeldGrant[] {
  const held = heldGrantsIn(stored);
  return sameSession ? held : held.map(({ port: _port, ...grant }) => ({ ...grant, tabIds: [] }));
}

/** A site's host as the relay cleans it: a name, an IPv4 address, or an IPv6 one in brackets (0.18.0). */
const HOST = /^(?:[a-z0-9.-]+|\[[0-9a-f:.]+\])$/;

/** Whether a relay's list item names sites the rules can hold. */
export const holdable = (sites: unknown): sites is Site[] =>
  Array.isArray(sites) &&
  sites.length > 0 &&
  sites.every((site: unknown) => {
    if (typeof site !== 'object' || site === null) return false;
    const { host, write } = site as { host?: unknown; write?: unknown };
    return typeof host === 'string' && HOST.test(host) && typeof write === 'boolean';
  });

/** The relay's list of this profile's live pairings: a held pairing it omits closes its tabs, then drops its rules; a
 * new one that names its sites is kept, with the lowest free block and an alarm at its end. A pairing that names no
 * sites gets no rules. The relay's own port (`port`, 0.18.0) is kept with each, a pairing held before it was known
 * included, whose rules then no longer say what it needs, so the next check sets them again (`connectPlan`).
 * `ticked` (0.19.0): the sites the person ticked in this profile's own page for a link, whose first change is allowed
 * from the start on each that is a Write site of the pairing (first-ticks.ts); nothing the list itself says allows one.
 * `allowedBy` (0.23.0): the device whose Allow of a link this profile took, kept with the pairing; the list's own word
 * of a device is kept nowhere. */
export function pairingsPlan(
  grants: readonly HeldGrant[],
  list: readonly PairingItem[],
  now: number,
  port?: number,
  ticked: (link: string) => readonly string[] = () => [],
  allowedBy: (link: string) => DeviceRef | undefined = () => undefined,
): GrantStep[] {
  const listed = new Set(list.map(({ id }) => id));
  const steps: GrantStep[] = [];
  for (const grant of grants) {
    if (!listed.has(grant.id)) steps.push(...closePlan(grant.id));
    else if (port !== undefined && grant.port !== port) steps.push({ hold: { ...grant, port } });
  }
  const kept = grants.filter(({ id }) => listed.has(id));
  // A block stays taken while its pairing's record does: an ended pairing whose tab did not close keeps its rules.
  const taken: HeldGrant[] = [...grants];
  for (const { id, agent, until, sites } of list) {
    if (grants.some((grant) => grant.id === id) || !holdable(sites)) continue;
    const when = Date.parse(until);
    if (!(when > now)) continue;
    const ticks = ticked(id);
    const device = allowedBy(id);
    const grant: HeldGrant = {
      id,
      agent,
      sites: [...sites].sort((a, b) => (a.host < b.host ? -1 : a.host > b.host ? 1 : 0)),
      until,
      firstId: nextFirstId(taken),
      tabIds: [],
      // every Write site starts Read: only the person's Allow in this profile lifts it, at its first change
      // (firstWritePlan) or by its tick in the Allow of the link
      writeAllowed: sortedHosts(sites.filter(({ host, write }) => write && ticks.includes(host))),
      writeAsks: [],
      ...(port === undefined ? {} : { port }),
      ...(device === undefined ? {} : { device: { hub: device.hub, credential: device.credential } }),
    };
    kept.push(grant);
    taken.push(grant);
    steps.push({ hold: grant }, { alarm: { id, when } });
  }
  return steps;
}

/** At each connection to the relay, on each relay list, when site access comes back and every minute: rules not on the
 * profile's rule list, and a rule on a retired id of a held pairing's block (`RETIRED`, kept by an older version), are
 * removed; a pairing past its end (`now`) whose alarm has not come yet ends as at its alarm, its
 * tabs first; a live pairing whose rules read back miss one of its open tabs gets them again; then each live pairing is
 * checked and said held (`grantHeld`, `heldPlan`) where the connection has not heard so, or its rules were just set
 * again. While the extension lacks site access On all sites, the rules cannot act: every live pairing's tabs close and
 * the relay hears it lost. Nothing the connection already heard (`said`) is said again. */
export function connectPlan(
  grants: readonly HeldGrant[],
  readBack: readonly ReadRule[],
  openTabs: Readonly<Record<string, readonly number[]>>,
  hasHostAccess: boolean,
  { now, said = {} }: { now?: number; said?: Said } = {},
): GrantStep[] {
  const steps: GrantStep[] = [];
  const blocks = new Set(grants.flatMap(({ firstId }) => blockIds(firstId)));
  const retired = new Set(grants.flatMap(({ firstId }) => RETIRED.map((offset) => firstId + offset)));
  const stray = readBack.map(({ id }) => id).filter((id) => id >= FIRST_ID && (!blocks.has(id) || retired.has(id)));
  if (stray.length > 0) steps.push({ removeRules: stray });
  const ended = (grant: HeldGrant): boolean => now !== undefined && !(endOf(grant) > now);
  for (const grant of grants) if (ended(grant)) steps.push(...alarmPlan(grant.id));
  const live = grants.filter((grant) => !ended(grant));
  const setAgain = new Set<string>();
  for (const grant of live) {
    const tabIds = [...(Object.hasOwn(openTabs, grant.id) ? (openTabs[grant.id] ?? []) : [])];
    if (rulesHold(grant, readBack, tabIds)) continue;
    steps.push({ setRules: { id: grant.id, tabIds } });
    setAgain.add(grant.id);
  }
  if (!hasHostAccess) return [...steps, ...accessLostPlan(live, said)];
  for (const { id } of live) if (said[id] !== 'held' || setAgain.has(id)) steps.push({ grantHeld: id });
  return steps;
}

/** What the relay hears when this profile says a pairing held (`grantHeld`): with its Write sites allowed so far
 * (0.13.0), so that an Allow whose own message was lost while the link was down still reaches the relay, which tells
 * the agent once per site. Each connection says it again for every live pairing. */
export function heldEvent(grant: {
  id: string;
  writeAllowed: readonly string[];
}): Extract<ExtensionMessage, { event: 'grantHeld' }> {
  return { event: 'grantHeld', id: grant.id, writeAllowed: [...grant.writeAllowed] };
}

/** A pairing checked after its rules were set (the `grantHeld` step), from a fresh read back: held (a `grantHeld` the
 * relay is told at once), with site access and its rules on each of its open tabs; else its tabs close and the relay
 * hears it lost. Nothing the connection already heard (`said`) is said again. */
export function heldPlan(
  grant: Pick<HeldGrant, 'id' | 'sites' | 'firstId' | 'port'> & { writeAllowed?: readonly string[] | undefined },
  readBack: readonly ReadRule[],
  tabIds: readonly number[],
  hasHostAccess: boolean,
  said: Said = {},
): GrantStep[] {
  if (!hasHostAccess || !rulesHold(grant, readBack, tabIds)) return accessLostPlan([grant], said);
  return said[grant.id] === 'held' ? [] : [{ grantHeld: grant.id }];
}

/** The rules cannot hold these pairings (no site access, or rules that do not read back): the relay hears first that
 * this browser no longer holds them, unless it heard so on this connection (`said`), so it runs no more of their
 * commands while their tabs close. Their rules and records stay: the pairing is held again once its rules read back
 * with site access. */
export function accessLostPlan(grants: readonly { id: string }[], said: Said = {}): GrantStep[] {
  return grants.flatMap(({ id }): GrantStep[] => [
    ...(said[id] === 'lost' ? [] : [{ grantLost: id }]),
    { closeTabs: id },
  ]);
}

/** A pairing's end came (its alarm): its tabs close, then its rules go once none is left, and the relay hears why. */
export function alarmPlan(id: string): GrantStep[] {
  return [...closePlan(id), { pairEnd: { id, why: 'its time ran out' } }];
}

/** Each held pairing's open tabs (`tabs`, each with the agent that owns it, if any): those its rules carry, and those
 * its agent owns that no pairing's rules carry, given to its live pairing (`now`), so that a tab of its agent the rules
 * miss is a gap the plan sets again. */
export function openTabsOf(
  grants: readonly HeldGrant[],
  tabs: readonly { tabId: number; agent?: string | undefined }[],
  now: number,
): Record<string, number[]> {
  const open: Record<string, number[]> = {};
  for (const { id } of grants) open[id] = [];
  for (const { tabId, agent } of tabs) {
    const holder =
      grants.find(({ tabIds }) => tabIds.includes(tabId)) ??
      (agent === undefined ? undefined : grants.find((grant) => grant.agent === agent && endOf(grant) > now));
    if (holder !== undefined) open[holder.id] = [...(open[holder.id] ?? []), tabId];
  }
  return open;
}

/** Whether an agent's pairing names its sites, by the relay's last list or the pairings held (one a device allowed,
 * 0.22.0, always does, whatever the list says): its new tabs then go through the tab plan, none opens while no live
 * pairing holds it, and a tab its page opens goes to it only once the pairing's rules hold that tab (`openedPlan`). */
export function isScoped(agent: string, list: readonly PairingItem[], grants: readonly { agent: string }[]): boolean {
  return (
    list.some(
      (pairing) => pairing.agent === agent && (pairing.device !== undefined || (pairing.sites?.length ?? 0) > 0),
    ) || grants.some((grant) => grant.agent === agent)
  );
}

/** Whether the extension may reload itself for an update: never while a pairing's tab is open, since a reload clears
 * the session rules that hold it. */
export function mayReload(openPairingTabs: readonly number[]): boolean {
  return openPairingTabs.length === 0;
}

// ---- which tabs are the pairing's -----------------------------------------------------------------------------------

/** A tab event the tab plan reads. `create`: the relay asks for a new tab of pairing `id`; `opened`: a pairing's tab
 * opened one (webNavigation.onCreatedNavigationTarget, or tabs.onCreated with its opener), its first address `url`, empty
 * while the browser does not say it; `closed`; `replaced`: the new id takes the old one's place (tabs.onReplaced);
 * `restored`: a tab the agent owns that the rules do not carry, after the extension reloaded or the browser restarted. */
export type TabEvent =
  | { kind: 'create'; id: string; url: string }
  | { kind: 'opened'; sourceTabId: number; tabId: number; url: string }
  | { kind: 'closed'; tabId: number }
  | { kind: 'replaced'; addedTabId: number; removedTabId: number }
  | { kind: 'restored'; id: string; tabId: number; url: string };

/** What the extension does for a tab event, in order. `create` makes the new tab at `about:blank`, whose id the later
 * steps name as `NEW_TAB`; `close` closes a tab, and with `orLost`, when it does not close, tells the relay that this
 * browser no longer holds that pairing; `give`: the tab goes to the agent and the relay hears of it, once its rules
 * hold it; `refuse`: nothing is done, and a new-tab ask fails with the words. */
export type TabStep =
  | { create: 'about:blank' }
  | { setRules: { id: string; tabIds: number[] } }
  | { navigate: { tabId: number; url: string } }
  | { close: number; orLost?: string }
  | { give: { tabId: number; agent: string } }
  | { pairEnd: { id: string; why: PairEndWhy } }
  | { refuse: string };

/** The id later steps give the tab a `create` step makes: no tab has it. */
export const NEW_TAB = 0;

/** A held pairing as the tab plan reads it. */
export type TabGrant = Pick<HeldGrant, 'id' | 'agent' | 'sites' | 'tabIds' | 'port'>;

/** The browser's own new-tab page: a tab of the person's, never a pairing's. */
const NEW_TAB_PAGE = /^(chrome|edge|brave):\/\/newtab\/?$/i;

/** Whether `host` is `site` or one of its subdomains, as the relay reads it (site-names.ts `covers`): an IP address or
 * a name with no dot covers itself alone. */
const covers = (site: string, host: string): boolean =>
  host === site || (!dotless(site) && !/^(?:\[|\d{1,3}(?:\.\d{1,3}){3}$)/.test(site) && host.endsWith(`.${site}`));

/** The host of an `http:` or `https:` address, or undefined. */
function webHost(url: string): string | undefined {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return undefined;
    return parsed.hostname.toLowerCase().replace(/\.$/, '');
  } catch {
    return undefined;
  }
}

/** Whether a tab's address is `about:blank` or an `http:` or `https:` address whose host is a kept site. */
export function inSites(sites: readonly Site[], url: string): boolean {
  if (isBlank(url)) return true;
  const host = webHost(url);
  return host !== undefined && sites.some((site) => covers(site.host, host));
}

/** Whether a pairing's tab may be at this address: on its sites, and not on the relay's own port (`+12`). */
function mayBeAt(grant: TabGrant, url: string): boolean {
  return inSites(grant.sites, url) && (grant.port === undefined || !new RegExp(onPort(grant.port)).test(url));
}

/** What a scoped agent reads when its new tab would go outside its sites (the relay's own words). */
function outside(grant: TabGrant, url: string): string {
  let named = webHost(url);
  if (named === undefined) {
    try {
      named = new URL(url).protocol;
    } catch {
      named = 'that address';
    }
  }
  return (
    `tabrika: ${grant.agent} may not open ${named}: its sites are ${sortedHosts(grant.sites).join(', ')}; ` +
    'ask the person for a new pairing that names it'
  );
}

const NOT_HELD_HERE =
  "tabrika: this browser holds no live pairing for this agent's sites: ask the person for a new pairing";

const withTab = (tabIds: readonly number[], tabId: number): number[] => [...tabIds.filter((id) => id !== tabId), tabId];

/** Which tabs are a pairing's: a tab is one only once its id is in that pairing's rules, and belongs to one pairing. */
export function tabPlan(event: TabEvent, grants: readonly TabGrant[]): TabStep[] {
  const holder = (tabId: number): TabGrant | undefined => grants.find(({ tabIds }) => tabIds.includes(tabId));
  const elsewhere = (tabId: number): string => `tabrika: tab ${tabId} belongs to another pairing`;
  switch (event.kind) {
    case 'create': {
      const grant = grants.find(({ id }) => id === event.id);
      if (grant === undefined) return [{ refuse: NOT_HELD_HERE }];
      if (event.url !== '' && !mayBeAt(grant, event.url)) return [{ refuse: outside(grant, event.url) }];
      const steps: TabStep[] = [
        { create: 'about:blank' },
        { setRules: { id: grant.id, tabIds: withTab(grant.tabIds, NEW_TAB) } },
      ];
      // made at a blank page already: the extension itself never sends a tab to one (blank.ts)
      if (webHost(event.url) !== undefined) steps.push({ navigate: { tabId: NEW_TAB, url: event.url } });
      return steps;
    }
    case 'opened': {
      const grant = holder(event.sourceTabId);
      if (grant === undefined || NEW_TAB_PAGE.test(event.url)) return [];
      const other = holder(event.tabId);
      if (other !== undefined && other.id !== grant.id) return [{ refuse: elsewhere(event.tabId) }];
      const steps: TabStep[] =
        other === undefined ? [{ setRules: { id: grant.id, tabIds: withTab(grant.tabIds, event.tabId) } }] : [];
      // Its first request may have gone before its rules applied: off the sites, it closes and the pairing ends.
      if (event.url !== '' && !mayBeAt(grant, event.url)) {
        steps.push({ close: event.tabId }, { pairEnd: { id: grant.id, why: 'a tab left its sites' } });
      }
      return steps;
    }
    case 'closed': {
      const grant = holder(event.tabId);
      if (grant === undefined) return [];
      return [{ setRules: { id: grant.id, tabIds: grant.tabIds.filter((id) => id !== event.tabId) } }];
    }
    case 'replaced': {
      const grant = holder(event.removedTabId);
      if (grant === undefined) return [];
      const other = holder(event.addedTabId);
      if (other !== undefined && other.id !== grant.id) return [{ refuse: elsewhere(event.addedTabId) }];
      const rest = grant.tabIds.filter((id) => id !== event.removedTabId);
      return [{ setRules: { id: grant.id, tabIds: withTab(rest, event.addedTabId) } }];
    }
    case 'restored': {
      const grant = grants.find(({ id }) => id === event.id);
      if (grant === undefined) return [{ refuse: NOT_HELD_HERE }];
      const other = holder(event.tabId);
      if (other !== undefined) return other.id === grant.id ? [] : [{ refuse: elsewhere(event.tabId) }];
      if (event.url !== '' && !mayBeAt(grant, event.url)) {
        return [{ refuse: `tabrika: tab ${event.tabId} is outside the pairing's sites` }];
      }
      return [{ setRules: { id: grant.id, tabIds: withTab(grant.tabIds, event.tabId) } }];
    }
  }
}

/** A tab a pairing's tab opened, as the extension handles it: the tab plan, then, when the tab went under the
 * pairing's rules and stays open, `give`: only then is it the agent's, and does the relay hear of it, so a popup never
 * reaches the agent before its rules hold. */
export function openedPlan(event: Extract<TabEvent, { kind: 'opened' }>, grants: readonly TabGrant[]): TabStep[] {
  const steps = tabPlan(event, grants);
  const taken = steps.find(
    (step): step is { setRules: { id: string; tabIds: number[] } } =>
      'setRules' in step && step.setRules.tabIds.includes(event.tabId),
  );
  const closed = steps.some((step) => 'close' in step && step.close === event.tabId);
  const agent = grants.find(({ id }) => id === taken?.setRules.id)?.agent;
  return agent === undefined || closed ? steps : [...steps, { give: { tabId: event.tabId, agent } }];
}

/** A tab plan whose steps failed (the browser refused a rule change): the tab the event brought closes, as a tab the
 * rules may not hold must, and if it does not close, the relay hears that this browser no longer holds its pairing
 * (`orLost`); a pairing's end the plan named still goes. Nothing for a closed tab, whose rules then name one tab too
 * many, nor for a new-tab ask, which fails to the relay. */
export function failedPlan(event: TabEvent, steps: readonly TabStep[]): TabStep[] {
  const tabId =
    event.kind === 'opened' || event.kind === 'restored'
      ? event.tabId
      : event.kind === 'replaced'
        ? event.addedTabId
        : undefined;
  const named = steps.find((step): step is { setRules: { id: string; tabIds: number[] } } => 'setRules' in step);
  const id = named?.setRules.id ?? (event.kind === 'restored' ? event.id : undefined);
  if (tabId === undefined || id === undefined) return [];
  return [{ close: tabId, orLost: id }, ...steps.filter((step) => 'pairEnd' in step)];
}

/** A tab an agent owns (by its owners record), with its address. */
export interface OwnedTab {
  tabId: number;
  agent: string;
  url: string;
}

/** An agent's tab the rules do not carry, after the extension reloaded or the browser restarted (and at each check):
 * taken under its live pairing's rules (`now`) when it is at `about:blank` or inside the sites, else closed, and if it
 * does not close the relay hears the pairing lost. Nothing for a tab no live pairing's agent owns, or one its pairing
 * carries; the `event` is what a failed step falls back on (`failedPlan`). */
export function restorePlan(
  grants: readonly HeldGrant[],
  tab: OwnedTab,
  now: number,
): { event: TabEvent; steps: TabStep[] } | undefined {
  const grant = grants.find((each) => each.agent === tab.agent && endOf(each) > now);
  if (grant === undefined) return undefined;
  const event: TabEvent = { kind: 'restored', id: grant.id, tabId: tab.tabId, url: tab.url };
  const steps = tabPlan(event, grants);
  if (steps.length === 0) return undefined;
  return { event, steps: steps.some((step) => 'refuse' in step) ? [{ close: tab.tabId, orLost: grant.id }] : steps };
}

/** The held pairings kept in storage, each field checked; anything else is dropped (and its pairing is then held by
 * none, so the relay runs none of its commands). A Write site allowed or asked about counts only when the pairing
 * names it Write; a pairing kept before 0.13.0 has none, so its Write sites start Read. A site permission counts only on
 * one of its sites; and a device that is none is dropped alone: the pairing's first changes are then answered on the
 * computer. */
export function heldGrantsIn(stored: unknown): HeldGrant[] {
  if (!Array.isArray(stored)) return [];
  const held: HeldGrant[] = [];
  for (const each of stored as unknown[]) {
    if (typeof each !== 'object' || each === null) continue;
    const { id, agent, sites, until, firstId, tabIds, writeAllowed, writeAsks, port, permissions, device } =
      each as Record<string, unknown>;
    if (typeof id !== 'string' || typeof agent !== 'string' || typeof until !== 'string') continue;
    if (!holdable(sites) || typeof firstId !== 'number' || !Number.isInteger(firstId)) continue;
    if (firstId < FIRST_ID || (firstId - FIRST_ID) % BLOCK !== 0) continue;
    if (held.some((grant) => grant.id === id || grant.firstId === firstId)) continue;
    const tabs = Array.isArray(tabIds) ? tabIds.filter((tab): tab is number => Number.isInteger(tab) && tab > 0) : [];
    const writes = new Set(sites.filter(({ write }) => write).map(({ host }) => host));
    const set = permissionsIn(permissions, sites);
    const by = deviceKept(device);
    held.push({
      id,
      agent,
      sites: sites.map(({ host, write }) => ({ host, write })),
      until,
      firstId,
      tabIds: tabs,
      writeAllowed: Array.isArray(writeAllowed)
        ? [
            ...new Set(writeAllowed.filter((host): host is string => typeof host === 'string' && writes.has(host))),
          ].sort()
        : [],
      writeAsks: writeAsksIn(writeAsks, writes),
      ...(typeof port === 'number' && Number.isInteger(port) && port > 0 && port < 65_536 ? { port } : {}),
      ...(set.length === 0 ? {} : { permissions: set }),
      ...(by === undefined ? {} : { device: by }),
    });
  }
  return held;
}

/** The device kept with a pairing, both of its names checked; undefined for anything else. */
function deviceKept(stored: unknown): DeviceRef | undefined {
  if (typeof stored !== 'object' || stored === null) return undefined;
  const { hub, credential } = stored as Record<string, unknown>;
  return isHubId(hub) && isCredential(credential) ? { hub, credential } : undefined;
}

const PERMISSION_FIELDS = {
  type: /^(?:location|notifications|camera|microphone|clipboard)$/,
  setting: /^(?:allow|block|ask)$/,
};

/** The site permissions kept with a pairing, each checked: one on an origin of its sites. */
function permissionsIn(stored: unknown, sites: readonly Site[]): SitePermission[] {
  if (!Array.isArray(stored)) return [];
  return (stored as unknown[]).filter((each): each is SitePermission => {
    if (typeof each !== 'object' || each === null) return false;
    const { type, origin, setting, at } = each as Record<string, unknown>;
    return (
      PERMISSION_FIELDS.type.test(String(type)) &&
      PERMISSION_FIELDS.setting.test(String(setting)) &&
      typeof origin === 'string' &&
      /^https?:/.test(origin) &&
      inSites(sites, origin) &&
      typeof at === 'number' &&
      Number.isFinite(at)
    );
  });
}

/** The first-write asks kept with a pairing, each checked: one per Write site of the pairing. */
function writeAsksIn(stored: unknown, writes: ReadonlySet<string>): WriteAsk[] {
  if (!Array.isArray(stored)) return [];
  const asks: WriteAsk[] = [];
  for (const each of stored as unknown[]) {
    if (typeof each !== 'object' || each === null) continue;
    const { site, at, answer } = each as Record<string, unknown>;
    if (typeof site !== 'string' || !writes.has(site) || typeof at !== 'number' || !Number.isFinite(at)) continue;
    if (answer !== undefined && answer !== 'refused' && answer !== 'no answer') continue;
    if (asks.some((ask) => ask.site === site)) continue;
    asks.push({ site, at, ...(answer === undefined ? {} : { answer }) });
  }
  return asks;
}

// ---- the first change on each Write site (0.13.0) ------------------------------------------------------------------
// A Write site starts with the Read rules. The first change an agent's tab starts on it, from the site's own page, that
// those rules block asks the person with a system notification; its click opens the card in a new tab, never by itself
// and never in one of the person's own tabs. Allow lifts the Read rules on that site for the rest of the pairing; Refuse
// keeps them; no answer in 5 minutes keeps them and asks again at the next such change, at most once in 10 minutes. The
// agent hears each answer, through the relay; the blocked request is not replayed: the agent does it again.

/** How long an ask waits for the person before it counts as no answer. */
export const ASK_MS = 5 * 60_000;
/** The least time between two asks about one site. */
export const ASK_AGAIN_MS = 10 * 60_000;

/** The error Chrome gives a request a rule (or another extension) blocked. */
export const BLOCKED = 'net::ERR_BLOCKED_BY_CLIENT';

/** What `webRequest.onErrorOccurred` says of a request that failed: its tab (-1 for none), method, address, the origin
 * of the page that started it (`initiator`, absent for the address bar), and the error. */
export interface BlockedRequest {
  tabId: number;
  method: string;
  url: string;
  initiator?: string | undefined;
  error: string;
}

/** The person's answer on the first-write card of `site`, or the end of its 5 minutes. */
export interface WriteAnswer {
  site: string;
  answer: 'allow' | 'refuse' | 'no answer';
}

/** What the agent hears of an ask, through the relay (`firstWriteAnswer`). */
export type WriteNotice =
  | { event: 'Tabrika.firstWriteAllowed'; site: string }
  | { event: 'Tabrika.firstWriteRefused'; site: string; reason: 'refused' | 'no answer' };

/** What the extension does for a first-write event, in order. `hold`: keep the pairing as changed; `setRules`: its rules
 * on these tabs again (the Read rules lifted from an allowed site); `ask`: show the notification `text`, whose click
 * opens the card, wait `ASK_MS`, and tell the relay `firstWriteAsk`; `notify`: tell the relay the answer
 * (`firstWriteAnswer`), which tells the agent, and close the notification and its wait; `wait`: the wait of an open ask
 * again, ending at `when` (ms since the epoch), as the worker starts (`writeAsksStartPlan`). */
export type FirstWriteStep =
  | { hold: HeldGrant }
  | { setRules: { id: string; tabIds: number[] } }
  | { ask: { site: string; text: string } }
  | { notify: WriteNotice }
  | { wait: { site: string; when: number } };

/** The words of the notification, and of the card, before an agent's first change on a site. */
export function firstWriteText(agent: string, site: string): string {
  return `${agent} wants to change things on ${site} (save, edit, delete). Until now it could only look.`;
}

/** The methods a Read site takes, which its rules never block: no ask for them. */
const READ_METHOD = /^(get|head|options)$/i;

/** The pairing's sites that cover the host of `url`, or none for an address that is not `http:` or `https:`. */
function sitesOver(grant: HeldGrant, url: string): Site[] {
  const host = webHost(url);
  return host === undefined ? [] : grant.sites.filter((site) => covers(site.host, host));
}

/** The most specific of these Write sites the person has not allowed yet. */
function firstNotAllowed(grant: HeldGrant, sites: readonly Site[]): string | undefined {
  const waiting = sites.filter((site) => !grant.writeAllowed.includes(site.host));
  return waiting.sort((a, b) => b.host.length - a.host.length)[0]?.host;
}

/** The Write site a blocked change asks about. Only a page of one of the pairing's Write sites, allowed or not yet,
 * asks: a page under a Read site (whose rules block what it starts whatever the person allows), one outside the sites,
 * and none (absent, `null`, not `http:` or `https:`) ask nothing. It asks about the Write site of the address the change
 * went to, the most specific one not allowed yet, none when a Read site covers that address too; once the address takes
 * changes, it asks about the page's own Write site not allowed yet, whose Read rules (`+4`) still block what it starts. */
function askedSite(grant: HeldGrant, url: string, initiator: string | undefined): string | undefined {
  const page = initiator === undefined ? [] : sitesOver(grant, initiator);
  if (page.length === 0 || page.some((site) => !site.write)) return undefined;
  const target = sitesOver(grant, url);
  if (target.length === 0 || target.some((site) => !site.write)) return undefined;
  return firstNotAllowed(grant, target) ?? firstNotAllowed(grant, page);
}

/** A first-write event of a pairing at `now`: a blocked request from one of its tabs (`webRequest.onErrorOccurred`), or
 * the person's answer, or the end of the ask's 5 minutes. A request asks only when it is not GET, HEAD or OPTIONS, came
 * from a tab of this pairing, was blocked (`BLOCKED`), and was started by a page of one of its Write sites, about the
 * Write site `askedSite` names; and only when no ask of that site is open, it was not refused, and the last ask was at
 * least `ASK_AGAIN_MS` ago. An open ask past its 5 minutes counts as no answer first (its wait may have been lost). An
 * answer counts only while its ask is open; a pairing past its end asks nothing. */
export function firstWritePlan(grant: HeldGrant, event: BlockedRequest | WriteAnswer, now: number): FirstWriteStep[] {
  if (!(endOf(grant) > now)) return [];
  if ('answer' in event) return answerPlan(grant, event, now);
  if (event.error !== BLOCKED || READ_METHOD.test(event.method) || !grant.tabIds.includes(event.tabId)) return [];
  const site = askedSite(grant, event.url, event.initiator);
  if (site === undefined) return [];
  const before = grant.writeAsks.find((ask) => ask.site === site);
  if (before?.answer === 'refused') return [];
  let asks = grant.writeAsks;
  const lost: FirstWriteStep[] = [];
  if (before !== undefined && before.answer === undefined) {
    if (now < before.at + ASK_MS) return [];
    // its wait was lost: it ends as no answer now, and the agent hears so
    asks = asks.map((ask) => (ask.site === site ? { ...ask, answer: 'no answer' as const } : ask));
    lost.push({ notify: { event: 'Tabrika.firstWriteRefused', site, reason: 'no answer' } });
  }
  if (before !== undefined && now < before.at + ASK_AGAIN_MS) {
    return lost.length === 0 ? [] : [{ hold: { ...grant, writeAsks: asks } }, ...lost];
  }
  const writeAsks = [...asks.filter((ask) => ask.site !== site), { site, at: now }];
  return [{ hold: { ...grant, writeAsks } }, ...lost, { ask: { site, text: firstWriteText(grant.agent, site) } }];
}

/** The answer to an open ask: Allow lifts the Read rules on its site, Refuse keeps them for the pairing, and no answer
 * (only once `ASK_MS` passed) keeps them until the next ask; the agent hears which. */
function answerPlan(grant: HeldGrant, { site, answer }: WriteAnswer, now: number): FirstWriteStep[] {
  const open = grant.writeAsks.find((ask) => ask.site === site && ask.answer === undefined);
  if (open === undefined || grant.writeAllowed.includes(site)) return [];
  if (answer === 'allow') {
    const held: HeldGrant = {
      ...grant,
      writeAllowed: [...grant.writeAllowed, site].sort(),
      writeAsks: grant.writeAsks.filter((ask) => ask.site !== site),
    };
    return [
      { hold: held },
      { setRules: { id: grant.id, tabIds: [...grant.tabIds] } },
      { notify: { event: 'Tabrika.firstWriteAllowed', site } },
    ];
  }
  if (answer === 'no answer' && now < open.at + ASK_MS) return [];
  const reason = answer === 'refuse' ? 'refused' : 'no answer';
  const writeAsks = grant.writeAsks.map((ask): WriteAsk => (ask.site === site ? { ...ask, answer: reason } : ask));
  return [{ hold: { ...grant, writeAsks } }, { notify: { event: 'Tabrika.firstWriteRefused', site, reason } }];
}

/** The open asks of a live pairing when the worker starts, since Chrome clears every alarm when the extension updates:
 * one whose 5 minutes passed ends as no answer now (the agent hears so, and its cards say it ended); the others wait
 * again for the time they have left. A pairing past its end asks nothing: its end closes it (`startPlan`). */
export function writeAsksStartPlan(grant: HeldGrant, now: number): FirstWriteStep[] {
  if (!(endOf(grant) > now)) return [];
  const open = grant.writeAsks.filter((ask) => ask.answer === undefined);
  const ended = new Set(open.filter((ask) => now >= ask.at + ASK_MS).map(({ site }) => site));
  const steps: FirstWriteStep[] = [];
  if (ended.size > 0) {
    const writeAsks = grant.writeAsks.map(
      (ask): WriteAsk => (ask.answer === undefined && ended.has(ask.site) ? { ...ask, answer: 'no answer' } : ask),
    );
    steps.push({ hold: { ...grant, writeAsks } });
    for (const site of ended) steps.push({ notify: { event: 'Tabrika.firstWriteRefused', site, reason: 'no answer' } });
  }
  for (const { site, at } of open) if (!ended.has(site)) steps.push({ wait: { site, when: at + ASK_MS } });
  return steps;
}

/** The id of a first-write notification, which names its pairing and site, so that its click finds them after the
 * worker slept; and the alarm at the end of its 5 minutes, the same way. */
export const WRITE_NOTICE = 'tabrika-first-write:';

/** The notification (or alarm) id of the ask about `site` in pairing `id`. */
export const writeNoticeId = (id: string, site: string): string => `${WRITE_NOTICE}${id} ${site}`;

/** A pairing id and a site, as a notification's id or a card's address names them; undefined for anything else. */
const askNamed = (id: string | undefined, site: string | undefined): { id: string; site: string } | undefined =>
  id !== undefined && site !== undefined && /^[A-Za-z0-9_-]{22}$/.test(id) && HOST.test(site)
    ? { id, site }
    : undefined;

/** The pairing and site a first-write notification's (or alarm's) id names, or undefined for any other id. */
export function writeNoticeOf(noticeId: string): { id: string; site: string } | undefined {
  if (!noticeId.startsWith(WRITE_NOTICE)) return undefined;
  const [id, site, ...rest] = noticeId.slice(WRITE_NOTICE.length).split(' ');
  return rest.length > 0 ? undefined : askNamed(id, site);
}

/** What a first-write card's address carries after the extension's page, before the pairing id and the site. */
const WRITE_CARD = '#write/';

/** The address of the first-write card of the ask about `site` in pairing `id`, on the extension's page `page`. It names
 * them (neither is a secret), so that a card left open while the worker restarted, the extension updated or the browser
 * restarted reads how its ask stands, not a lost link. */
export const writeCardAddress = (page: string, id: string, site: string): string => `${page}${WRITE_CARD}${id}/${site}`;

/** The pairing and site the address of a first-write card on `page` names, or undefined for any other address. */
export function writeCardOf(url: string | undefined, page: string): { id: string; site: string } | undefined {
  if (url === undefined || !url.startsWith(`${page}${WRITE_CARD}`)) return undefined;
  const [id, site, ...rest] = url.slice(page.length + WRITE_CARD.length).split('/');
  return rest.length > 0 ? undefined : askNamed(id, site);
}

/** What a first-write card shows. */
export type WriteCardState = Extract<
  PairPrompt['state'],
  'first-write' | 'allowed' | 'refused' | 'expired' | 'unknown'
>;

/** What a first-write card about `site` says of its ask at `now`: `first-write` while it is open (it may be answered),
 * else how it ended: `allowed`, `refused`, `expired` (no answer in 5 minutes, or no ask kept), or `unknown` once the
 * pairing ended, is not held here, or does not name `site` Write. */
export function writeCardState(grant: HeldGrant | undefined, site: string, now: number): WriteCardState {
  if (grant === undefined || !(endOf(grant) > now)) return 'unknown';
  if (!grant.sites.some((each) => each.host === site && each.write)) return 'unknown';
  if (grant.writeAllowed.includes(site)) return 'allowed';
  const ask = grant.writeAsks.find((each) => each.site === site);
  if (ask === undefined) return 'expired';
  return ask.answer === undefined ? 'first-write' : ask.answer === 'refused' ? 'refused' : 'expired';
}

/** Whether a pairing's ask about `site` is open: its card may be answered. */
export function writeAskOpen(grant: { writeAsks: readonly WriteAsk[] } | undefined, site: string): boolean {
  return grant?.writeAsks.some((ask) => ask.site === site && ask.answer === undefined) === true;
}

/** What an Allow on a first-write card does now (0.13.1), from the relay link and the check at Allow as this
 * connection's lists said it. The relay alone knows whether its check is on (what a worker heard of it is gone after a
 * restart), so an Allow never lifts the Read rules itself: it asks the relay (`ask`, `firstWriteConfirm`), and the rules
 * lift only on its `firstWriteConfirmed`, which it sends at once while the check is off; the card says the computer
 * asks (`confirming`) while the relay's list said the check is on, else that it waits for the relay (`holding`). While
 * the link is down, or before this connection's first list, the card holds the Allow (`hold`), which asks with that
 * list. A list with no `osCheck` comes from a relay older than 0.13.1, which has no check and does not know the ask: the
 * Allow counts as it did there (`allow`). */
export function writeAllowPlan(
  link: { up: boolean; listed: boolean },
  osCheck: OsCheck | undefined,
):
  | { kind: 'ask'; state: Extract<PairPrompt['state'], 'confirming' | 'holding'> }
  | { kind: 'hold'; state: 'holding' }
  | { kind: 'allow' } {
  if (!link.up || !link.listed) return { kind: 'hold', state: 'holding' };
  if (osCheck === undefined) return { kind: 'allow' };
  return { kind: 'ask', state: osCheck.on === true ? 'confirming' : 'holding' };
}
