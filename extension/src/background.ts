// The Tabrika extension: a thin, privileged transport. It attaches the debugger to tabs, runs Chrome DevTools Protocol
// commands, opens and closes background tabs, and reports what happens. The relay decides everything else.

import {
  ENDED_STATES,
  localTabs,
  lostPairPages,
  PAIR_PAGE,
  type PairTab,
  pairTabs,
  tellPage,
  watchCardTabs,
  writeTabs,
} from './allow-tabs.js';
import { BlankPages, STEP } from './blank.js';
import { isBlank } from './blank-address.js';
import { BUILD } from './build.js';
import { DeviceAllows } from './device-allows.js';
import { Devices, devicesFailed } from './device-door.js';
import { DeviceWrites } from './device-writes.js';
import { claim, claimsOf, DOWNLOAD_CLOCK_SLACK_MS, pickDownload } from './downloads.js';
import { addressOf, countDrop, type PageDrops } from './drops.js';
import { FirstTicks } from './first-ticks.js';
import { FirstWrites } from './first-write.js';
import {
  accessLostPlan,
  alarmPlan,
  blockIds,
  closePlan,
  connectPlan,
  failedPlan,
  type GrantStep,
  grantsAtStart,
  type HeldGrant,
  heldEvent,
  heldPlan,
  inSites,
  isScoped,
  mayReload,
  NEW_TAB,
  openedPlan,
  openTabsOf,
  pairingsPlan,
  restorePlan,
  rulesFor,
  startPlan,
  type TabEvent,
  type TabStep,
  tabPlan,
  whenClosedPlan,
  writeCardOf,
  writeNoticeOf,
} from './grant-rules.js';
import type { HomeParts, HomeState, HomeStep } from './home.js';
import { HOME_PAGE, Home, notOpened, typedName } from './home-door.js';
import { Hubs, hubWords, keptFailed } from './hub-door.js';
import { AGENTS_KEY, followKeys, storedAgents } from './key-store.js';
import {
  type ForgetStep,
  forgetPlan,
  forget as forgetSaved,
  isSaved,
  type KnownAgent,
  listAgents,
  nameFree,
  OWED_FORGETS_KEY,
  owedForgetsIn,
  owedForgetsPlan,
} from './known-agents.js';
import { attachWithin, DEBUGGER_LIMIT_MS, SCRIPT_LIMIT_MS, within } from './limit.js';
import { LinkKeys } from './link-keys.js';
import { everyTab, LocalNames, NONE_KEPT } from './local-agents.js';
import {
  ACCESS_ITEM,
  askOf,
  cardAllowed,
  cardOpen,
  EVERY_ITEM,
  endedBy,
  forgotAsker,
  forgotBy,
  forgotKey,
  grantFrom,
  HOME_ITEM,
  isAgentName,
  menuItems,
  namesSites,
  newInstallId,
  OS_CHECK_ITEM,
  offersDifferent,
  ownPageTab,
  type PagePrompt,
  pairingLinkIn,
  takesCode,
  typedCode,
  vouchedPrompt,
} from './pairing.js';
import {
  agentsGroups,
  holdsAtOnce,
  leavesAgentsGroup,
  marksOpened,
  mayShowConsent,
  NO_GROUP,
  openedBy,
} from './person-tabs.js';
import {
  type Command,
  type ExtensionMessage,
  type Hub,
  type Operations,
  type OsCheck,
  type PairingItem,
  type PairPrompt,
  PROTOCOL,
  type Request,
  type SavedFile,
  type SitePermissionChange,
  type SitePermissionSetting,
  type SitePermissionType,
  type Target,
} from './protocol.js';
import { AgentDownloads, bubbleQuiet } from './quiet.js';
import {
  type CurrentSetting,
  changedOrigins,
  PERMISSION_TYPES,
  type PermissionSteps,
  patternOf,
  permissionPlan,
  restoredPermissions,
  type SitePermission,
} from './site-permissions.js';
import { fromStore } from './store-copy.js';

/** The native messaging host that pipes messages to the relay (installed by setup: src/setup/files.ts). */
const HOST = 'dev.tabrika';
const RETRY_MIN_MS = 1_000;
const RETRY_MAX_MS = 30_000;
/** Reconnects when the service worker was stopped while it waited to retry. */
const RECONNECT_ALARM = 'reconnect';
/** chrome.storage.local key: which agent owns each tab (see Owners). Local, so an extension reload keeps it. */
const OWNERS_KEY = 'owners';
/** Whether the debugger can attach to a tab at this address. */
const debuggable = (url: string): boolean => /^(https?|file):/.test(url) || isBlank(url);

let port: chrome.runtime.Port | undefined;
let retryMs = RETRY_MIN_MS;
/** The tabs this extension's debugger is attached to. */
const attached = new Set<number>();
/** The agents of this computer connected now that see every tab, as the relay said last (0.32.0). */
let seeing: readonly string[] = [];
/** The agents' tabs this extension is closing itself (`removeOwn`), until each is gone. */
const closing = new Set<number>();
/** What keeps every page an agent works in away from the extension's own origin (blank.ts). */
const blanks = new BlankPages(
  (session, method, params) => chrome.debugger.sendCommand(session, method, params),
  chrome.runtime.getURL(''),
);
/** The attach or detach running on each tab: one at a time, so they never cross. */
const tabTurns = new Map<number, Promise<void>>();
/** The active tab of each window, to give the focus back when a page in an agent tab opens a tab in front. */
const activeTabs = new Map<number, number>();
/** Changes to the agents' groups and to who owns which tab, one at a time, so two new tabs never create two groups. */
let ownersTurn = Promise.resolve();
/** Reads of the tabs' state for the relay, one at a time, in order (see inReadTurn). */
let readTurn: Promise<unknown> = Promise.resolve();
/** Whether this connection's first list of pairings came yet: the Forgets owed to the relay go again with it. */
let listedOnce = false;
/** The sites whose second question the person's own tick skips, by link (0.19.0). */
const firstTicks = new FirstTicks();

function connect(): void {
  if (port) return;
  port = chrome.runtime.connectNative(HOST);
  said = {}; // a new connection has heard nothing of the pairings' rules
  listedOnce = false; // nor of the Forgets owed to the relay
  port.onMessage.addListener((request: Request) => void handle(request));
  port.onDisconnect.addListener(() => {
    console.warn('tabrika: relay link closed:', chrome.runtime.lastError?.message ?? 'host exited');
    port = undefined;
    linkLost = true;
    seeing = [];
    osAsking = false;
    said = {};
    relayPort = undefined;
    hubs.lost();
    devices.lost();
    linkKeys.clear();
    deviceAllows.lost();
    deviceWrites.lost();
    lostPairPages();
    // a first-write Allow the relay was asked about and has not answered waits for the next connection (0.13.1)
    inGrantsTurn(() => firstWrites.holdConfirms()).catch(grantsFailed);
    void showPairings([]);
    void detachAll();
    setTimeout(connect, retryMs);
    retryMs = Math.min(retryMs * 2, RETRY_MAX_MS);
  });
  const kept = locals.read().catch(() => NONE_KEPT);
  void Promise.all([profileName(), installId(), kept, fromStore()]).then(([profile, install, { stopped }, store]) =>
    send({
      event: 'hello',
      browser: browserName(),
      userAgent: navigator.userAgent,
      version: chrome.runtime.getManifest().version,
      build: BUILD,
      profile,
      ...(install === '' ? {} : { install }),
      ...(stopped.length === 0 ? {} : { stopped }),
      protocol: PROTOCOL,
      ...(store ? { store } : {}),
    }),
  );
}

/** This profile's install id, made on first use: pairings bind to it. Empty when storage fails, and then this
 * profile cannot accept a pairing. */
async function installId(): Promise<string> {
  try {
    const { install } = await chrome.storage.local.get('install');
    if (typeof install === 'string' && /^[A-Za-z0-9_-]{22}$/.test(install)) return install;
    const made = newInstallId((bytes) => crypto.getRandomValues(bytes));
    await chrome.storage.local.set({ install: made });
    return made;
  } catch {
    return '';
  }
}

/** The account this browser profile is signed in to; else a short name kept for the profile (a browser with no
 * accounts, or one not signed in), so that each profile with Tabrika is a browser of its own to agents. */
async function profileName(): Promise<string> {
  try {
    // A browser may lack the API (Brave has no Google sign-in) or the account: then the kept name.
    const { email } = await chrome.identity.getProfileUserInfo({ accountStatus: 'ANY' });
    if (email) return email;
  } catch {
    // none
  }
  try {
    const { profileName: kept } = await chrome.storage.local.get('profileName');
    if (typeof kept === 'string' && kept !== '') return kept;
    const made = `profile ${crypto.randomUUID().slice(0, 4)}`;
    await chrome.storage.local.set({ profileName: made });
    return made;
  } catch {
    return ''; // the hello goes without a profile rather than not at all
  }
}

/** Posts to the relay; a message sent while the port is down is lost (a Forget keeps what it owes: settleForgets; a
 * first-write ask or answer waits for the next connection: first-write.ts). */
function send(message: ExtensionMessage): void {
  port?.postMessage(message);
}

async function handle(request: Request): Promise<void> {
  retryMs = RETRY_MIN_MS; // the relay answered: the link works
  try {
    send({ id: request.id, result: await perform(request) });
  } catch (error) {
    send({ id: request.id, error: error instanceof Error ? error.message : String(error) });
  }
}

async function perform(request: Request): Promise<unknown> {
  switch (request.op) {
    case 'listTargets':
      return listTargets();
    case 'openTab':
      return openTab(request.agent, request.url);
    case 'closeTab':
      await chrome.tabs.remove(request.tabId);
      return null;
    case 'attach':
      return attach(request.tabId);
    case 'detach':
      await detach(request.tabId);
      return null;
    case 'command':
      return command(request);
    case 'findDownload':
      return findDownload(request.url, request.startedAfter);
    case 'reload':
      return reloadFor(request.version, request.build);
    case 'pairPrompt':
      await showPrompt(request);
      return null;
    case 'pairings':
      relayPort = request.port;
      hubsHeard(request);
      devices.heard(request).catch(devicesFailed);
      await checkHeard(request.osCheck);
      osAsking = false; // the list comes once the relay took a change of the check, or refused it
      // the Forgets the relay may not have heard go again with this connection's first list, until it lists them no more
      settleForgets(request.list, !listedOnce).catch((error: unknown) =>
        console.warn('tabrika: the Forgets owed to the relay were not settled:', error),
      );
      if (!listedOnce) {
        listedOnce = true;
        firstWrites.sendOwed();
        // then the first-write Allows held for the relay (0.13.1), each asked now
        inGrantsTurn(() => firstWrites.sendHeldConfirms()).catch(grantsFailed);
      }
      await showPairings(request.list);
      // a first-write card that said the computer cannot ask asks again once the check is off (0.13.1)
      if (osCheck?.on !== true) inGrantsTurn(() => firstWrites.cardsAgain()).catch(grantsFailed);
      // Each connection starts with this list: the rules of the pairings it names are checked, then said held.
      holdPairings(request.list, request.port).catch(grantsFailed);
      return null;
    case 'localAsk':
      return locals.ask(request.agent, request.all, request.ask !== false, request.asker, request.ending === true);
    case 'everyTab':
      seeing = request.agents.filter(isAgentName);
      home.moved();
      return null;
    case 'closeTabs':
      // The relay ended the pairing: its tabs close, then its rules go once none is left; the answer says they are
      // closed, or fails naming those left, which keep their rules (the relay then closes them itself too).
      await inGrantsTurn(async () => {
        await applyGrantSteps(closePlan(request.pairing));
        const left = await pairingTabs(request.pairing);
        if (left.length > 0) throw new Error(`tabrika: tabs ${left.join(', ')} of the pairing did not close`);
      });
      return null;
    case 'hubChanged':
      await hubs.answered(request);
      return null;
    case 'deviceHello':
      return devices.hello(request);
    case 'deviceKnock':
      return devices.knock(request);
    case 'deviceChanged':
      devices.answered(request);
      return null;
    case 'inviteOver':
      devices.over(request);
      return null;
    case 'deviceEntered':
      return deviceAllows.entered(request);
    case 'deviceOpened':
      return deviceAllows.opened(request);
    case 'deviceNonce':
      return deviceAllows.nonce(request);
    case 'deviceAllow':
      return deviceAllows.allow(request);
    case 'deviceWrites':
      return deviceWrites.open(request);
    case 'deviceWrite':
      return deviceWrites.answer(request);
    case 'signExporter':
      return linkKeys.sign(request);
    case 'nameCheck':
      return linkKeys.nameCheck(request);
    case 'lookupAgain':
      // asked as the relay records an Allow: a key forgotten since its card opened pairs nothing
      return { saved: await isSaved(agentStore, request.fingerprint) };
    case 'firstWriteConfirmed':
      await inGrantsTurn(() => firstWrites.relayAnswered(request.pairing, request.site, request.result));
      return null;
    case 'sitePermission':
      return inGrantsTurn(() => changeSitePermission(request.pairing, request.change));
  }
}

/** Reloads the extension from its folder when the relay runs newer code there, so an update needs no click: never while
 * a tab is debugged (its agent would lose it), and once per version, so a folder whose manifest still says an older
 * version cannot make it reload again and again. A copy from the store never does: its updates are the store's. */
async function reloadFor(version: string, build?: string): Promise<boolean | 'stale'> {
  if (attached.size > 0 || (await fromStore())) return false;
  // A reload clears the session rules that hold a pairing's tabs: never while one is open.
  if (!mayReload(await inGrantsTurn(async () => grants.flatMap(({ tabIds }) => tabIds)))) return false;
  const { reloadedFor } = (await chrome.storage.local.get('reloadedFor')) as { reloadedFor?: string };
  if (reloadedFor === version) return build !== undefined && build !== BUILD ? 'stale' : false;
  await chrome.storage.local.set({ reloadedFor: version });
  setTimeout(() => chrome.runtime.reload(), 200); // once the answer has left
  return true;
}

