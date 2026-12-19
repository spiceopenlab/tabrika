// The browser's hold on a pairing that names its sites (0.11.0): the rules that keep the agent's tabs to its sites,
// which tabs are the pairing's, and when the rules are set, checked and dropped. Plain data and no browser call here,
// so the tests run it in Node; background.ts applies the rules as session rules of chrome.declarativeNetRequest, one
// change at a time. Each rule carries the pairing's tab ids, so the person's own tabs, other profiles and the
// extension's own connections get none of them.
import type { PairEndWhy, PairingItem, Site } from './protocol.ts';

/** The first rule id of the lowest block; each pairing takes the block of `BLOCK` ids from its `firstId`. */
export const FIRST_ID = 1000;
export const BLOCK = 16;
/** A block wins over a header edit (Chrome applies the matching rule of the highest priority). */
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
 * name with no dot, `localhost.localdomain`, `home.arpa` or a name under `.localhost`, `.local`, `.lan`, `.internal` or
 * `.home.arpa`; an IPv4 address in 0/8, 127/8, 10/8, 172.16/12, 192.168/16, 169.254/16 or 100.64/10; the IPv6 loopback,
 * unspecified, fc00::/7 and fe80::/10 addresses, and every IPv4-mapped one. RE2, Chrome's syntax for `regexFilter`: no
 * lookaround, no backreference, and short (Chrome refuses a regex that compiles too large). Chrome writes a host in
 * lower case, an IPv4 address in dotted decimal and an IPv6 address compressed, before a rule reads it. */
export const LOCAL_ADDRESS =
  '^[a-z][a-z0-9+.-]*://(?:[^/?#]*@)?(?:' +
  '[^/?#:@.\\[]+|(?:[^/?#:@]*\\.)?(?:localhost|local|lan|internal|home\\.arpa|localhost\\.localdomain)|' +
  '(?:0|10|127)\\.[0-9.]+|192\\.168\\.[0-9.]+|172\\.(?:1[6-9]|2[0-9]|3[01])\\.[0-9.]+|169\\.254\\.[0-9.]+|' +
  '100\\.(?:6[4-9]|[7-9][0-9]|1[01][0-9]|12[0-7])\\.[0-9.]+|' +
  '\\[(?:::1?|::ffff:[0-9a-f:.]+|f[cd][0-9a-f]{2}:[0-9a-f:.]*|fe[89ab][0-9a-f]:[0-9a-f:.]*)\\]' +
  ')\\.?(?::[0-9]+)?(?:[/?#]|$)';

/** A response that asks the browser to save it as a file: its `content-disposition` starts with `attachment`, in any
 * case (Chrome matches a header's values without case). */
const ATTACHMENT = [{ header: 'content-disposition', values: ['attachment*'] }];