/** chrome.storage.session key: the downloads `findDownload` gave the relay, by the browser's id, newest last. Kept
 * there, a worker that restarts never gives a file to a second record. */
const CLAIMED_KEY = 'claimedDownloads';
let claimTurn: Promise<unknown> = Promise.resolve();

/** Where the browser saved the finished download of the address that started after the time, when exactly one not
 * given before matches (downloads.ts): the relay tells which download is an agent's from its tab's own events. One
 * find at a time, so two never give the same file; one whose given files cannot be read or kept gives none. */
function findDownload(url: string, startedAfter: number): Promise<SavedFile | null> {
  const next = claimTurn.then(async () => {
    const items = await chrome.downloads.search({
      startedAfter: new Date(startedAfter - DOWNLOAD_CLOCK_SLACK_MS).toISOString(),
      state: 'complete',
    });
    const stored: Record<string, unknown> = await chrome.storage.session.get(CLAIMED_KEY);
    const claimed = claimsOf(stored[CLAIMED_KEY]);
    const item = pickDownload(items, url, startedAfter, new Set(claimed));
    if (item === undefined) return null;
    await chrome.storage.session.set({ [CLAIMED_KEY]: claim(claimed, item.id) });
    return { path: item.filename, bytes: item.fileSize };
  });
  claimTurn = next.catch(() => {});
  return next;
}

// ---- tabs ---------------------------------------------------------------------------------------------------------

/** Reads the tabs one read at a time, so that what the relay hears of a tab is never older than what it heard before:
 * otherwise a read made before a new tab joined its agent's group could arrive after it, and hide the tab from its
 * agent. */
function inReadTurn<T>(read: () => Promise<T>): Promise<T> {
  const next = readTurn.then(read);
  readTurn = next.catch(() => {});
  return next;
}

function listTargets(): Promise<Target[]> {
  return inReadTurn(async () => {
    const [infos, tabs, owners] = await Promise.all([
      chrome.debugger.getTargets(),
      chrome.tabs.query({}),
      readOwners(),
    ]);
    const tabsById = new Map(tabs.map((tab) => [tab.id, tab]));
    return infos.flatMap((info) => {
      const tab = info.tabId === undefined ? undefined : tabsById.get(info.tabId);
      return tab && debuggable(urlOf(tab)) ? [toTarget(info, tab, owners)] : [];
    });
  });
}

function targetOf(tabId: number): Promise<Target> {
  return inReadTurn(() => readTarget(tabId));
}

/** Tells the relay about a tab, in its read turn. */
function report(event: 'tabCreated' | 'tabUpdated', tabId: number): Promise<void> {
  return inReadTurn(async () => send({ event, target: await readTarget(tabId) }));
}

async function readTarget(tabId: number): Promise<Target> {
  const [infos, tab, owners] = await Promise.all([chrome.debugger.getTargets(), chrome.tabs.get(tabId), readOwners()]);
  const info = infos.find((candidate) => candidate.tabId === tabId);
  if (!info) throw new Error(`tabrika: tab ${tabId} cannot be debugged`);
  return toTarget(info, tab, owners);
}

function toTarget(info: chrome.debugger.TargetInfo, tab: chrome.tabs.Tab, owners: Owners): Target {
  const agent = ownerOf(tab, owners);
  const target = { targetId: info.id, tabId: idOf(tab), url: urlOf(tab) || info.url, title: tab.title || info.title };
  return agent === undefined ? target : { ...target, agent };
}

/** Opens a tab behind the person's work: inactive, in the agents' group, never discarded to save memory. An agent whose
 * pairing names its sites gets it through the tab plan: at `about:blank`, under the pairing's rules, then at `url`. */
async function openTab(agent: string, url: string): Promise<Target> {
  const window = await chrome.windows.getLastFocused({ windowTypes: ['normal'] }).catch(() => undefined);
  if (window?.id === undefined) throw new Error('tabrika: no browser window is open');
  const windowId = window.id;
  const held = await inGrantsTurn(async () =>
    isScoped(agent, livePairings, grants) ? openHeldTab(agent, url, windowId) : undefined,
  );
  if (held !== undefined) return targetOf(held);
  const tab = await chrome.tabs.create({ windowId, url, active: false });
  await chrome.tabs.update(idOf(tab), { autoDiscardable: false });
  await adopt(agent, tab);
  return targetOf(idOf(tab));
}

// ---- owners -------------------------------------------------------------------------------------------------------
// The agents' tabs share one tab group per window: collapsed, purple and titled Tabrika, so it takes one short name's width in the
// tab strip however many agents work. Which agent owns each tab is kept here, with the group the tab was put in. A tab
// belongs to its agent only while it is still in that group: one the person drags out is theirs again.

/** The agents' group's title: Tabrika's name, as Chrome gives a group a name and a colour, never a picture. Ownership goes
 * by group id, never by this title. */
const GROUP_TITLE = 'Tabrika';
/** With the title, tells a group the agents had, for the person's new tab that opens in one (`keepPersonsTab`). */
const GROUP_COLOR = 'purple';

/** { [tabId]: the agent that owns the tab, and the agents' group it was put in }. */
type Owners = Record<number, { agent: string; groupId: number }>;

function ownerOf(tab: chrome.tabs.Tab, owners: Owners): string | undefined {
  const owner = tab.id === undefined ? undefined : owners[tab.id];
  return owner?.groupId === tab.groupId ? owner.agent : undefined;
}

/** Gives the tab to the agent and puts it in the agents' group of its window, which it creates when there is none. */
function adopt(agent: string, tab: chrome.tabs.Tab): Promise<void> {
  markAgentTab(idOf(tab)).catch(markFailed); // the attach marks it again, and fails without it
  return inOwnersTurn(async (owners) => {
    const tabId = idOf(tab);
    const ours = new Set(Object.values(owners).map(({ groupId }) => groupId));
    const group = (await chrome.tabGroups.query({ windowId: tab.windowId })).find(({ id }) => ours.has(id));
    if (group) {
      // a group an earlier version titled (🌶️, then 🪟) takes today's title
      if (group.title !== GROUP_TITLE) await chrome.tabGroups.update(group.id, { title: GROUP_TITLE });
      // Owner first: the tab's move into the group then reports it with its agent.
      await writeOwners({ ...owners, [tabId]: { agent, groupId: group.id } });
      await chrome.tabs.group({ tabIds: tabId, groupId: group.id });
      return;
    }
    const groupId = await chrome.tabs.group({ tabIds: tabId, createProperties: { windowId: tab.windowId } });
    await chrome.tabGroups.update(groupId, { title: GROUP_TITLE, color: GROUP_COLOR, collapsed: true });
    await writeOwners({ ...owners, [tabId]: { agent, groupId } });
  });
}

/** Forgets the owners of the tabs `gone` names. */
function forget(gone: (owners: Owners) => number[] | Promise<number[]>): Promise<void> {
  return inOwnersTurn(async (owners) => {
    const forgotten = new Set(await gone(owners));
    const kept = Object.entries(owners).filter(([tabId]) => !forgotten.has(Number(tabId)));
    if (kept.length < Object.keys(owners).length) await writeOwners(Object.fromEntries(kept));
  });
}

/** Forgets the owners of tabs closed, or dragged out of the agents' group, while no worker was running. */
function forgetLeftovers(): Promise<void> {
  return forget(async (owners) => {
    const tabs = new Map((await chrome.tabs.query({})).map((tab) => [tab.id, tab]));
    return Object.keys(owners)
      .map(Number)
      .filter((tabId) => {
        const tab = tabs.get(tabId);
        return tab === undefined || ownerOf(tab, owners) === undefined;
      });
  });
}

/** Runs a change to the owners after the ones before it. One that fails does not stop the next. */
function inOwnersTurn(change: (owners: Owners) => Promise<void>): Promise<void> {
  const next = ownersTurn.then(async () => change(await readOwners()));
  ownersTurn = next.catch(() => {});
  return next;
}

async function readOwners(): Promise<Owners> {
  const stored: Record<string, Owners | undefined> = await chrome.storage.local.get(OWNERS_KEY);
  return stored[OWNERS_KEY] ?? {};
}

function writeOwners(owners: Owners): Promise<void> {
  return chrome.storage.local.set({ [OWNERS_KEY]: owners });
}

/** Where the tab is, or is going: a tab still loading its first page has an empty url and a pendingUrl, and one at the
 * step on the way to a blank page is going there (blank.ts). */
function urlOf(tab: chrome.tabs.Tab): string {
  const url = tab.pendingUrl || tab.url || '';
  return url === STEP ? 'about:blank' : url;
}

function idOf(tab: chrome.tabs.Tab): number {
  if (tab.id === undefined) throw new Error('tabrika: the tab has no id');
  return tab.id;
}

// ---- debugger -----------------------------------------------------------------------------------------------------

/** Runs an attach or a detach of the tab after the one before it, so that a detach never cancels a later attach. */
function inTabTurn(tabId: number, change: () => Promise<void>): Promise<void> {
  const next = (tabTurns.get(tabId) ?? Promise.resolve()).then(change);
  const settled = next.catch(() => {});
  tabTurns.set(tabId, settled);
  void settled.then(() => {
    if (tabTurns.get(tabId) === settled) tabTurns.delete(tabId);
  });
  return next;
}

/** An attach that answered after its limit (limit.ts): the debugger is on the tab while the tab is not counted as
 * attached, so it is ended in the tab's turn, unless an attach since counted it. */
function endLateAttach(tabId: number): () => void {
  return () =>
    void inTabTurn(tabId, async () => {
      if (!attached.has(tabId)) await chrome.debugger.detach({ tabId }).catch(() => {});
    });
}

async function attach(tabId: number): Promise<Target> {
  // only then: else its turn begins at once, and the commands sent after it wait for it
  const holding = awaySince.has(tabId) ? await untilBack(tabId) : [];
  if (holding.length > 0) throw new Error(`tabrika: ${heldMessage(holding)}`);
  await inTabTurn(tabId, async () => {
    if (attached.has(tabId)) return;
    const left = givenUp.get(tabId);
    if (left !== undefined) {
      if (left.page === (await pageOf(tabId))) throw new Error(`tabrika: ${givenUpMessage(left.extensions)}`);
      givenUp.delete(tabId); // the tab holds another page now: Tabrika works in it again
    }
    // Before the debugger is on it: no consent page shows there from then on. A mark that cannot be kept stops the attach.
    await markAgentTab(tabId);
    await firstPage(tabId);
    const agents = await isAgentTab(tabId);
    if (agents) await clearForeignFrames(tabId);
    try {
      await attachWithin(chrome.debugger, tabId, endLateAttach(tabId));
    } catch (error) {
      throw agents ? await refusal(tabId, error) : error;
    }
    await offOwnPage(tabId);
    attached.add(tabId);
    home.moved();
    void quietDownloads();
  });
  return targetOf(tabId);
}

/** The debugger just came on the tab: before any command runs there, an agent's tab is moved off a blank page at the
 * extension's own origin, and from any other page of that origin, or a tab of the person's, the debugger leaves
 * (blank.ts). */
async function offOwnPage(tabId: number): Promise<void> {
  try {
    const [targets, tab] = await Promise.all([chrome.debugger.getTargets(), chrome.tabs.get(tabId)]);
    const main = targets.find((target) => target.tabId === tabId)?.id;
    await blanks.attached(tabId, main, urlOf(tab), ownerOf(tab, await readOwners()) !== undefined);
  } catch (error) {
    blanks.detached(tabId);
    await within(chrome.debugger.detach({ tabId }), DEBUGGER_LIMIT_MS, 'leaving the tab').catch(() => {});
    throw error;
  }
}

async function isAgentTab(tabId: number): Promise<boolean> {
  const tab = await chrome.tabs.get(tabId).catch(() => undefined);
  return tab !== undefined && ownerOf(tab, await readOwners()) !== undefined;
}

// ---- other extensions' frames ---------------------------------------------------------------------------------------
// Chrome lets no extension debug a page that holds another extension's frame: it refuses to attach, and it ends the
// debugging (reason "target_closed", the tab living on) when such a frame starts loading. Extensions put these frames
// in every page (a grammar checker's, a password manager's), so in the agents' own tabs, never the person's, Tabrika
// takes them out and keeps them out while the page lives, and attaches again when one slipped in. The other extension
// then lacks its frame in the agents' tabs only. Chromium keeps this rule on purpose (issues.chromium.org/498987209).

/** After a drop, up to ten tries to attach again, each waiting longer (as Claude Code reconnects): the agent's commands
 * wait for it, and the agent sees no drop at all. Each new page costs one drop, since another extension's frame comes in
 * before the remover is back in the page; only a page that keeps putting the frame back is left (drops.ts). */
const REATTACH_WAITS_MS = [0, 250, 500, 1000, 2000, 3000, 4000, 5000, 5000, 5000];
/** Each tab's drops lately, on its page (drops.ts). */
const drops = new Map<number, PageDrops>();
/** This many drops before one, in HELD_MS, and another extension holds the page: a command that fails of a drop there
 * names it, before the page is given up, and the CLI does not run it again (src/cli/resume.ts). After fewer it does,
 * since the other extension may be done. */
const HELD_DROPS = 3;
/** How lately those drops came, and how lately a frame of the extension's was taken out for it to be named. */
const HELD_MS = 10_000;
/** When the browser took the debugger off each tab that is being attached to again. */
const awaySince = new Map<number, number>();
/** How long after that a command waits before it names who holds the page. The tries to attach go on. */
const HELD_WAIT_MS = 4_000;
/** The tabs left to other extensions, with their page and those extensions' ids, until the tab holds another page. */
const givenUp = new Map<number, { page: string; extensions: string[] }>();

/** The page a tab holds: the id of its document, so that a reload or a new page is another page, or its address when
 * the browser does not say; undefined when the tab is gone. */
async function pageOf(tabId: number): Promise<string | undefined> {
  const tab = await chrome.tabs.get(tabId).catch(() => undefined);
  if (tab === undefined) return undefined;
  const [main] = await within(
    chrome.scripting.executeScript({ target: { tabId, frameIds: [0] }, func: () => 0 }),
    SCRIPT_LIMIT_MS,
    'reading the page',
  ).catch(() => []);
  return main?.documentId ?? addressOf(tab.url);
}

/** The words the CLI knows such a page by (src/cli/resume.ts, `HELD`), whether it is given up or not. */
function keepsPutting(extensions: readonly string[]): string {
  const named = extensions.length > 0 ? extensions.join(', ') : 'unknown';
  return (
    `another extension (${named}) keeps putting its frame into this page, often a password manager on a sign-in or ` +
    'confirm page'
  );
}

/** What an agent hears about a tab left to other extensions. */
function givenUpMessage(extensions: readonly string[]): string {
  return (
    `${keepsPutting(extensions)}: Tabrika leaves the page to it and to the person. Ask the person to do this step in a ` +
    'tab of their own, then close this tab and open the page again in a new one.'
  );
}

/** What it hears while Tabrika still works to take the page back: the other extension may be done in a moment. */
function heldMessage(extensions: readonly string[]): string {
  return (
    `${keepsPutting(extensions)}. Check the page, then try once more in a few seconds: if it fails again, tell the person which extension ` +
    'it is.'
  );
}

/** The extensions that keep putting their frames into the tab's page, though it is not given up yet. None when it dropped
 * less, when the drops were of the page before it, or when no such frame was found there. */
async function holders(tabId: number): Promise<string[]> {
  const counted = drops.get(tabId);
  const first = counted?.times.at(-HELD_DROPS);
  if (first === undefined || Date.now() - first > HELD_MS) return [];
  const [page, extensions] = await Promise.all([pageOf(tabId), takenOut(tabId, false)]);
  return page === counted?.page ? extensions : [];
}

/** Waits while the debugger comes on the tab, or leaves it. Where it has been off for HELD_WAIT_MS, and another
 * extension's frame was taken out lately, gives those extensions instead of waiting on; none once the wait is over. */
async function untilBack(tabId: number): Promise<string[]> {
  for (let turn = tabTurns.get(tabId); turn !== undefined; turn = tabTurns.get(tabId)) {
    const since = awaySince.get(tabId);
    if (since !== undefined) {
      const left = Math.max(0, since + HELD_WAIT_MS - Date.now());
      const back = await within(
        turn.then(() => true),
        left,
        'attaching again',
      ).catch(() => false);
      const extensions = back ? [] : await takenOut(tabId, false);
      if (extensions.length > 0) return extensions;
    }
    await turn;
  }
  return [];
}

/** Why the browser refused the debugger on an agent's tab. It counts as a drop, so that a page that goes on refusing it
 * names who holds it. */
async function refusal(tabId: number, error: unknown): Promise<unknown> {
  const extensions = await holders(tabId);
  const page = await pageOf(tabId);
  if (page !== undefined) drops.set(tabId, countDrop(drops.get(tabId), page, Date.now()).drops);
  return extensions.length > 0 ? new Error(`tabrika: ${heldMessage(extensions)}`) : error;
}

/** Whose frames were taken out of the tab's page lately. With `stop`, no more are taken out from now on. */
async function takenOut(tabId: number, stop: boolean): Promise<string[]> {
  const results = await within(
    chrome.scripting.executeScript({
      target: { tabId, allFrames: true },
      args: [stop, HELD_MS],
      func: (stops: boolean, latelyMs: number) => {
        // A watcher of a version before 0.3.2 has neither: it keeps taking frames out until the page goes. One before
        // 0.27.0 keeps whose frames it took out and not when: all of them are named.
        type Watcher = { removed?: Map<string, number> | Set<string>; stop?: () => void };
        const watcher = (globalThis as { tabrikaFrames?: Watcher }).tabrikaFrames;
        if (stops && typeof watcher?.stop === 'function') watcher.stop();
        const removed = watcher?.removed;
        const lately = removed instanceof Map ? [...removed].filter(([, at]) => Date.now() - at < latelyMs) : [];
        return {
          stopped: watcher === undefined || typeof watcher.stop === 'function',
          removed: removed instanceof Set ? [...removed] : lately.map(([id]) => id),
        };
      },
    }),
    SCRIPT_LIMIT_MS,
    stop ? 'leaving the page' : 'asking whose frames were taken out',
  ).catch((error: unknown) => {
    console.warn('tabrika: could not reach the page to ask whose frames it took in:', error);
    return [];
  });
  const answers = results.map(({ result }) => result as { stopped: boolean; removed: string[] } | undefined);
  if (stop && (answers.length === 0 || answers.some((answer) => answer?.stopped !== true))) {
    console.warn(`tabrika: tab ${tabId}: a frame remover could not be stopped; it ends with the page`);
  }
  return [...new Set(answers.flatMap((answer) => answer?.removed ?? []))].sort();
}

const sleep = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms));

async function clearForeignFrames(tabId: number): Promise<void> {
  await within(
    chrome.scripting.executeScript({
      target: { tabId, allFrames: true },
      injectImmediately: true,
      files: ['dist/frames.js'],
    }),
    SCRIPT_LIMIT_MS,
    "taking other extensions' frames out",
  ).catch((error: unknown) => console.warn("tabrika: could not take other extensions' frames out:", error));
}

/** Attaches again to an agent's tab whose debugging the browser ended while the tab lives on; reports the end only
 * when the tab closed, is no longer an agent's, or ten tries failed. */
function reattach(tabId: number): void {
  awaySince.set(tabId, Date.now());
  const tries = inTabTurn(tabId, async () => {
    const page = await pageOf(tabId);
    if (page !== undefined) {
      const { drops: counted, giveUp: leave } = countDrop(drops.get(tabId), page, Date.now());
      drops.set(tabId, counted);
      if (leave) {
        const extensions = await takenOut(tabId, true);
        drops.delete(tabId);
        // Left only if the tab still holds that page: one that closed or went on meanwhile is attached again below.
        if ((await pageOf(tabId)) === page) {
          givenUp.set(tabId, { page, extensions });
          send({ event: 'detached', tabId, reason: 'foreign_frames', extensions });
          return;
        }
      }
    }
    for (const wait of REATTACH_WAITS_MS) {
      await sleep(wait);
      if (!(await isAgentTab(tabId))) break;
      try {
        await clearForeignFrames(tabId);
        await attachWithin(chrome.debugger, tabId, endLateAttach(tabId));
        await offOwnPage(tabId);
        attached.add(tabId);
        home.moved();
        void quietDownloads();
        send({ event: 'reattached', tabId });
        return;
      } catch (error) {
        console.warn('tabrika: could not attach again:', error);
      }
    }
    drops.delete(tabId);
    send({ event: 'detached', tabId, reason: 'target_closed' });
  });
  void tries.finally(() => awaySince.delete(tabId));
}

const FIRST_PAGE_WAIT_MS = 5000;

/**
 * Settles once a new tab has its first page. Chrome drops a debugger attached to a tab still on its way to its first
 * page (reason "target_closed", though the tab lives on), and the agent loses the tab. Settles anyway after 5 seconds,
 * or if the tab goes.
 */
function firstPage(tabId: number): Promise<void> {
  return new Promise((resolve) => {
    const settle = () => {
      clearTimeout(timer);
      chrome.tabs.onUpdated.removeListener(updated);
      chrome.tabs.onRemoved.removeListener(removed);
      resolve();
    };
    const updated = (id: number, _change: chrome.tabs.OnUpdatedInfo, tab: chrome.tabs.Tab) => {
      if (id === tabId && onFirstPage(tab)) settle();
    };
    const removed = (id: number) => {
      if (id === tabId) settle();
    };
    const timer = setTimeout(settle, FIRST_PAGE_WAIT_MS);
    chrome.tabs.onUpdated.addListener(updated);
    chrome.tabs.onRemoved.addListener(removed);
    chrome.tabs.get(tabId).then((tab) => {
      if (onFirstPage(tab)) settle();
    }, settle);
  });
}

/**
 * Whether a tab is past its way to its first page. It is on its way while it has a `pendingUrl`, and also while it has
 * no URL yet or is still loading its initial blank page: a tab a page opens (a link to a new tab, `window.open`) is
 * created before its navigation starts, so for a moment it has neither URL nor `pendingUrl`, and the navigation to the
 * real page commits after that.
 */
function onFirstPage(tab: chrome.tabs.Tab): boolean {
  if (tab.pendingUrl !== undefined && tab.pendingUrl !== '') return false;
  const url = tab.url ?? '';
  return url !== '' && (!isBlank(url) || tab.status === 'complete');
}

function detach(tabId: number): Promise<void> {
  return inTabTurn(tabId, async () => {
    if (!attached.delete(tabId)) return;
    blanks.detached(tabId);
    home.moved();
    agentDownloads.dropTab(tabId);
    void quietDownloads();
    await within(chrome.debugger.detach({ tabId }), DEBUGGER_LIMIT_MS, `ending the debugging of tab ${tabId}`).catch(
      () => {},
    ); // the tab can be gone already
  });
}

function detachAll(): Promise<unknown> {
  return Promise.all([...attached].map(detach));
}

/**
 * Runs a command. A command the browser dropped because it ended the debugging of an agent's tab runs again once the
 * debugger is attached again (see reattach), but never one of input: a click or a key may have reached the page. On a
 * page another extension holds, the drop is said first, then who holds it.
 */
async function command({ tabId, sessionId, method, params }: Command): Promise<unknown> {
  let drop = '';
  for (let tries = 0; ; tries++) {
    const waitedFor = await untilBack(tabId);
    if (waitedFor.length > 0) throw new Error(`${drop}tabrika: ${heldMessage(waitedFor)}`);
    if (!attached.has(tabId)) throw new Error(`tabrika: the debugger is not attached to tab ${tabId}`);
    try {
      return await blanks.command(tabId, sessionId, method, params);
    } catch (error) {
      const reattaching = !attached.has(tabId) && tabTurns.has(tabId);
      drop = `${error instanceof Error ? error.message : String(error)} `;
      if (tries === 0 && sessionId === undefined && !method.startsWith('Input.') && reattaching) continue;
      const extensions = reattaching ? await holders(tabId) : [];
      if (extensions.length === 0) throw error;
      throw new Error(`${drop}tabrika: ${heldMessage(extensions)}`);
    }
  }
}

/** A new service worker owns no debugger yet: detach the ones the previous worker left. Another tool's stay attached,
 * because Chrome lets an extension detach only its own. */
async function detachLeftovers(): Promise<void> {
  const infos = await chrome.debugger.getTargets();
  await Promise.all(
    infos.map(({ tabId, attached }) =>
      tabId !== undefined && attached ? chrome.debugger.detach({ tabId }).catch(() => {}) : undefined,
    ),
  );
}

// ---- browser events -----------------------------------------------------------------------------------------------

chrome.debugger.onEvent.addListener(({ tabId, sessionId }, method, params) => {
  if (tabId === undefined || !attached.has(tabId)) return;
  if (!blanks.heard(tabId, sessionId, method, params as Record<string, unknown> | undefined)) return;
  if (method === 'Page.downloadWillBegin' || method === 'Page.downloadProgress') agentDownload(tabId, method, params);
  send({
    event: 'cdp',
    tabId,
    method,
    ...(sessionId === undefined ? {} : { sessionId }),
    ...(params === undefined ? {} : { params: params as Record<string, unknown> }),
  });
});

chrome.debugger.onDetach.addListener(({ tabId }, reason) => {
  if (tabId === undefined || !attached.delete(tabId)) return;
  blanks.detached(tabId);
  home.moved();
  agentDownloads.dropTab(tabId);
  void quietDownloads();
  if (reason === 'target_closed')
    reattach(tabId); // the tab may live on: another extension's frame
  else send({ event: 'detached', tabId, reason });
});

// ---- the downloads bubble ----------------------------------------------------------------------------------------

/** Whether this extension keeps the browser's downloads bubble quiet. The browser keeps it quiet while any extension
 * asks, and forgets the ask when the extension stops: so it starts out shown. */
let downloadsQuiet = false;
void chrome.downloads.setUiOptions({ enabled: true }).catch(() => {});

/** The agents' downloads that keep the bubble quiet, and the timer that looks again once the next one stops. */
const agentDownloads = new AgentDownloads();
let quietTimer: ReturnType<typeof setTimeout> | undefined;

/** A debugged tab is about to start a download, one made progress, or one ended: the bubble stays quiet for it
 * (quiet.ts), and the relay's log says what the bubble was when it began and ended. */
function agentDownload(tabId: number, method: string, params: unknown): void {
  const { guid, state } = (params ?? {}) as { guid?: unknown; state?: unknown };
  if (typeof guid !== 'string') return;
  if (method === 'Page.downloadWillBegin') {
    agentDownloads.running(guid, tabId);
    void quietDownloads('an agent download began');
  } else if (state === 'inProgress') agentDownloads.running(guid, tabId);
  else if (state === 'completed' || state === 'canceled') {
    agentDownloads.ended(guid);
    void quietDownloads(`an agent download ${state}`);
  }
}

/** The downloads bubble's changes, one at a time (quietDownloads). */
let bubbleTurn: Promise<void> = Promise.resolve();

/** The browser shows its downloads bubble when a download starts or ends, and on macOS showing it brings the browser to
 * the front: a download in an agent's background tab would take the person's screen. So while a tab is debugged, the
 * bubble stays quiet when the person is in another app, and while an agent's download runs and a few seconds after,
 * whatever the browser says of its focus (quiet.ts); it is back the moment neither holds. Downloads still happen and
 * stay listed on the downloads page. `why`, when given, goes to the relay's log with what the bubble is then. The calls
 * run one after the other: two at once could each read a state the other is changing, and leave the bubble quiet while
 * the person is in the browser. */