export interface RuleCondition {
  tabIds: number[];
  resourceTypes: ResourceType[];
  excludedRequestDomains?: string[];
  requestDomains?: string[];
  initiatorDomains?: string[];
  excludedRequestMethods?: ('get' | 'head' | 'options')[];
  regexFilter?: string;
  /** Matches a response with one of these headers, each value a case-blind pattern with `*` (Chrome 128 and later). */
  responseHeaders?: { header: string; values: string[] }[];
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
 * tabs its rules carry now, which mean nothing after the browser restarts or the extension reloads. */
export interface HeldGrant {
  id: string;
  agent: string;
  sites: Site[];
  until: string;
  firstId: number;
  tabIds: number[];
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
 * `+6`: sockets to and from a Read site, which a method does not hold; `+7`: anything to a local or private address;
 * `+8`: a page or frame a site sends as a file to save, since Chrome may refuse the relay's download ban to an
 * extension's debugger. */
export function rulesFor(
  grant: { sites: readonly Site[] },
  at: { firstId: number; tabIds: readonly number[] },
): Rule[] {
  const tabIds = [...new Set(at.tabIds)].sort((a, b) => a - b);
  if (tabIds.length === 0) return [];
  const { firstId } = at;
  const sites = sortedHosts(grant.sites);
  const read = sortedHosts(grant.sites.filter(({ write }) => !write));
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
  rules.push(
    block(firstId + 7, { resourceTypes: [...ALL_TYPES], regexFilter: LOCAL_ADDRESS }),
    block(firstId + 8, {
      resourceTypes: ['main_frame', 'sub_frame'],
      responseHeaders: ATTACHMENT.map(({ header, values }) => ({ header, values: [...values] })),
    }),
  );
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

/** Whether the rules read back hold the pairing on each of its open tabs: each rule it needs is there as built. A
 * pairing with no open tab needs none. */
export function rulesHold(
  grant: { sites: readonly Site[]; firstId: number },
  readBack: readonly ReadRule[],
  tabIds: readonly number[],
): boolean {
  return rulesFor(grant, { firstId: grant.firstId, tabIds }).every((want) => {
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
 * storage) as kept; after a browser restart or an extension reload, with no tab ids, which then mean nothing. */
export function grantsAtStart(stored: unknown, sameSession: boolean): HeldGrant[] {
  const held = heldGrantsIn(stored);
  return sameSession ? held : held.map((grant) => ({ ...grant, tabIds: [] }));
}

/** Whether a relay's list item names sites the rules can hold. */
const holdable = (sites: unknown): sites is Site[] =>
  Array.isArray(sites) &&
  sites.length > 0 &&
  sites.every((site: unknown) => {
    if (typeof site !== 'object' || site === null) return false;
    const { host, write } = site as { host?: unknown; write?: unknown };
    return typeof host === 'string' && /^[a-z0-9.-]+$/.test(host) && typeof write === 'boolean';
  });

/** The relay's list of this profile's live pairings: a held pairing it omits closes its tabs, then drops its rules; a
 * new one that names its sites is kept, with the lowest free block and an alarm at its end. A pairing that names no
 * sites gets no rules. */
export function pairingsPlan(grants: readonly HeldGrant[], list: readonly PairingItem[], now: number): GrantStep[] {
  const listed = new Set(list.map(({ id }) => id));
  const steps: GrantStep[] = [];
  for (const grant of grants) if (!listed.has(grant.id)) steps.push(...closePlan(grant.id));
  const kept = grants.filter(({ id }) => listed.has(id));
  // A block stays taken while its pairing's record does: an ended pairing whose tab did not close keeps its rules.
  const taken: HeldGrant[] = [...grants];
  for (const { id, agent, until, sites } of list) {
    if (grants.some((grant) => grant.id === id) || !holdable(sites)) continue;
    const when = Date.parse(until);
    if (!(when > now)) continue;
    const grant: HeldGrant = {
      id,
      agent,
      sites: [...sites].sort((a, b) => (a.host < b.host ? -1 : a.host > b.host ? 1 : 0)),
      until,
      firstId: nextFirstId(taken),
      tabIds: [],
    };
    kept.push(grant);
    taken.push(grant);
    steps.push({ hold: grant }, { alarm: { id, when } });
  }
  return steps;
}

/** At each connection to the relay, on each relay list, when site access comes back and every minute: rules not on the
 * profile's rule list are removed; a pairing past its end (`now`) whose alarm has not come yet ends as at its alarm, its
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
  const stray = readBack.map(({ id }) => id).filter((id) => id >= FIRST_ID && !blocks.has(id));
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

/** A pairing checked after its rules were set (the `grantHeld` step), from a fresh read back: held (a `grantHeld` the
 * relay is told at once), with site access and its rules on each of its open tabs; else its tabs close and the relay
 * hears it lost. Nothing the connection already heard (`said`) is said again. */
export function heldPlan(
  grant: { id: string; sites: readonly Site[]; firstId: number },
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

/** Whether an agent's pairing names its sites, by the relay's last list or the pairings held: its new tabs then go
 * through the tab plan, none opens while no live pairing holds it, and a tab its page opens goes to it only once the
 * pairing's rules hold that tab (`openedPlan`). */
export function isScoped(agent: string, list: readonly PairingItem[], grants: readonly { agent: string }[]): boolean {
  return (
    list.some((pairing) => pairing.agent === agent && (pairing.sites?.length ?? 0) > 0) ||
    grants.some((grant) => grant.agent === agent)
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
export type TabGrant = Pick<HeldGrant, 'id' | 'agent' | 'sites' | 'tabIds'>;

/** The browser's own new-tab page: a tab of the person's, never a pairing's. */
const NEW_TAB_PAGE = /^(chrome|edge|brave):\/\/newtab\/?$/i;

const covers = (site: string, host: string): boolean => host === site || host.endsWith(`.${site}`);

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
  if (url.split('#')[0] === 'about:blank') return true;
  const host = webHost(url);
  return host !== undefined && sites.some((site) => covers(site.host, host));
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
      if (event.url !== '' && !inSites(grant.sites, event.url)) return [{ refuse: outside(grant, event.url) }];
      const steps: TabStep[] = [
        { create: 'about:blank' },
        { setRules: { id: grant.id, tabIds: withTab(grant.tabIds, NEW_TAB) } },
      ];
      if (event.url !== '' && event.url !== 'about:blank') steps.push({ navigate: { tabId: NEW_TAB, url: event.url } });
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
      if (event.url !== '' && !inSites(grant.sites, event.url)) {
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
      if (event.url !== '' && !inSites(grant.sites, event.url)) {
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
 * none, so the relay runs none of its commands). */
export function heldGrantsIn(stored: unknown): HeldGrant[] {
  if (!Array.isArray(stored)) return [];
  const held: HeldGrant[] = [];
  for (const each of stored as unknown[]) {
    if (typeof each !== 'object' || each === null) continue;
    const { id, agent, sites, until, firstId, tabIds } = each as Record<string, unknown>;
    if (typeof id !== 'string' || typeof agent !== 'string' || typeof until !== 'string') continue;
    if (!holdable(sites) || typeof firstId !== 'number' || !Number.isInteger(firstId)) continue;
    if (firstId < FIRST_ID || (firstId - FIRST_ID) % BLOCK !== 0) continue;
    if (held.some((grant) => grant.id === id || grant.firstId === firstId)) continue;
    const tabs = Array.isArray(tabIds) ? tabIds.filter((tab): tab is number => Number.isInteger(tab) && tab > 0) : [];
    held.push({
      id,
      agent,
      sites: sites.map(({ host, write }) => ({ host, write })),
      until,
      firstId,
      tabIds: tabs,
    });
  }
  return held;
}