function quietDownloads(why?: string): Promise<void> {
  const next = bubbleTurn.then(() => settleBubble(why));
  bubbleTurn = next.catch((error: unknown) => console.warn('tabrika: the downloads bubble was not settled:', error));
  return next;
}

async function settleBubble(why: string | undefined): Promise<void> {
  const downloading = agentDownloads.count();
  clearTimeout(quietTimer);
  const next = agentDownloads.nextEnd();
  if (next !== undefined) quietTimer = setTimeout(() => void quietDownloads(), Math.max(0, next - Date.now()) + 50);
  // An agent's download needs no read of the focus: the bubble goes quiet at once, before the browser shows it
  if (bubbleQuiet(attached.size, false, downloading > 0)) await setBubbleQuiet(true);
  const focus = await browserFocus();
  await setBubbleQuiet(bubbleQuiet(attached.size, focus.away, agentDownloads.count() > 0));
  if (why !== undefined) {
    send({ event: 'downloadsBubble', why, quiet: downloadsQuiet, focus: focus.text, agentDownloads: downloading });
  }
}

/** Whether none of the browser's windows has focus (the person is in another app), and what each window says. A read
 * that fails counts as the person being in the browser: the bubble then shows, and is never left quiet by mistake. */
async function browserFocus(): Promise<{ away: boolean; text: string }> {
  try {
    const windows = await chrome.windows.getAll();
    const focused = windows.filter((window) => window.focused).length;
    return { away: focused === 0, text: `${focused} of ${windows.length} windows focused` };
  } catch (error) {
    return { away: false, text: `focus unread: ${String(error)}` };
  }
}

/** Sets the bubble quiet or shown; a call the browser refuses leaves the state as it was, so the next call tries again. */
async function setBubbleQuiet(quiet: boolean): Promise<void> {
  if (quiet === downloadsQuiet) return;
  try {
    await chrome.downloads.setUiOptions({ enabled: !quiet });
    downloadsQuiet = quiet;
  } catch (error) {
    console.warn('tabrika: could not set the downloads bubble:', error);
  }
}

chrome.windows.onFocusChanged.addListener(() => void quietDownloads());

chrome.tabs.onActivated.addListener(({ tabId, windowId }) => activeTabs.set(windowId, tabId));
chrome.windows.onRemoved.addListener((windowId) => activeTabs.delete(windowId));

// Read the active tab now: by the time the handler has awaited anything, the new tab may be the active one. A tab a
// pairing's page opened goes under the pairing's rules first (the tab plan; webNavigation says it too), and never one
// the person opened while that page was in front.
chrome.tabs.onCreated.addListener((tab) => {
  if (tab.id !== undefined && tab.openerTabId !== undefined && holdsAtOnce(tab)) {
    tabEvent({ kind: 'opened', sourceTabId: tab.openerTabId, tabId: tab.id, url: urlOf(tab) });
  }
  void tabCreated(tab, activeTabs.get(tab.windowId));
});

/** Tabs created in the last moments, for a group Chrome reports only after the tab's creation. */
const justCreated = new Set<number>();
/** How long a new tab counts as new for its group. */
const JUST_CREATED_MS = 2000;

/** A new tab of the person's (the browser's new-tab page, the consent page a local agent's ask opens, or the home page)
 * that Chrome put in the agents' group, because an agent's tab was the active one, goes out of the group and stays the
 * active tab: the agents' group holds agents' tabs only. */
async function keepPersonsTab(tab: chrome.tabs.Tab): Promise<boolean> {
  const id = tab.id;
  if (id === undefined || tab.groupId === NO_GROUP) return false;
  const [owners, group] = await Promise.all([readOwners(), chrome.tabGroups.get(tab.groupId).catch(() => undefined)]);
  const leftover = group?.title === GROUP_TITLE && group.color === GROUP_COLOR;
  const leaves = (page: string) => leavesAgentsGroup({ ...tab, id }, owners, page, leftover);
  if (![PAIR_PAGE, HOME_PAGE].some(leaves)) return false;
  await chrome.tabs.ungroup(id).catch((error: unknown) => console.warn('tabrika: a new tab kept its group:', error));
  return true;
}

/** The new tabs a page opened, as Chrome says of each: within 3 ms of its creation in Chrome 158. */
const pageOpened = new Set<number>();
/** How long that is waited for, past which the person opened the tab. */
const OPENED_WAIT_MS = 500;
const openedWaits = new Map<number, () => void>();

function pageOpens(tabId: number): void {
  pageOpened.add(tabId);
  openedWaits.get(tabId)?.();
}

/** Whether a page opened this new tab, whose opener is an agent's; else the person did, while that one was in front. */
async function isPageOpened(tab: chrome.tabs.Tab & { id: number }): Promise<boolean> {
  const by = openedBy(tab);
  if (by !== 'unsaid' || pageOpened.has(tab.id)) return by !== 'person';
  await new Promise<void>((resolve) => {
    openedWaits.set(tab.id, resolve);
    setTimeout(resolve, OPENED_WAIT_MS);
  });
  openedWaits.delete(tab.id);
  return pageOpened.has(tab.id);
}

/** A new tab of the person's that Chrome put beside the agent's tab it came from, such as the source of its page, goes out
 * of the agents' group. */
async function outOfAgentsGroup(tabId: number): Promise<void> {
  try {
    const [tab, owners] = await Promise.all([chrome.tabs.get(tabId), readOwners()]);
    if (owners[tabId] === undefined && agentsGroups(owners).has(tab.groupId)) await chrome.tabs.ungroup(tabId);
  } catch (error) {
    console.warn('tabrika: a new tab kept its group, or closed:', error);
  }
}

/** A page in an agent tab opened a tab: the new tab is the agent's too, and if it came to the front, the tab the
 * person was on comes back. A new tab of the person's own leaves the agents' group, and stays in front. */
async function tabCreated(tab: chrome.tabs.Tab, personsTab: number | undefined): Promise<void> {
  try {
    if (tab.id !== undefined) {
      const id = tab.id;
      justCreated.add(id);
      setTimeout(() => justCreated.delete(id), JUST_CREATED_MS);
    }
    // A tab an agent's tab opened, a popup included, never shows a consent page, even once its opener closed; while the
    // marks cannot be read, no tab shows one.
    const marked = await markedTabs();
    if (tab.id !== undefined && marked !== undefined && marksOpened(tab.openerTabId, marked)) {
      await markAgentTab(tab.id).catch(markFailed);
    }
    if (await keepPersonsTab(tab)) return;
    const opener = tab.openerTabId === undefined ? undefined : await chrome.tabs.get(tab.openerTabId);
    const from = opener && ownerOf(opener, await readOwners());
    const id = idOf(tab);
    // under a pairing's rules already, it stays there: they close it, or give it to their agent
    const held = from !== undefined && isScoped(from, livePairings, grants) && holdsAtOnce(tab);
    const agent = from !== undefined && (held || (await isPageOpened({ ...tab, id }))) ? from : undefined;
    if (from !== undefined && agent === undefined) await outOfAgentsGroup(id);
    // A tab of an agent whose pairing names its sites goes to it, and the relay hears of it, only once the pairing's
    // rules hold it: in the rules' turn (openedPlan's `give`).
    const scoped = agent !== undefined && isScoped(agent, livePairings, grants);
    if (agent !== undefined) {
      if (tab.active && personsTab !== undefined && personsTab !== tab.id) {
        await chrome.tabs.update(personsTab, { active: true });
      }
      if (!scoped) await adopt(agent, tab);
    }
    if (!scoped && debuggable(urlOf(tab))) await report('tabCreated', idOf(tab));
  } catch (error) {
    console.warn('tabrika: new tab not reported:', error);
  }
}

chrome.tabs.onUpdated.addListener((tabId, change, tab) => {
  // Chrome may put a new tab in its group just after creating it.
  if (change.groupId !== undefined && change.groupId !== NO_GROUP && justCreated.has(tabId)) {
    justCreated.delete(tabId);
    void keepPersonsTab(tab);
  }
  if (change.url === undefined && change.title === undefined && change.groupId === undefined) return;
  if (!debuggable(urlOf(tab))) return;
  report('tabUpdated', tabId).catch((error: unknown) => console.warn('tabrika: tab change not reported:', error));
});

chrome.tabs.onRemoved.addListener((tabId) => {
  pageOpened.delete(tabId);
  drops.delete(tabId);
  givenUp.delete(tabId);
  send({ event: 'tabRemoved', tabId, ...(closing.delete(tabId) ? { ours: true as const } : {}) });
  void forget(() => [tabId]);
  tabEvent({ kind: 'closed', tabId });
});

// Chrome reuses tab ids after a restart: owners from the last run could name other tabs.
chrome.runtime.onStartup.addListener(() => void forget((owners) => Object.keys(owners).map(Number)));

chrome.alarms.onAlarm.addListener(({ name }) => {
  if (name === RECONNECT_ALARM) {
    connect();
    // Site access and the rules are checked every minute too, so a loss is seen without chrome.permissions.onRemoved.
    inGrantsTurn(async () => {
      const before = hostAccess;
      await holdAgain();
      if (hostAccess !== before) void showMenu();
      await settleSitePermissions();
    }).catch(grantsFailed);
  }
  if (name.startsWith(GRANT_ALARM)) {
    const id = name.slice(GRANT_ALARM.length);
    inGrantsTurn(() => applyGrantSteps(alarmPlan(id))).catch(grantsFailed);
  }
  // a first-write ask's 5 minutes passed with no answer: the site stays Read, and the agent hears so
  const asked = writeNoticeOf(name);
  if (asked !== undefined)
    inGrantsTurn(() => firstWrites.answer(asked.id, asked.site, 'no answer')).catch(grantsFailed);
});

// ---- pairing links ---------------------------------------------------------------------------------------------------
// An agent without the relay token asks the relay for a link; the person opens it in the profile the agent may use,
// and clicks Allow. The link's code stays here, never in the page: the page shows what the relay says for
// its tab and sends back only the person's click.

/** The relay's port, which its pairing links name; undefined until the relay says it. */
let relayPort: number | undefined;
/** The hubs the person saved, whose remote links the extension takes while they are on in this profile (hub-door.ts). */
const hubs = new Hubs({ connected: () => port !== undefined && listedOnce, send, moved: () => home.moved() });
/** The phones and other browsers of those hubs this profile holds, and the invite that adds one (device-door.ts). */
const devices = new Devices({
  connected: () => port !== undefined && listedOnce,
  send,
  hubs: () => hubs.onHere(),
  moved: () => home.moved(),
});

watchCardTabs({
  relay: () => ({ port: relayPort, hubs: hubs.hosts() }),
  mayAnswerIn,
  linkOpened: pairLinkOpened,
});

// ---- tabs an agent had ---------------------------------------------------------------------------------------------
// Every tab an agent owned, attached to or opened (a popup included) is kept for the browser's session, so that no
// consent page shows there, also after the agent's pairing ended or the tab that opened it closed.

/** chrome.storage.session key: the ids of the tabs an agent ever had, this browser session. */
const MARKED_KEY = 'agentTabs';
let markTurn: Promise<void> = Promise.resolve();

/** The tabs an agent had; undefined when they cannot be read, which counts as every tab: no consent page shows then. */
async function markedTabs(): Promise<Set<number> | undefined> {
  try {
    const stored: Record<string, unknown> = await chrome.storage.session.get(MARKED_KEY);
    const ids = stored[MARKED_KEY];
    return new Set(Array.isArray(ids) ? ids.filter((id): id is number => Number.isInteger(id)) : []);
  } catch {
    return undefined;
  }
}

/** Marks a tab an agent had, one change at a time. Rejects when the mark cannot be kept: an attach then fails, since a
 * tab the debugger drives unmarked could show a consent page. */
function markAgentTab(tabId: number): Promise<void> {
  const next = markTurn.then(async () => {
    const marked = await markedTabs();
    if (marked === undefined) throw new Error('tabrika: the tabs agents had cannot be read');
    if (marked.has(tabId)) return;
    marked.add(tabId);
    await chrome.storage.session.set({ [MARKED_KEY]: [...marked] });
  });
  markTurn = next.catch(() => {});
  return next;
}

/** A mark that could not be kept, where nothing waits on it. */
function markFailed(error: unknown): void {
  console.warn('tabrika: a tab an agent had was not kept:', error);
}

/** Whether a consent page may show in this tab: never in one an agent had, or that such a tab opened, nor while the
 * tabs agents had cannot be read. */
async function consentAllowedIn(tabId: number): Promise<boolean> {
  const tab = await chrome.tabs.get(tabId).catch(() => undefined);
  return tab !== undefined && mayShowConsent(tabId, tab.openerTabId, await markedTabs());
}

/** A tab went to an address: if it is a pairing link of the relay, in the person's own tab, the consent page takes it.
 * `onConsentPage`: the swap sent the tab to the consent page already, and `url` is the link it carried (0.13.0): a link
 * opened in that tab already is not opened again, and one that is not a link of this relay or of a saved hub says so
 * there, with nothing to answer. A link of a hub that is off in this profile (0.20.0) says that on the page, and the
 * relay never hears of it, so nothing reaches the hub. */
async function pairLinkOpened(tabId: number, url: string, onConsentPage = false): Promise<void> {
  if (relayPort === undefined || !/\/pair\//.test(url)) return;
  const link = pairingLinkIn({
    url,
    port: relayPort,
    hubs: hubs.hosts(),
    agentTab: (await isAgentsOwn(tabId)) || !(await consentAllowedIn(tabId)),
    attached: await isDebugged(tabId),
  });
  if (link === undefined) {
    if (!onConsentPage) return;
    const prompt: PairPrompt = { tabId, link: '', state: 'unknown' };
    pairTabs.set(tabId, { id: '', code: '', prompt });
    await tellPage(prompt);
    return;
  }
  if (onConsentPage && pairTabs.get(tabId)?.id === link.id) return;
  const hub = link.remote === undefined ? undefined : hubs.at(link.remote.host);
  if (hub !== undefined && !(await hubs.takes(hub))) {
    const page = offPage(tabId, hub);
    pairTabs.set(tabId, page);
    if (!onConsentPage) await chrome.tabs.update(tabId, { url: PAIR_PAGE });
    await tellPage(page.prompt);
    return;
  }
  pairTabs.set(tabId, link);
  if (!onConsentPage) await chrome.tabs.update(tabId, { url: PAIR_PAGE });
  if (pairTabs.get(tabId) !== link) return; // its hub was switched off meanwhile, or the tab closed
  send({ event: 'pairOpened', tabId, ...link });
}

/** The page of a link whose hub is off here: it holds no link and no code, so nothing on it can answer one. */
function offPage(tabId: number, hub: Hub): PairTab & { prompt: PagePrompt } {
  return { id: '', code: '', hub: hub.id, prompt: { tabId, link: '', state: 'unknown', hubOff: hubWords(hub) } };
}

/** Whether a link's card may be answered: its hub, when it has one, is still saved, and on in this profile. */
function hubStands(tab: PairTab): boolean {
  if (tab.remote === undefined) return true;
  const hub = hubs.at(tab.remote.host);
  return hub !== undefined && hubs.isOn(hub);
}

/** The person switched a hub off here: a card still open for a link of it is refused to the relay, which ends the link
 * and its room, and says instead that the hub is off. */
async function closeHubCards(id: string): Promise<void> {
  for (const [tabId, tab] of pairTabs) {
    const hub = tab.remote === undefined ? undefined : hubs.at(tab.remote.host);
    if (hub?.id !== id || (tab.prompt !== undefined && ENDED_STATES.includes(tab.prompt.state))) continue;
    linkKeys.delete(tab.id);
    firstTicks.answered(tab.id, []);
    send({ event: 'pairAnswer', id: tab.id, code: tab.code, allow: false });
    const page = offPage(tabId, hub);
    pairTabs.set(tabId, page);
    await tellPage(page.prompt);
  }
}

/** The relay listed the hubs, with the pairings of this profile: its links are taken from this list on, the keys of the
 * hubs that are gone go, and a pairing through a hub that is off here ends (one allowed as it was switched off, or
 * switched off while the relay was away). An older relay's list drops no key, nor does one that could not be read. */
function hubsHeard(request: Operations['pairings']['request']): void {
  hubs
    .heard(request)
    .then((list) => (list === undefined ? undefined : followKeys(list)))
    .catch(keptFailed)
    .then(async () => {
      for (const id of await hubs.offHere(request.list)) send({ event: 'pairEnd', id });
    })
    .catch(keptFailed);
}

/** The tab is an agent's, or an agent's page opened it (its adoption may still be on its way). */
async function isAgentsOwn(tabId: number): Promise<boolean> {
  const tab = await chrome.tabs.get(tabId).catch(() => undefined);
  if (tab === undefined) return true;
  const owners = await readOwners();
  if (ownerOf(tab, owners) !== undefined) return true;
  if (tab.openerTabId === undefined) return false;
  const opener = await chrome.tabs.get(tab.openerTabId).catch(() => undefined);
  return opener !== undefined && ownerOf(opener, owners) !== undefined;
}

/** A debugger is attached to the tab: an agent's, or DevTools. */
async function isDebugged(tabId: number): Promise<boolean> {
  if (attached.has(tabId)) return true;
  const targets = await chrome.debugger.getTargets();
  return targets.some((target) => target.tabId === tabId && target.attached);
}

/** What the relay says a consent page shows: kept for the page to read, and passed to it at once. The page writes its
 * own words from it (pairing.ts, `pageView`). A remote link's card shows only what this extension vouched for its agent
 * (pairing.ts, `vouchedPrompt`): a card naming a saved agent this profile did not vouch for ends the link. Once a link
 * is allowed, the key its agent proved is saved under the name the person kept, even when its tab closed already. */
async function showPrompt(prompt: PairPrompt): Promise<void> {
  // no answer was taken yet and the link still waits: the next one's ticks count alone
  if (prompt.state === 'unavailable' || prompt.state === 'answer-refused') {
    firstTicks.notTaken(prompt.link);
    deviceAllows.answeredInTab(prompt.link, false);
  }
  // read now: the pairing may be held, and its ticks counted, before the page is told
  const skipped = [...firstTicks.of(prompt.link)];
  const entry = linkKeys.get(prompt.link);
  const kept = prompt.state === 'allowed' && entry !== undefined ? await linkKeys.keep(entry) : undefined;
  if (ENDED_STATES.includes(prompt.state)) linkKeys.delete(prompt.link);
  const tab = pairTabs.get(prompt.tabId);
  if (tab === undefined || tab.id !== prompt.link) return;
  let shown: PagePrompt = vouchedPrompt(prompt, entry?.vouched, tab.remote?.agent);
  if (shown.state === 'signature-bad' && prompt.state !== 'signature-bad') {
    linkKeys.delete(prompt.link);
    send({ event: 'pairAnswer', id: tab.id, code: tab.code, allow: false });
  }
  // An ask that names its sites, while the rules could not hold them: the page says what is missing, and has no Allow.
  const names = (shown.state === 'ask' || cardOpen(shown.state)) && shown.sites !== undefined && shown.sites.length > 0;
  if (names && !(await readHostAccess())) shown = { ...shown, state: 'no-access' };
  else if (shown.state === 'new' || shown.state === 'code-wrong') {
    // the name field refuses a look-alike of a saved name
    const saved = await listAgents(agentStore).catch((): KnownAgent[] => []);
    shown = { ...shown, taken: saved.map(({ name }) => name) };
  }
  if (kept !== undefined)
    shown = { ...shown, card: { calls: shown.card?.calls ?? shown.agent ?? '', name: kept.name } };
  // what this extension alone knows of the tick (0.19.0): the check at Allow, as the relay last said it, and the sites
  // the person's own answer ticked
  if (shown.writeNow === true) shown = { ...shown, osCheck: osCheck?.on === true };
  if (shown.state === 'allowed') shown = { ...shown, skipped };
  tab.prompt = shown;
  await tellPage(shown);
}

/** The relay said how the check at Allow stands: an open ask that says whether it covers the ticks (0.19.0) says so
 * again when it changed, since the person may switch it while the page is open. Their picks stay (`pageState`). */
async function checkHeard(now: OsCheck | undefined): Promise<void> {
  const on = now?.on === true;
  osCheck = now;
  for (const tab of pairTabs.values()) {
    const prompt = tab.prompt;
    if (prompt?.osCheck === undefined || prompt.osCheck === on) continue;
    tab.prompt = { ...prompt, osCheck: on };
    await tellPage(tab.prompt);
  }
}

/** Messages from the consent page: it reads its tab's prompt, and sends the person's click. */
chrome.runtime.onMessage.addListener((message: unknown, sender, reply) => {
  const tabId = ownPageTab(sender, { extension: chrome.runtime.id, page: PAIR_PAGE, driven: attached });
  if (tabId === undefined) return false;
  const { kind, allow, grant, typed, name } = (typeof message === 'object' && message !== null ? message : {}) as {
    kind?: unknown;
    allow?: unknown;
    grant?: unknown;
    typed?: unknown;
    name?: unknown;
  };
  // a first-write card's address names its ask: the worker reads it again when it lost the tab (first-write.ts)
  const writeCard = writeTabs.has(tabId) || writeCardOf(sender.url, PAIR_PAGE) !== undefined;
  if (kind === 'pairPrompt') {
    const shown = pairTabs.get(tabId)?.prompt ?? localTabs.get(tabId)?.prompt ?? writeTabs.get(tabId)?.prompt;
    if (shown !== undefined || !writeCard) {
      reply(shown ?? null);
      return false;
    }
    void firstWrites.restoreCard(tabId, sender.url).then(reply, () => reply(null));
    return true;
  }
  if (kind === 'pairAnswer' && typeof allow === 'boolean') {
    const answered = localTabs.has(tabId)
      ? locals.answer(tabId, allow)
      : writeCard
        ? firstWrites.restoreCard(tabId, sender.url).then(() => firstWrites.cardAnswer(tabId, allow))
        : pairAnswer(tabId, allow, { grant, typed, name });
    void answered.then(reply, () => reply(false));
    return true;
  }
  if (kind === 'pairEvery') {
    void locals.answerEvery(tabId).then(reply, () => reply(false));
    return true;
  }
  if (kind === 'pairCode' && typeof typed === 'string') {
    void pairCode(tabId, typed).then(reply, () => reply(false));
    return true;
  }
  if (kind === 'pairDifferent') {
    void pairDifferent(tabId).then(reply, () => reply(false));
    return true;
  }
  if (kind === 'pairCancel') {
    void pairCancel(tabId).then(reply, () => reply(false));
    return true;
  }
  if (kind === 'pairHub') {
    void showHubOf(tabId).then(reply, () => reply(false));
    return true;
  }
  return false;
});

/** What a page sent with Allow: the sites and length kept, with the ticks that skip the second question, the code typed,
 * a new agent's name; checked here, never passed on as sent. */
interface SentAnswer {
  grant?: unknown;
  typed?: unknown;
  name?: unknown;
}

/** The person clicked Allow or Refuse on the consent page of `tabId`: the relay gets the answer with the link's code.
 * On a link that names its sites, Allow carries what the person kept (`sent`), forwarded only when it holds the same or
 * fewer sites than the ask the relay sent, with the same or less access, and a length on the page's menu (pairing.ts,
 * `grantFrom`); else nothing is sent. A link that names no sites (an older agent, while the relay still takes one) is
 * answered with Allow alone. On a remote link's card, Allow goes only when the card offers it (`cardAnswer`); Refuse
 * goes from any of its states that can be answered, waiting for the agent included, and ends the link and its room.
 * Before each answer goes, its ticks are kept here (`firstTicks`): what the pairing starts with, once held. */
async function pairAnswer(tabId: number, allow: boolean, sent: SentAnswer): Promise<boolean> {
  const tab = pairTabs.get(tabId);
  const prompt = tab?.prompt;
  if (tab === undefined || prompt === undefined || port === undefined) return false;
  if (prompt.state !== 'ask' && !cardOpen(prompt.state)) return false;
  if (!(await mayAnswerIn(tabId))) return false;
  if (!allow) {
    firstTicks.answered(tab.id, []);
    send({ event: 'pairAnswer', id: tab.id, code: tab.code, allow });
    return true;
  }
  if (!hubStands(tab)) return false;
  if (prompt.state !== 'ask') return cardAnswer(tab, prompt, sent);
  if (!namesSites(prompt)) {
    send({ event: 'pairAnswer', id: tab.id, code: tab.code, allow });
    return true;
  }
  const grant = grantFrom(askOf(prompt), sent.grant);
  if (grant === undefined) return false;
  firstTicks.answered(tab.id, grant.writeNow ?? []);
  send({ event: 'pairAnswer', id: tab.id, code: tab.code, allow, grant });
  return true;
}

/** Allow on a remote link's card: only when the card offers it (a known agent, or a code the relay took), with a grant
 * within the ask, the typed code, and on a new key's card a name that looks like no saved agent's, checked here again
 * against the agents saved now. The name is kept for the save once the link is allowed. */
async function cardAnswer(tab: PairTab, prompt: PagePrompt, sent: SentAnswer): Promise<boolean> {
  const answer = cardAllowed(prompt, sent);
  if (answer === undefined) return false;
  let name: string | undefined;
  if (answer.named) {
    const check = nameFree(typeof sent.name === 'string' ? sent.name : '', await listAgents(agentStore));
    // its hub may have been switched off while the saved agents were read
    if (!check.ok || !hubStands(tab)) return false;
    name = check.name;
    const entry = linkKeys.get(tab.id);
    if (entry !== undefined) entry.name = name;
  }
  firstTicks.answered(tab.id, answer.grant?.writeNow ?? []);
  deviceAllows.answeredInTab(tab.id, true);
  send({
    event: 'pairAnswer',
    id: tab.id,
    code: tab.code,
    allow: true,
    ...(answer.grant === undefined ? {} : { grant: answer.grant }),
    ...(answer.typed === undefined ? {} : { typed: answer.typed }),
    ...(name === undefined ? {} : { name }),
  });
  return true;
}

/** The person typed the code on a remote link's card: its six digits go to the relay, which checks them against the
 * code it derived; only while the card waits for the code. */
async function pairCode(tabId: number, typed: string): Promise<boolean> {
  const tab = pairTabs.get(tabId);
  const prompt = tab?.prompt;
  const digits = typedCode(typed);
  if (tab === undefined || prompt === undefined || port === undefined || digits === undefined) return false;
  if (!takesCode(prompt) || !(await mayAnswerIn(tabId)) || !hubStands(tab)) return false;
  send({ event: 'pairCode', id: tab.id, code: tab.code, typed: digits });
  return true;
}

/** The person chose "This is a different agent" on the red card of a key not saved whose name looks like a saved
 * agent's: the relay sends the card again as a new key's, which this extension then lets show. */
async function pairDifferent(tabId: number): Promise<boolean> {
  const tab = pairTabs.get(tabId);
  const prompt = tab?.prompt;
  if (tab === undefined || prompt === undefined || port === undefined || !offersDifferent(prompt)) return false;
  if (!(await mayAnswerIn(tabId)) || !hubStands(tab)) return false;
  const entry = linkKeys.get(tab.id);
  if (entry !== undefined) entry.vouched = { ...entry.vouched, different: true };
  send({ event: 'pairDifferent', id: tab.id, code: tab.code });
  return true;
}

/** The person clicked the button of a page that says its link's hub is off here: the home page opens on that hub, where
 * the switch is. The hub is the one kept with the tab, never one the page names. */
async function showHubOf(tabId: number): Promise<boolean> {
  const hub = pairTabs.get(tabId)?.hub;
  if (hub === undefined || !(await mayAnswerIn(tabId))) return false;
  await home.openInTab(hub);
  return true;
}

/** The person clicked Cancel on a remote link's page while it waits for its hub: the relay ends the pairing
 * and its room (a no, sent with the link's code). */
async function pairCancel(tabId: number): Promise<boolean> {
  const tab = pairTabs.get(tabId);
  if (tab === undefined || port === undefined || tab.prompt?.state !== 'meeting-point-down') return false;
  if (!(await mayAnswerIn(tabId))) return false;
  send({ event: 'pairAnswer', id: tab.id, code: tab.code, allow: false });
  return true;
}

/** Checked again at each click: no agent owns, had or debugs the tab of the page. */
async function mayAnswerIn(tabId: number): Promise<boolean> {
  return !(await isAgentsOwn(tabId)) && !(await isDebugged(tabId)) && (await consentAllowedIn(tabId));
}

// ---- known keys (0.12.0): link-keys.ts, and an Allow from a device (0.22.0): device-allows.ts ------------------------

const agentStore = storedAgents();

const linkKeys = new LinkKeys({
  agents: agentStore,
  cardOf(link) {
    for (const tab of pairTabs.values()) if (tab.id === link && tab.remote !== undefined) return tab.remote;
    return undefined;
  },
  async hubAt(host) {
    const hub = hubs.at(host);
    return hub !== undefined && (await hubs.takes(hub)) ? hub : undefined;
  },
  // a key forgotten, then saved again: no Forget owed for it can end its new pairing
  saved: (made) =>
    changeOwedForgets((owed) => owed.filter((fingerprint) => fingerprint !== made)).catch((error: unknown) =>
      console.warn('tabrika: a Forget owed to the relay was not dropped:', error),
    ),
});

const deviceAllows = new DeviceAllows({
  devices,
  links: linkKeys,
  agents: agentStore,
  name: async () => (await typedName()) || browserName(),
});

/** Forget for a known agent, from the icon's menu: its key goes from this profile, its live pairings end and their tabs
 * close, any card open for its key closes (its link refused), the relay hears `forgetAgent`, and the person is told
 * (known-agents.ts, `forgetPlan`). Nothing more happens when the key could not be removed. Once it is, the Forget is
 * kept as owed until a list of the relay's no longer carries that key's pairings (`settleForgets`), so one sent while
 * the port was down reaches the relay when it connects again. */
async function forgetKnown(fingerprint: string): Promise<void> {
  const agent = (await listAgents(agentStore)).find((each) => each.fingerprint === fingerprint);
  if (agent === undefined) return;
  const pairings = await Promise.all(
    livePairings
      .filter((pairing) => pairing.fingerprint === fingerprint)
      .map(async ({ id }) => ({ id, fingerprint, tabIds: await pairingTabs(id).catch((): number[] => []) })),
  );
  const cards = [...pairTabs].flatMap(([tabId, tab]) =>
    linkKeys.get(tab.id)?.fingerprint === fingerprint ? [{ tabId, link: tab.id, fingerprint }] : [],
  );
  linkKeys.forget(fingerprint);
  for (const step of forgetPlan(agent, pairings, cards)) {
    if ('remove' in step) {
      await forgetSaved(agentStore, step.remove);
      await changeOwedForgets((owed) => (owed.includes(fingerprint) ? owed : [...owed, fingerprint])).catch(
        (error: unknown) => console.warn('tabrika: a Forget owed to the relay was not kept:', error),
      );
      continue;
    }
    await forgetStep(step).catch((error: unknown) => console.warn('tabrika: a step of Forget failed:', error));
  }
}

/** The Forgets owed to the relay, kept in chrome.storage.local and changed one at a time: `change` gives the new list. */
let owedTurn: Promise<unknown> = Promise.resolve();
function changeOwedForgets(change: (owed: string[]) => string[]): Promise<void> {
  const next = owedTurn.then(async () => {
    const stored: Record<string, unknown> = await chrome.storage.local.get(OWED_FORGETS_KEY);
    const owed = owedForgetsIn(stored[OWED_FORGETS_KEY]);
    const kept = change(owed);
    if (kept.length !== owed.length || kept.some((fingerprint, at) => fingerprint !== owed[at]))
      await chrome.storage.local.set({ [OWED_FORGETS_KEY]: kept });
  });
  owedTurn = next.catch(() => {});
  return next;
}

/** With a list of the relay's live pairings: the Forgets owed go again with a connection's first list, and a key it no
 * longer carries a pairing of is no longer owed (known-agents.ts, `owedForgetsPlan`). */
function settleForgets(list: readonly PairingItem[], firstOfConnection: boolean): Promise<void> {
  return changeOwedForgets((owed) => {
    const { send: owedMessages, keep } = owedForgetsPlan(owed, list, firstOfConnection);
    for (const message of owedMessages) send(message);
    return keep;
  });
}

async function forgetStep(step: Exclude<ForgetStep, { remove: string }>): Promise<void> {
  if ('end' in step) {
    send({ event: 'pairEnd', id: step.end });
  } else if ('closeTabs' in step) {
    await inGrantsTurn(() => applyGrantSteps(closePlan(step.closeTabs.pairing)));
    await Promise.allSettled(step.closeTabs.tabIds.map(removeOwn));
  } else if ('closeCard' in step) {
    const { tabId, link } = step.closeCard;
    const tab = pairTabs.get(tabId);
    if (tab?.id === link) {
      pairTabs.delete(tabId);
      send({ event: 'pairAnswer', id: tab.id, code: tab.code, allow: false });
    }
    await chrome.tabs.remove(tabId);
  } else if ('send' in step) {
    send(step.send);
  } else {
    notify(step.notify);
  }
}

/** Tells the person something, as a system notification (the manifest's `notifications`, 0.13.0); one the browser does
 * not show goes to the extension's log. */
function notify(text: string): void {
  chrome.notifications
    .create({ type: 'basic', iconUrl: chrome.runtime.getURL('icons/128.png'), title: 'Tabrika', message: text })
    .catch((error: unknown) => console.warn(`tabrika: a notification did not show (${text}):`, error));
}

/** Opens a card of the extension's own page in a new tab of its own, in the last window the person used, and gives the
 * tab. */
async function openCard(url: string): Promise<number> {
  const focused = await chrome.windows.getLastFocused({ windowTypes: ['normal'] }).catch(() => undefined);
  const where = focused?.id === undefined ? {} : { windowId: focused.id };
  const tab = await chrome.tabs.create({ url, active: true, ...where });
  const tabId = idOf(tab);
  // Chrome may put it in the agents' group, which hides it, and may say so only after it answered: it is the person's.
  // Read again now; a group it gets a moment later is taken off too, as for any new tab (tabs.onUpdated).
  await keepPersonsTab(await chrome.tabs.get(tabId).catch(() => tab)).catch(() => false);
  return tabId;
}

// ---- the icon's menu: End a pairing, Forget a local or known agent -------------------------------------------------

let menuTurn: Promise<void> = Promise.resolve();
/** The relay's last list of this profile's live pairings. */
let livePairings: readonly PairingItem[] = [];
/** The check at Allow as the relay last said it (0.13.1): on, and whether the computer can ask. */
let osCheck: OsCheck | undefined;
/** Whether the relay was asked to turn that check on or off, and has not sent its list since. */
let osAsking = false;

/** Rebuilds the icon's menu from the relay's list of this profile's live pairings. */
function showPairings(list: readonly PairingItem[]): Promise<void> {
  livePairings = list;
  return showMenu();
}

/** Rebuilds the icon's menu: Open Tabrika on top (0.19.0), the site access item while Tabrika lacks it, an End item per
 * live pairing with its sites and how many tabs it closes (else a greyed "No agent is paired"), the item that switches
 * This computer off while it is on (0.30.0), a Forget item per tool and folder (0.28.0) and per local agent the person
 * allowed, one per known agent (0.12.0), and the check at Allow's tick box while it shows (0.13.1), as the relay last
 * said it. */
function showMenu(): Promise<void> {
  home.moved(); // the home page and the badge show the same agents
  menuTurn = menuTurn.then(async () => {
    try {
      const { names: local, askers, every } = await locals.read().catch(() => NONE_KEPT);
      const tabs = await tabCounts().catch((): Record<string, number> => ({}));
      const known = (await listAgents(agentStore).catch((): KnownAgent[] => [])).map(({ fingerprint, name }) => ({
        fingerprint,
        name,
      }));
      const noAccess = hostAccess === false;
      const state = { home: true, tabs, noAccess, known, askers, every, ...(osCheck === undefined ? {} : { osCheck }) };
      await chrome.contextMenus.removeAll();
      for (const { id, title, parentId, enabled, type, checked } of menuItems(livePairings, local, new Date(), state)) {
        chrome.contextMenus.create({
          id,
          title,
          contexts: ['action'],
          ...(parentId === undefined ? {} : { parentId }),
          ...(enabled === false ? { enabled } : {}),
          ...(type === undefined ? {} : { type, checked: checked === true }),
        });
      }
    } catch (error) {
      console.warn('tabrika: the End and Forget items were not shown:', error);
    }
  });
  return menuTurn;
}

/** How many open tabs each live pairing's agent owns: what its End item closes. */
async function tabCounts(): Promise<Record<string, number>> {
  const [tabs, owners] = await Promise.all([chrome.tabs.query({}), readOwners()]);
  const counts: Record<string, number> = {};
  for (const { id, agent } of livePairings) {
    counts[id] = tabs.filter((tab) => ownerOf(tab, owners) === agent).length;
  }
  return counts;
}

chrome.storage.onChanged.addListener((changes, area) => {
  // a new known agent, or a tab an agent got or lost (the End items count them)
  if (area === 'local' && (OWNERS_KEY in changes || AGENTS_KEY in changes)) void showMenu();
  // a first change's ask opened or ended: the home page and the badge show it
  if (area === 'local' && GRANTS_KEY in changes) home.moved();
});

chrome.contextMenus.onClicked.addListener(({ menuItemId, checked }) => {
  if (menuItemId === HOME_ITEM) {
    home.openInTab().catch(notOpened);
    return;
  }
  if (menuItemId === OS_CHECK_ITEM) {
    switchCheck(checked === true);
    return;
  }
  if (menuItemId === ACCESS_ITEM) {
    void chrome.tabs
      .create({ url: `chrome://extensions/?id=${chrome.runtime.id}` })
      .catch((error: unknown) => console.warn("tabrika: Chrome's settings for Tabrika did not open:", error));
    return;
  }
  const id = endedBy(menuItemId);
  if (id !== undefined) send({ event: 'pairEnd', id });
  const notForgotten = (error: unknown) => console.warn('tabrika: Forget did not finish:', error);
  const agent = forgotBy(menuItemId);
  if (agent !== undefined) locals.forget(agent).catch(notForgotten);
  const asker = forgotAsker(menuItemId);
  if (asker !== undefined) locals.forgetAsker(asker).catch(notForgotten);
  if (menuItemId === EVERY_ITEM) locals.allowEvery(false).catch(notForgotten);
  const fingerprint = forgotKey(menuItemId);
  if (fingerprint !== undefined) forgetKnown(fingerprint).catch(notForgotten);
});

/** Asks the relay to turn the check at Allow on or off. Chrome ticks or unticks the menu's box at once: it shows what the
 * relay holds until the relay says it took the click (turning the check off asks the computer first, and a no keeps it
 * on), and the home page's switch the same. */
function switchCheck(on: boolean): void {
  osAsking = port !== undefined;
  send({ event: 'osCheck', on });
  void showMenu();
}

// ---- the browser's rules: a pairing held to its sites (0.11.0) -----------------------------------------------------
// A pairing that names its sites is held by session rules on its own tabs (grant-rules.ts builds them as plain data).
// Every change to them goes through one turn, so two changes never cross: the relay's lists, the tab plan of each tab
// event, the alarm at a pairing's end, the loss and return of site access. The relay runs a pairing's commands only
// once this profile said `grantHeld` for it since it connected, and the rules read back on each of its open tabs.

/** chrome.storage.local key: the pairings these rules hold (grant-rules.ts, `HeldGrant`). */
const GRANTS_KEY = 'grants';
/** chrome.storage.session key, set once a worker read the pairings in this browser session: missing, the browser
 * restarted or the extension reloaded, and the tab ids kept with them mean nothing. */
const GRANTS_SESSION_KEY = 'grantsSession';
/** The alarm at a pairing's end: this, then the pairing's id. */
const GRANT_ALARM = 'grant-end:';

/** The pairings these rules hold, read when the worker starts; changed in their turn only. */
let grants: HeldGrant[] = [];
let grantsTurn: Promise<unknown> = Promise.resolve();
/** Whether Tabrika has site access On all sites, which the rules need; undefined until it was read. */
let hostAccess: boolean | undefined;
/** What the relay heard of each pairing's rules on this connection (grantHeld or grantLost). */
let said: Record<string, 'held' | 'lost'> = {};

/** Runs a change to the rules after the ones before it. One that fails does not stop the next. */
function inGrantsTurn<T>(change: () => Promise<T>): Promise<T> {
  const next = grantsTurn.then(change);
  grantsTurn = next.catch(() => {});
  return next;
}

function grantsFailed(error: unknown): void {
  console.warn("tabrika: a change to the pairings' rules failed:", error);
}

/** Keeps a pairing, or its record as changed (in the rules' turn). */
async function holdGrant(grant: HeldGrant): Promise<void> {
  grants = [...grants.filter(({ id }) => id !== grant.id), grant];
  await saveGrants();
}

async function saveGrants(): Promise<void> {
  await chrome.storage.local.set({ [GRANTS_KEY]: grants });
}

async function readHostAccess(): Promise<boolean> {
  hostAccess = await chrome.permissions.contains({ origins: ['<all_urls>'] }).catch(() => false);
  return hostAccess;
}

/** The pairings not past their end. */
function liveGrants(): HeldGrant[] {
  const now = Date.now();
  return grants.filter(({ until }) => Date.parse(until) > now);
}

/** Tells the relay whether this browser holds a pairing's rules, and keeps what it heard on this connection. A held
 * pairing goes with its Write sites allowed so far (heldEvent): an Allow lost while the link was down reaches it so. */
function tell(event: 'grantHeld' | 'grantLost', id: string): void {
  const grant = event === 'grantHeld' ? grants.find((each) => each.id === id) : undefined;
  send(grant === undefined ? { event, id } : heldEvent(grant));
  if (port !== undefined) said[id] = event === 'grantHeld' ? 'held' : 'lost';
}

/** When the worker starts, before it connects: the pairings held, their tab ids forgotten after a browser restart or
 * an extension reload (grantsAtStart), each live one's alarm set and the expired ones closed, then dropped
 * (startPlan); the site permissions of a pairing no longer held undone, and the live ones' set again, after a browser
 * restart, an extension reload or a change cut short (settleSitePermissions); each live one's
 * open first-write asks end as no answer once their 5 minutes passed, else wait again, since an update clears the
 * alarms (writeAsksStartPlan; the relay hears the ends once connected); then the agents' tabs go under their pairings'
 * rules again at once, without waiting for the relay. */
function startGrants(): Promise<void> {
  return inGrantsTurn(async () => {
    const stored: Record<string, unknown> = await chrome.storage.local.get(GRANTS_KEY).catch(() => ({}));
    const session: Record<string, unknown> = await chrome.storage.session.get(GRANTS_SESSION_KEY).catch(() => ({}));
    const sameSession = session[GRANTS_SESSION_KEY] === true;
    grants = grantsAtStart(stored[GRANTS_KEY], sameSession);
    if (!sameSession) {
      await saveGrants();
      await chrome.storage.session.set({ [GRANTS_SESSION_KEY]: true }).catch(() => {});
    }
    await applyGrantSteps(startPlan(grants, Date.now()));
    await settleSitePermissions(!sameSession);
    const now = Date.now();
    for (const grant of [...grants]) await firstWrites.start(grant, now);
    await readHostAccess();
    await restoreTabs();
  });
}

/** The pairings a device allowed that this profile did not hold, and the person was told of. */
const refusedTold = new Set<string>();

/** The relay's list of this profile's live pairings and its own port: the rules follow them, then they are checked and
 * said held. A new pairing starts with the sites the person ticked in this profile's page for its link (`firstTicks`),
 * kept with it before any rule is set; the relay's list says nothing of them. One a device allowed (0.22.0) is held to
 * what its passkey signed, its ticks included, and keeps that device, which may answer its first changes (0.23.0); or
 * it is said lost, and the person is told (device-allows.ts). */
function holdPairings(list: readonly PairingItem[], ownPort: number): Promise<void> {
  return inGrantsTurn(async () => {
    const holds = (id: string): boolean => grants.some((grant) => grant.id === id);
    const given = await deviceAllows.given(list, holds);
    const ticked = (link: string): readonly string[] => given.ticks.get(link) ?? firstTicks.of(link);
    const allowedBy = (link: string) => given.devices.get(link);
    await applyGrantSteps(pairingsPlan(grants, given.list, Date.now(), ownPort, ticked, allowedBy));
    for (const { id } of list) if (holds(id)) firstTicks.held(id);
    for (const { id, words } of given.refused) {
      if (said[id] !== 'lost') tell('grantLost', id);
      if (!refusedTold.has(id)) notify(words);
      refusedTold.add(id);
    }
    for (const id of refusedTold) if (!list.some((item) => item.id === id)) refusedTold.delete(id);
    await holdAgain();
    void showMenu();
  });
}

/** The agents' tabs the rules do not carry (after an extension reload or a browser restart) go under their pairing's
 * rules, or close (restorePlan): each tab on its own, so that one that fails holds up no other pairing. */
async function restoreTabs(): Promise<void> {
  await ownersTurn; // a browser restart forgets the owners first
  const [tabs, owners] = await Promise.all([chrome.tabs.query({}), readOwners()]);
  const now = Date.now();
  for (const tab of tabs) {
    const agent = ownerOf(tab, owners);
    if (agent === undefined || tab.id === undefined) continue;
    const plan = restorePlan(grants, { tabId: tab.id, agent, url: urlOf(tab) }, now);
    if (plan !== undefined) await runTabPlan(plan.event, plan.steps).catch(grantsFailed);
  }
}

/** At each relay list, when site access comes back and every minute (in the rules' turn): an agent's tab the rules do
 * not carry is taken back or closed; then, with every pairing held (an expired one ends, its tabs first), the rules are
 * set again where the read back misses an open tab, and each pairing is said held, or lost without site access or with
 * rules that do not read back (connectPlan, heldPlan). */
async function holdAgain(): Promise<void> {
  await readHostAccess();
  await restoreTabs();
  const [tabs, owners] = await Promise.all([chrome.tabs.query({}), readOwners()]);
  const now = Date.now();
  const open = tabs.flatMap((tab) => (tab.id === undefined ? [] : [{ tabId: tab.id, agent: ownerOf(tab, owners) }]));
  const openTabs = openTabsOf(grants, open, now);
  const readBack = await chrome.declarativeNetRequest.getSessionRules();
  await applyGrantSteps(connectPlan(grants, readBack, openTabs, hostAccess === true, { now, said }), openTabs);
}

chrome.permissions.onAdded.addListener(() => {
  inGrantsTurn(async () => {
    await holdAgain();
    void showMenu();
  }).catch(grantsFailed);
});

chrome.permissions.onRemoved.addListener(() => {
  inGrantsTurn(async () => {
    if (!(await readHostAccess())) await applyGrantSteps(accessLostPlan(grants, said));
    void showMenu();
  }).catch(grantsFailed);
});

/** Sets a pairing's rules on these tabs, in one change that removes its block and adds it back, its Write sites not
 * allowed yet with the Read rules; then keeps the tabs. */
async function setGrantRules(grant: HeldGrant, tabIds: readonly number[]): Promise<void> {
  await chrome.declarativeNetRequest.updateSessionRules({
    removeRuleIds: blockIds(grant.firstId),
    addRules: rulesFor(grant, { firstId: grant.firstId, tabIds, writeAllowed: grant.writeAllowed }),
  });
  grant.tabIds = [...tabIds];
  await saveGrants();
}

/** The open tabs of a pairing: the ones its rules carry, and every tab its agent owns. */
async function pairingTabs(id: string): Promise<number[]> {
  const grant = grants.find((each) => each.id === id);
  const agent = grant?.agent ?? livePairings.find((pairing) => pairing.id === id)?.agent;
  const [tabs, owners] = await Promise.all([chrome.tabs.query({}), readOwners()]);
  const open = new Set(tabs.map(({ id: tabId }) => tabId));
  const owned = tabs.filter((tab) => agent !== undefined && ownerOf(tab, owners) === agent).map(idOf);
  return [...new Set([...(grant?.tabIds ?? []).filter((tabId) => open.has(tabId)), ...owned])];
}

/** Applies the steps in order (in the rules' turn); one that fails does not stop the next, and no later step drops a
 * pairing's rules while a tab of it is open (`dropIfClosed`). `openTabs`: each pairing's open tabs, which a `grantHeld`
 * step checks its rules on. */
async function applyGrantSteps(
  steps: readonly GrantStep[],
  openTabs?: Readonly<Record<string, readonly number[]>>,
): Promise<void> {
  for (const step of steps) {
    await applyGrantStep(step, openTabs).catch((error: unknown) =>
      console.warn('tabrika: a step of the rules failed:', error),
    );
  }
}

async function applyGrantStep(
  step: GrantStep,
  openTabs: Readonly<Record<string, readonly number[]>> | undefined,
): Promise<void> {
  if ('hold' in step) {
    await holdGrant(step.hold);
  } else if ('alarm' in step) {
    await chrome.alarms.create(`${GRANT_ALARM}${step.alarm.id}`, { when: step.alarm.when });
  } else if ('setRules' in step) {
    const grant = grants.find(({ id }) => id === step.setRules.id);
    if (grant !== undefined) await setGrantRules(grant, step.setRules.tabIds);
  } else if ('removeRules' in step) {
    await chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: step.removeRules });
  } else if ('closeTabs' in step) {
    // the pairing ended, was removed, ran out or was lost: nothing it set outlasts that
    await undoSitePermissions(step.closeTabs);
    const tabIds = await pairingTabs(step.closeTabs);
    const closed = await Promise.allSettled(tabIds.map(removeOwn));
    for (const result of closed) {
      if (result.status === 'rejected') console.warn("tabrika: a pairing's tab did not close:", result.reason);
    }
  } else if ('dropIfClosed' in step) {
    // read again: a tab that did not close keeps the pairing's rules and record
    const left = await pairingTabs(step.dropIfClosed);
    if (left.length > 0) console.warn(`tabrika: tabs ${left.join(', ')} did not close: their rules stay`);
    await applyGrantSteps(whenClosedPlan(step.dropIfClosed, left));
  } else if ('dropRules' in step) {
    const grant = grants.find(({ id }) => id === step.dropRules);
    if (grant === undefined) return;
    await chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: blockIds(grant.firstId) });
    grants = grants.filter(({ id }) => id !== step.dropRules);
    delete said[grant.id];
    await saveGrants();
    await chrome.alarms.clear(`${GRANT_ALARM}${grant.id}`);
    await firstWrites.ended(grant);
  } else if ('grantHeld' in step) {
    const grant = grants.find(({ id }) => id === step.grantHeld);
    if (grant === undefined) return;
    // read back again: a change that failed above, or no site access, says it lost and closes its tabs
    const tabIds = openTabs !== undefined && Object.hasOwn(openTabs, grant.id) ? openTabs[grant.id] : grant.tabIds;
    const readBack = await chrome.declarativeNetRequest.getSessionRules();
    const verdict = heldPlan(grant, readBack, tabIds ?? grant.tabIds, hostAccess === true, said);
    for (const next of verdict) if ('grantHeld' in next) tell('grantHeld', next.grantHeld);
    await applyGrantSteps(verdict.filter((next) => !('grantHeld' in next)));
  } else if ('grantLost' in step) {
    tell('grantLost', step.grantLost);
  } else {
    send({ event: 'pairEnd', id: step.pairEnd.id, why: step.pairEnd.why });
  }
}

/** A tab event, through the tab plan, in the rules' turn, on every pairing held, an expired one too until its end
 * closes its tabs. A tab its rules could not take closes (failedPlan): its agent would drive it with none. */
function tabEvent(event: TabEvent): void {
  inGrantsTurn(async () => {
    const steps = event.kind === 'opened' ? openedPlan(event, grants) : tabPlan(event, grants);
    const refused = steps.find((step): step is { refuse: string } => 'refuse' in step);
    if (refused !== undefined) {
      console.warn('tabrika:', refused.refuse);
      return;
    }
    await runTabPlan(event, steps);
  }).catch(grantsFailed);
}

/** Runs a tab plan's steps; when one fails, the plan for a failed step (failedPlan). */
async function runTabPlan(event: TabEvent, steps: readonly TabStep[]): Promise<void> {
  try {
    await runTabSteps(steps);
  } catch (error) {
    console.warn("tabrika: a tab was not taken under its pairing's rules:", error);
    await runTabSteps(failedPlan(event, steps));
  }
}

/** A new tab for an agent whose pairing names its sites (in the rules' turn): made at `about:blank`, under the
 * pairing's rules, given to the agent, then sent to `url`; the relay's ask is answered only after the three. */
async function openHeldTab(agent: string, url: string, windowId: number): Promise<number> {
  const grant = liveGrants().find((each) => each.agent === agent);
  if (grant !== undefined && !(await readHostAccess())) {
    throw new Error(
      'tabrika: this browser lacks site access On all sites, so it cannot hold the pairing to its sites: ask the ' +
        'person to right-click the Tabrika icon',
    );
  }
  const steps = tabPlan({ kind: 'create', id: grant?.id ?? '', url }, liveGrants());
  const refused = steps.find((step): step is { refuse: string } => 'refuse' in step);
  if (refused !== undefined) throw new Error(refused.refuse);
  const made = await runTabSteps(steps, { agent, windowId });
  if (made === undefined) throw new Error('tabrika: the new tab was not made');
  return made;
}

/** Runs a tab plan's steps in order (in the rules' turn). With `opening`, a `create` step makes the agent's new tab,
 * which goes to the agent once its rules are set, and is closed again if a later step fails; returns its id. */
async function runTabSteps(
  steps: readonly TabStep[],
  opening?: { agent: string; windowId: number },
): Promise<number | undefined> {
  let made: number | undefined;
  const named = (tabId: number): number => {
    if (tabId !== NEW_TAB) return tabId;
    if (made === undefined) throw new Error('tabrika: a step names a tab not made yet');
    return made;
  };
  try {
    for (const step of steps) {
      if ('create' in step) {
        if (opening === undefined) continue;
        const tab = await chrome.tabs.create({ windowId: opening.windowId, url: step.create, active: false });
        made = idOf(tab);
        await chrome.tabs.update(made, { autoDiscardable: false });
      } else if ('setRules' in step) {
        const grant = grants.find(({ id }) => id === step.setRules.id);
        if (grant === undefined) throw new Error('tabrika: the pairing is no longer held');
        await setGrantRules(grant, step.setRules.tabIds.map(named));
        if (opening !== undefined && made !== undefined) await adopt(opening.agent, await chrome.tabs.get(made));
      } else if ('navigate' in step) {
        await chrome.tabs.update(named(step.navigate.tabId), { url: step.navigate.url });
      } else if ('close' in step) {
        await closeTab(step.close, step.orLost);
      } else if ('give' in step) {
        await giveTab(step.give.tabId, step.give.agent);
      } else if ('pairEnd' in step) {
        send({ event: 'pairEnd', id: step.pairEnd.id, why: step.pairEnd.why });
      } else {
        throw new Error(step.refuse);
      }
    }
  } catch (error) {
    if (made !== undefined) await removeOwn(made).catch(() => {});
    throw error;
  }
  return made;
}

/** Closes an agent's tab for a reason of the extension's own, which the relay hears with the tab's end (`ours`). A tab the
 * relay asks to close (`closeTab`) is not one: the relay knows of it. */
async function removeOwn(tabId: number): Promise<void> {
  closing.add(tabId);
  try {
    await chrome.tabs.remove(tabId);
  } catch (error) {
    closing.delete(tabId);
    throw error;
  }
}

/** Closes a tab; one that stays open is said, and with `orLost` the relay hears this browser no longer holds that
 * pairing. */
async function closeTab(tabId: number, orLost: string | undefined): Promise<void> {
  const failed = await removeOwn(tabId).then(
    () => undefined,
    (error: unknown) => error,
  );
  if (failed === undefined) return;
  const open = await chrome.tabs.get(tabId).then(
    () => true,
    () => false,
  );
  if (!open) return; // gone already
  console.warn(`tabrika: tab ${tabId} did not close:`, failed);
  if (orLost === undefined) return;
  tell('grantLost', orLost);
  await undoSitePermissions(orLost);
}

/** A tab a pairing's tab opened, under the pairing's rules now: it goes to the agent, and the relay hears of it. */
async function giveTab(tabId: number, agent: string): Promise<void> {
  try {
    const tab = await chrome.tabs.get(tabId);
    await adopt(agent, tab);
    if (debuggable(urlOf(tab))) await report('tabCreated', tabId);
  } catch (error) {
    console.warn('tabrika: a new tab of a pairing was not given to its agent:', error);
  }
}

chrome.webNavigation.onCreatedNavigationTarget.addListener(({ sourceTabId, tabId, url }) => {
  pageOpens(tabId);
  tabEvent({ kind: 'opened', sourceTabId, tabId, url });
});

chrome.tabs.onReplaced.addListener((addedTabId, removedTabId) =>
  tabEvent({ kind: 'replaced', addedTabId, removedTabId }),
);

// ---- the site permissions a pairing sets (0.18.0) -------------------------------------------------------------------
// The browser's own site settings, set for a pairing's sites from the plans of site-permissions.ts, always in the
// rules' turn. Chrome keeps them past a restart and drops them by type alone, so each is kept with its pairing before it
// is set, and undoing one pairing's sets the others' again.

/** chrome.storage.local key, missing while this extension holds no site setting: `changing` from before a change until
 * the browser took all of it, so that one cut short or failed is put right (`settleSitePermissions`), else `held`. */
const SITE_SETTINGS_KEY = 'sitePermissions';
/** How long the browser has for one site setting: past it the change fails, and holds up no other pairing. */
const SITE_SETTING_MS = 10_000;

const inTime = <T>(call: Promise<T>): Promise<T> => within(call, SITE_SETTING_MS, 'a site setting');

/** The browser's site setting of this permission. */
function siteSetting(type: SitePermissionType): chrome.contentSettings.ContentSetting<SitePermissionSetting> {
  const all = chrome.contentSettings as typeof chrome.contentSettings | undefined;
  const setting = all?.[type];
  if (setting === undefined) throw new Error(`this browser gives extensions no ${type} setting`);
  return setting;
}

const settingNow = async (type: SitePermissionType, origin: string): Promise<SitePermissionSetting> =>
  (await inTime(siteSetting(type).get({ primaryUrl: `${origin}/` }))).setting;

/** Sets it for the site's own pages: with no `secondaryPattern` it would hold where any other site embeds it too. */
async function setSiteSetting({ type, origin, setting }: SitePermission): Promise<void> {
  const pattern = patternOf(origin);
  await inTime(
    siteSetting(type).set({ primaryPattern: pattern, secondaryPattern: pattern, setting, scope: 'regular' }),
  );
}

/** The relay asks for a change of a pairing's site permissions: planned from the browser's settings now, kept with the
 * pairing, then set and read back; one the browser does not take is undone, and the agent hears why. */
async function changeSitePermission(id: string, change: SitePermissionChange): Promise<{ refused?: string }> {
  const grant = liveGrants().find((each) => each.id === id);
  if (grant === undefined) return { refused: 'tabrika: this browser holds no live pairing for this agent' };
  // what an earlier change left in the browser would read as the person's own
  const settled = await settleSitePermissions();
  if ('reset' in change ? !(await undoSitePermissions(id)) : !settled) {
    return { refused: `tabrika: ${grant.agent} changed no permission: the browser did not undo an earlier change` };
  }
  if ('reset' in change) return {};
  const tabs = await Promise.all(grant.tabIds.map((tabId) => chrome.tabs.get(tabId).then(urlOf, () => '')));
  const origins = changedOrigins(grant.sites, change.origin, tabs, inSites);
  if (origins === undefined) return { refused: `tabrika: ${grant.agent} may not change a permission off its sites` };
  const failed = (error: unknown): { refused: string } => {
    const why = error instanceof Error ? error.message : String(error);
    return { refused: `tabrika: ${grant.agent} changed no permission (${change.types.join(', ')}): ${why}` };
  };
  let current: CurrentSetting[];
  try {
    current = await Promise.all(
      change.types.flatMap((type) =>
        origins.map(async (origin) => ({ type, origin, setting: await settingNow(type, origin) })),
      ),
    );
  } catch (error) {
    return failed(error);
  }
  const plan = permissionPlan(grants, id, change, origins, current, Date.now());
  if ('refused' in plan) return { refused: plan.refused };
  if (plan.set.length === 0) return {};
  const before = grant.permissions ?? [];
  try {
    await chrome.storage.local.set({ [SITE_SETTINGS_KEY]: 'changing' });
    grant.permissions = plan.permissions;
    await saveGrants();
    for (const each of plan.set) await setSiteSetting(each);
    for (const { type, origin, setting } of plan.set) {
      if ((await settingNow(type, origin)) !== setting) throw new Error(`the browser did not take it on ${origin}`);
    }
    await sitePermissionsTaken();
    return {};
  } catch (error) {
    grant.permissions = before;
    await saveGrants().catch(settingsFailed);
    await settleSitePermissions();
    return failed(error);
  }
}

const settingsFailed = (error: unknown): void =>
  console.warn("tabrika: a pairing's site permissions were not undone, and are within a minute:", error);

/** Undoes what a pairing set, and sets again what the others did on those permissions; whether the browser took it. One
 * that fails is tried again every minute, and before the next change. */
async function undoSitePermissions(id: string): Promise<boolean> {
  const grant = grants.find((each) => each.id === id);
  const set = grant?.permissions ?? [];
  if (grant === undefined || set.length === 0) return true;
  grant.permissions = [];
  try {
    await chrome.storage.local.set({ [SITE_SETTINGS_KEY]: 'changing' });
    await saveGrants();
    await applyPermissionSteps(restoredPermissions(grants, [...new Set(set.map(({ type }) => type))]));
    await sitePermissionsTaken();
    return true;
  } catch (error) {
    settingsFailed(error);
    return false;
  }
}

/** The browser's site settings are as the pairings kept them. */
async function sitePermissionsTaken(): Promise<void> {
  if (grants.some(({ permissions = [] }) => permissions.length > 0)) {
    await chrome.storage.local.set({ [SITE_SETTINGS_KEY]: 'held' });
  } else await chrome.storage.local.remove(SITE_SETTINGS_KEY);
}

/** Puts a change that was cut short or failed right: every site setting this extension made is dropped, and the live
 * pairings' are set again; whether the browser took it. Nothing while they are as kept, since a page may be using one,
 * but in a new browser session or after the extension reloaded (`again`). */
async function settleSitePermissions(again = false): Promise<boolean> {
  try {
    const { [SITE_SETTINGS_KEY]: state } = await chrome.storage.local.get(SITE_SETTINGS_KEY);
    if (state === undefined || (state === 'held' && !again)) return true;
    await chrome.storage.local.set({ [SITE_SETTINGS_KEY]: 'changing' });
    await applyPermissionSteps(restoredPermissions(liveGrants(), PERMISSION_TYPES));
    await sitePermissionsTaken();
    return true;
  } catch (error) {
    settingsFailed(error);
    return false;
  }
}

async function applyPermissionSteps({ clear, set }: PermissionSteps): Promise<void> {
  for (const type of clear) await inTime(siteSetting(type).clear({ scope: 'regular' }));
  for (const each of set) await setSiteSetting(each);
}

// ---- the agents on this computer: local-agents.ts ------------------------------------------------------------------

const locals = new LocalNames({ openCard, ownName, mayAnswerIn, send, changed: () => void showMenu() });
// only a new install: an update or a reload keeps what the person chose, or never did
chrome.runtime.onInstalled.addListener(({ reason }) => {
  if (reason !== 'install') return;
  locals
    .installed()
    .catch((error: unknown) => console.warn('tabrika: a new install keeps asking about agents:', error));
});

// ---- the first change on each Write site (0.13.0): first-write.ts ----------------------------------------------------

const firstWrites = new FirstWrites({
  grants: () => grants,
  hold: holdGrant,
  setRules: setGrantRules,
  inTurn: inGrantsTurn,
  failed: grantsFailed,
  mayAnswerIn,
  openCard,
  relay: () => ({ up: port !== undefined, listed: listedOnce, osCheck }),
  send,
  changed: () => home.moved(),
});
firstWrites.listen();

/** The answers of the device that allowed a pairing about its first changes (0.23.0): device-writes.ts. */
const deviceWrites = new DeviceWrites({ devices, firstWrites, grants: () => grants, inTurn: inGrantsTurn });

// ---- the home page and the badge (0.19.0): home.ts, home-door.ts -----------------------------------------------------

/** How long a new worker waits for the relay's first list before the home page says it is not connected: the native host
 * waits for a relay that does not run, and says nothing meanwhile. */
const LINK_WAIT_MS = 5_000;
const startedAt = Date.now();
/** Whether the relay's link closed since this worker started. */
let linkLost = false;

function linkNow(): HomeState['link'] {
  if (port !== undefined && listedOnce) return 'up';
  return linkLost || Date.now() - startedAt >= LINK_WAIT_MS ? 'down' : 'starting';
}

/** What the home page and the badge are made of, as it stands now. */
async function homeParts(): Promise<HomeParts> {
  const [tabs, owners, local, saved, own, { list, older, unread }] = await Promise.all([
    chrome.tabs.query({}),
    readOwners(),
    locals.read().catch(() => NONE_KEPT),
    listAgents(agentStore).catch((): KnownAgent[] => []),
    ownName(),
    hubs.forPage(),
  ]);
  const atWork = tabs.flatMap((tab) => {
    const agent = tab.id !== undefined && attached.has(tab.id) ? ownerOf(tab, owners) : undefined;
    return agent === undefined ? [] : [agent];
  });
  const standing = (pairing: string, site: string) => firstWrites.standing(pairing, site);
  const { devices: added, adding } = await devices.forPage(new Set(list.flatMap(({ id, on }) => (on ? [id] : []))));
  return {
    link: linkNow(),
    pairings: livePairings,
    grants,
    standing,
    atWork,
    seeing,
    local: local.names,
    askers: local.askers,
    stopped: local.stopped,
    askerOf: (agent) => locals.askerOf(agent),
    every: local.every,
    ownTabs: everyTab(local),
    saved,
    hubs: list,
    devices: added,
    adding,
    older,
    unread,
    own,
    osCheck,
    osAsking,
  };
}

/** A step of a click on the home page: what the icon's menu or a first change's card does, by the same function. */
async function homeStep(step: Exclude<HomeStep, { name: string }>): Promise<boolean> {
  if ('answer' in step) {
    const { pairing, site, until, allow } = step.answer;
    return firstWrites.homeAnswer(pairing, site, until, allow);
  }
  if ('hub' in step) {
    if (!(await hubs.switch(step.hub, step.on))) return false;
    if (!step.on) {
      await closeHubCards(step.hub);
      await devices.hubOff(step.hub);
    }
  } else if ('send' in step) send(step.send);
  else if ('forgetKey' in step) await forgetKnown(step.forgetKey);
  else if ('forgetLocal' in step) await locals.forget(step.forgetLocal);
  else if ('forgetAsker' in step) await locals.forgetAsker(step.forgetAsker);
  else if ('stopLocal' in step) await locals.stop(step.stopLocal);
  else if ('every' in step) return locals.allowEvery(step.every);
  else if ('ownTabs' in step) return locals.allowOwnTabs(step.ownTabs);
  else switchCheck(step.check);
  return true;
}

const home = new Home({
  parts: homeParts,
  driven: attached,
  mayAnswerIn,
  openTab: openCard,
  run: homeStep,
  change: (change) => hubs.ask(change),
  device: (action) => devices.clicked(action),
});
home.listen();
setTimeout(() => home.moved(), LINK_WAIT_MS);

// ---- start --------------------------------------------------------------------------------------------------------

function browserName(): string {
  type Brands = { userAgentData?: { brands: { brand: string }[] } };
  const brands = (navigator as WorkerNavigator & Brands).userAgentData?.brands ?? [];
  return brands.map(({ brand }) => brand).find((brand) => !/^(Chromium|Not.A.Brand)$/.test(brand)) ?? 'Chromium';
}

/** This browser as the person knows it: its name, and the account or the short name of the profile. */
async function ownName(): Promise<string> {
  const profile = await profileName();
  return profile === '' ? browserName() : `${browserName()} (${profile})`;
}

async function rememberActiveTabs(): Promise<void> {
  for (const tab of await chrome.tabs.query({ active: true })) {
    if (tab.id !== undefined) activeTabs.set(tab.windowId, tab.id);
  }
}

void chrome.alarms.create(RECONNECT_ALARM, { periodInMinutes: 1 });
void rememberActiveTabs();
// The pairings' alarms are set before the worker connects.
void Promise.all([detachLeftovers(), forgetLeftovers(), startGrants().catch(grantsFailed)]).finally(connect);
