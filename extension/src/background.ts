// The Tabrika extension: a thin, privileged transport. It attaches the debugger to tabs, runs Chrome DevTools Protocol
// commands, opens and closes background tabs, and reports what happens. The relay decides everything else.
import { BUILD } from './build.js';
import { claim, claimsOf, DOWNLOAD_CLOCK_SLACK_MS, pickDownload } from './downloads.js';
import { addressOf, countDrop, type PageDrops } from './drops.js';
import {
  ASK_MS,
  accessLostPlan,
  alarmPlan,
  BLOCKED,
  blockIds,
  closePlan,
  connectPlan,
  type FirstWriteStep,
  failedPlan,
  firstWritePlan,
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
  type WriteAnswer,
  whenClosedPlan,
  writeAllowPlan,
  writeAskOpen,
  writeAsksStartPlan,
  writeCardAddress,
  writeCardOf,
  writeCardState,
  writeNoticeId,
  writeNoticeOf,
} from './grant-rules.js';
import { AGENTS_KEY, indexedDbKeys, storedAgents } from './key-store.js';
import {
  type ForgetStep,
  forgetPlan,
  forget as forgetSaved,
  fromBase64url,
  isSaved,
  type KnownAgent,
  listAgents,
  lookAlike,
  lookup,
  nameFree,
  OWED_FORGETS_KEY,
  owedForgetsIn,
  owedForgetsPlan,
  save,
  signExporter,
  VALUE_BYTES,
  verifyAgent,
} from './known-agents.js';
import { attachWithin, DEBUGGER_LIMIT_MS, SCRIPT_LIMIT_MS, within } from './limit.js';
import {
  ACCESS_ITEM,
  cardAllowed,
  cardOpen,
  endedBy,
  forgotBy,
  forgotKey,
  fromConsentPage,
  grantFrom,
  isAgentName,
  type LocalAgents,
  localAgentsIn,
  localAllowed,
  meetingPointSwap,
  menuItems,
  type Navigation,
  newInstallId,
  type OpenedLink,
  OS_CHECK_ITEM,
  offersDifferent,
  type PagePrompt,
  pairingLinkIn,
  swappedLink,
  takesCode,
  typedCode,
  type Vouched,
  vouchedPrompt,
} from './pairing.js';
import { leavesAgentsGroup, marksOpened, mayShowConsent, NO_GROUP } from './person-tabs.js';
import type {
  Command,
  ExtensionMessage,
  KeyVerdict,
  OsCheck,
  PairingItem,
  PairPrompt,
  Request,
  SavedFile,
  SignedKey,
  SitePermissionChange,
  SitePermissionSetting,
  SitePermissionType,
  Target,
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

/** The native messaging host that pipes messages to the relay (installed by setup: src/setup/files.ts). */
const HOST = 'dev.tabrika';
const RETRY_MIN_MS = 1_000;
const RETRY_MAX_MS = 30_000;
/** Reconnects when the service worker was stopped while it waited to retry. */
const RECONNECT_ALARM = 'reconnect';
/** chrome.storage.local key: which agent owns each tab (see Owners). Local, so an extension reload keeps it. */
const OWNERS_KEY = 'owners';
/** Tabs the debugger can attach to. */
const DEBUGGABLE = /^(https?|file):|^about:blank$/;

let port: chrome.runtime.Port | undefined;
let retryMs = RETRY_MIN_MS;
/** The tabs this extension's debugger is attached to. */
const attached = new Set<number>();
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

function connect(): void {
  if (port) return;
  port = chrome.runtime.connectNative(HOST);
  said = {}; // a new connection has heard nothing of the pairings' rules
  listedOnce = false; // nor of the Forgets owed to the relay
  port.onMessage.addListener((request: Request) => void handle(request));
  port.onDisconnect.addListener(() => {
    console.warn('tabrika: relay link closed:', chrome.runtime.lastError?.message ?? 'host exited');
    port = undefined;
    said = {};
    relayPort = undefined;
    meetingPoint = undefined;
    lostPairPages();
    // a first-write Allow the relay was asked about and has not answered waits for the next connection (0.13.1)
    inGrantsTurn(() => holdWriteConfirms()).catch(grantsFailed);
    void showPairings([]);
    void detachAll();
    setTimeout(connect, retryMs);
    retryMs = Math.min(retryMs * 2, RETRY_MAX_MS);
  });
  void Promise.all([profileName(), installId()]).then(([profile, install]) =>
    send({
      event: 'hello',
      browser: browserName(),
      userAgent: navigator.userAgent,
      version: chrome.runtime.getManifest().version,
      build: BUILD,
      profile,
      ...(install === '' ? {} : { install }),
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
 * first-write ask or answer waits for the next connection: sendWriteEvent). */
function send(message: ExtensionMessage): void {
  port?.postMessage(message);
}

/** A first-write ask or answer (0.13.0). An Allow's ask to the relay (`firstWriteConfirm`, 0.13.1) goes its own way:
 * confirmWrite. */
type WriteEvent = Extract<ExtensionMessage, { event: 'firstWriteAsk' | 'firstWriteAnswer' }>;

/** The first-write asks and answers the relay has not heard: sent while the link was down, or before this connection's
 * first relay list (as the worker starts, before it connects), they go with that list, once, in order. An Allow also
 * goes with each `grantHeld` (heldEvent), and the relay tells the agent once per site. Kept while this worker lives. */
let owedWriteEvents: WriteEvent[] = [];

/** Sends a first-write ask or answer to the relay, or keeps it for the next connection's first list. */
function sendWriteEvent(message: WriteEvent): void {
  if (port === undefined || !listedOnce) owedWriteEvents.push(message);
  else send(message);
}

/** This connection's first relay list came: the first-write asks and answers it owes go now. */
function sendOwedWriteEvents(): void {
  const owed = owedWriteEvents;
  owedWriteEvents = [];
  for (const message of owed) send(message);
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
      meetingPoint = request.meetingPoint;
      osCheck = request.osCheck;
      // the Forgets the relay may not have heard go again with this connection's first list, until it lists them no more
      settleForgets(request.list, !listedOnce).catch((error: unknown) =>
        console.warn('tabrika: the Forgets owed to the relay were not settled:', error),
      );
      if (!listedOnce) {
        listedOnce = true;
        sendOwedWriteEvents();
        // then the first-write Allows held for the relay (0.13.1), each asked now
        inGrantsTurn(() => sendHeldWriteConfirms()).catch(grantsFailed);
      }
      await showPairings(request.list);
      // a first-write card that said the computer cannot ask asks again once the check is off (0.13.1)
      if (osCheck?.on !== true) inGrantsTurn(() => writeCardsAgain()).catch(grantsFailed);
      // Each connection starts with this list: the rules of the pairings it names are checked, then said held.
      holdPairings(request.list, request.port).catch(grantsFailed);
      return null;
    case 'localAsk':
      return localAsk(request.agent, request.all, request.ask !== false);
    case 'closeTabs':
      // The relay ended the pairing: its tabs close, then its rules go once none is left; the answer says they are
      // closed, or fails naming those left, which keep their rules (the relay then closes them itself too).
      await inGrantsTurn(async () => {
        await applyGrantSteps(closePlan(request.pairing));
        const left = await pairingTabs(request.pairing);
        if (left.length > 0) throw new Error(`tabrika: tabs ${left.join(', ')} of the pairing did not close`);
      });
      return null;
    case 'signExporter':
      return signFor(request);
    case 'nameCheck':
      return nameCheckFor(request);
    case 'lookupAgain':
      // asked as the relay records an Allow: a key forgotten since its card opened pairs nothing
      return { saved: await isSaved(agentStore, request.fingerprint) };
    case 'firstWriteConfirmed':
      await inGrantsTurn(() => writeConfirmed(request.pairing, request.site, request.result));
      return null;
    case 'sitePermission':
      return inGrantsTurn(() => changeSitePermission(request.pairing, request.change));
  }
}

/** Reloads the extension from its folder when the relay runs newer code there, so an update needs no click: never while
 * a tab is debugged (its agent would lose it), and once per version, so a folder whose manifest still says an older
 * version cannot make it reload again and again. */
async function reloadFor(version: string, build?: string): Promise<boolean | 'stale'> {
  if (attached.size > 0) return false;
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
      return tab && DEBUGGABLE.test(urlOf(tab)) ? [toTarget(info, tab, owners)] : [];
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
// The agents' tabs share one tab group per window: collapsed, purple and titled 🪟, so it takes one emoji's width in the
// tab strip however many agents work. Which agent owns each tab is kept here, with the group the tab was put in. A tab
// belongs to its agent only while it is still in that group: one the person drags out is theirs again.

/** The agents' group's title: the window of Tabrika's logo. Ownership goes by group id, never by this title. */
const GROUP_TITLE = '🪟';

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
      // a group an earlier version titled (🌶️) takes today's title
      if (group.title !== GROUP_TITLE) await chrome.tabGroups.update(group.id, { title: GROUP_TITLE });
      // Owner first: the tab's move into the group then reports it with its agent.
      await writeOwners({ ...owners, [tabId]: { agent, groupId: group.id } });
      await chrome.tabs.group({ tabIds: tabId, groupId: group.id });
      return;
    }
    const groupId = await chrome.tabs.group({ tabIds: tabId, createProperties: { windowId: tab.windowId } });
    await chrome.tabGroups.update(groupId, { title: GROUP_TITLE, color: 'purple', collapsed: true });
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

/** Where the tab is, or is going: a tab still loading its first page has an empty url and a pendingUrl. */
function urlOf(tab: chrome.tabs.Tab): string {
  return tab.pendingUrl || tab.url || '';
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
    if (await isAgentTab(tabId)) await clearForeignFrames(tabId);
    await attachWithin(chrome.debugger, tabId, endLateAttach(tabId));
    attached.add(tabId);
    void quietDownloads();
  });
  return targetOf(tabId);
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

/** What an agent hears about a tab left to other extensions. */
function givenUpMessage(extensions: readonly string[]): string {
  const named = extensions.length > 0 ? extensions.join(', ') : 'unknown';
  return (
    `another extension (${named}) keeps putting its frame into this page, often a password manager on a sign-in or ` +
    'confirm page: Tabrika leaves the page to it and to the person. Ask the person to do this step in a tab of their ' +
    'own, then close this tab and open the page again in a new one.'
  );
}

/** Stops taking other extensions' frames out of the tab's page, and says whose they were. */
async function giveUp(tabId: number): Promise<string[]> {
  const results = await within(
    chrome.scripting.executeScript({
      target: { tabId, allFrames: true },
      func: () => {
        // A watcher of a version before 0.3.2 has neither: it keeps taking frames out until the page goes.
        const watcher = (globalThis as { tabrikaFrames?: { removed?: Set<string>; stop?: () => void } }).tabrikaFrames;
        if (typeof watcher?.stop === 'function') watcher.stop();
        return {
          stopped: watcher === undefined || typeof watcher.stop === 'function',
          removed: watcher?.removed instanceof Set ? [...watcher.removed] : [],
        };
      },
    }),
    SCRIPT_LIMIT_MS,
    'leaving the page',
  ).catch((error: unknown) => {
    console.warn('tabrika: could not reach the page to leave it:', error);
    return [];
  });
  const answers = results.map(({ result }) => result as { stopped: boolean; removed: string[] } | undefined);
  if (answers.length === 0 || answers.some((answer) => answer?.stopped !== true)) {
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
  void inTabTurn(tabId, async () => {
    const page = await pageOf(tabId);
    if (page !== undefined) {
      const { drops: counted, giveUp: leave } = countDrop(drops.get(tabId), page, Date.now());
      drops.set(tabId, counted);
      if (leave) {
        const extensions = await giveUp(tabId);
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
        attached.add(tabId);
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
  return url !== '' && (url !== 'about:blank' || tab.status === 'complete');
}

function detach(tabId: number): Promise<void> {
  return inTabTurn(tabId, async () => {
    if (!attached.delete(tabId)) return;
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
 * debugger is attached again (see reattach), but never one of input: a click or a key may have reached the page.
 */
async function command({ tabId, sessionId, method, params }: Command): Promise<unknown> {
  for (let tries = 0; ; tries++) {
    await tabTurns.get(tabId);
    if (!attached.has(tabId)) throw new Error(`tabrika: the debugger is not attached to tab ${tabId}`);
    try {
      return await chrome.debugger.sendCommand(
        sessionId === undefined ? { tabId } : { tabId, sessionId },
        method,
        params,
      );
    } catch (error) {
      const reattaching = !attached.has(tabId) && tabTurns.has(tabId);
      if (tries > 0 || sessionId !== undefined || method.startsWith('Input.') || !reattaching) throw error;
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
// pairing's tab opened goes under the pairing's rules first (the tab plan; webNavigation says it too).
chrome.tabs.onCreated.addListener((tab) => {
  if (tab.id !== undefined && tab.openerTabId !== undefined) {
    tabEvent({ kind: 'opened', sourceTabId: tab.openerTabId, tabId: tab.id, url: urlOf(tab) });
  }
  void tabCreated(tab, activeTabs.get(tab.windowId));
});

/** Tabs created in the last moments, for a group Chrome reports only after the tab's creation. */
const justCreated = new Set<number>();
/** How long a new tab counts as new for its group. */
const JUST_CREATED_MS = 2000;

/** A new tab of the person's (the browser's new-tab page, or the consent page a local agent's ask opens) that Chrome
 * put in the agents' group, because an agent's tab was the active one, goes out of the group and stays the active tab:
 * the agents' group holds agents' tabs only. */
async function keepPersonsTab(tab: chrome.tabs.Tab): Promise<boolean> {
  if (tab.id === undefined || !leavesAgentsGroup({ ...tab, id: tab.id }, await readOwners(), PAIR_PAGE)) return false;
  await chrome.tabs
    .ungroup(tab.id)
    .catch((error: unknown) => console.warn('tabrika: a new tab kept its group:', error));
  return true;
}

/** A page in an agent tab opened a tab: the new tab is the agent's too, and if it came to the front, the tab the
 * person was on comes back. A new tab of the person's own leaves the agents' group. */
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
    const agent = opener && ownerOf(opener, await readOwners());
    // A tab of an agent whose pairing names its sites goes to it, and the relay hears of it, only once the pairing's
    // rules hold it: in the rules' turn (openedPlan's `give`).
    const scoped = agent !== undefined && isScoped(agent, livePairings, grants);
    if (agent !== undefined) {
      if (tab.active && personsTab !== undefined && personsTab !== tab.id) {
        await chrome.tabs.update(personsTab, { active: true });
      }
      if (!scoped) await adopt(agent, tab);
    }
    if (!scoped && DEBUGGABLE.test(urlOf(tab))) await report('tabCreated', idOf(tab));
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
  if (!DEBUGGABLE.test(urlOf(tab))) return;
  report('tabUpdated', tabId).catch((error: unknown) => console.warn('tabrika: tab change not reported:', error));
});

chrome.tabs.onRemoved.addListener((tabId) => {
  drops.delete(tabId);
  givenUp.delete(tabId);
  send({ event: 'tabRemoved', tabId });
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
  if (asked !== undefined) inGrantsTurn(() => answerWrite(asked.id, asked.site, 'no answer')).catch(grantsFailed);
});

// ---- pairing links ---------------------------------------------------------------------------------------------------
// An agent without the relay token asks the relay for a link; the person opens it in the profile the agent may use,
// and clicks Allow. The link's code stays here, never in the page: the page shows what the relay says for
// its tab and sends back only the person's click.

/** The relay's port, which its pairing links name; undefined until the relay says it. */
let relayPort: number | undefined;
/** The meeting point the person saved, whose remote links the extension takes; none until the relay names one. */
let meetingPoint: string | undefined;

/** The consent page's address. */
const PAIR_PAGE = chrome.runtime.getURL('page/pair.html');

/** A tab showing a pairing link's consent page: the link's id and code, the agent and length a remote link names, and
 * what the page shows, from what the relay last said for it. */
interface PairTab {
  id: string;
  code: string;
  remote?: OpenedLink['remote'];
  prompt?: PagePrompt;
}

/** The tabs showing a pairing link's consent page. */
const pairTabs = new Map<number, PairTab>();

/** The states of a link's page that the relay still moves on; past them the page says how it ended. */
const OPEN_STATES: readonly PairPrompt['state'][] = [
  'ask',
  'meeting-point-down',
  'waiting-agent',
  'known',
  'known-code',
  'new',
  'older',
  'name-clash',
  'code-wrong',
  'confirming',
  'unavailable',
];
/** The states after which the relay says nothing more of a link. */
const ENDED_STATES: readonly PairPrompt['state'][] = [
  'allowed',
  'refused',
  'used',
  'expired',
  'unknown',
  'stopped',
  'restarted',
  'answer-refused',
  'no-sites',
  'code-locked',
  'signature-bad',
  'failed',
];

/** The tabs the swap sent to the consent page (0.13.0), each with the meeting point's address its link stood for, until
 * the consent page's address shows: the swap after the load skips that address, so a link opens once. */
const swapped = new Map<number, string>();

// A remote link of the person's meeting point about to load in a tab's own page goes to the consent page first, so the
// meeting point's page never commits (pairing.ts, `meetingPointSwap`). The swap after the load (tabs.onUpdated) stays
// for what this misses: should the update land after the page committed, or the event bring no fragment.
chrome.webNavigation.onBeforeNavigate.addListener(
  (details) =>
    void swapToConsent(details).catch((error: unknown) => console.warn('tabrika: a link was not swapped:', error)),
  { url: [{ schemes: ['https'], pathPrefix: '/pair/' }] },
);

/** Sends a tab about to load a remote link of the meeting point to the consent page, which carries the link; never a
 * tab an agent owns, had or debugs, where the link stays as it is and pairs nothing. When the update fails, the link is
 * read as the swap after the load reads it. */
async function swapToConsent(details: Navigation): Promise<void> {
  if (relayPort === undefined) return;
  const swap = meetingPointSwap(details, meetingPoint, PAIR_PAGE);
  if (swap === undefined) return;
  swapped.set(swap.tabId, swap.address);
  if (!(await mayAnswerIn(swap.tabId))) {
    swapped.delete(swap.tabId);
    return;
  }
  try {
    await chrome.tabs.update(swap.tabId, { url: swap.url });
  } catch (error) {
    swapped.delete(swap.tabId);
    console.warn('tabrika: a link was not swapped before it loaded:', error);
    await pairLinkOpened(swap.tabId, details.url);
  }
}

chrome.tabs.onUpdated.addListener((tabId, change) => {
  if (change.url === undefined) return;
  const address = change.url.split('#')[0];
  if (address === PAIR_PAGE) return;
  writeTabs.delete(tabId);
  // the meeting point's page of a link the swap is sending to the consent page: it opens from there, once
  if (swapped.get(tabId) === address) return;
  const carried = swappedLink(change.url, PAIR_PAGE);
  if (carried === undefined) pairTabs.delete(tabId);
  else swapped.delete(tabId);
  localTabs.get(tabId)?.answer(false); // the person went elsewhere: no answer is an Allow
  void pairLinkOpened(tabId, carried ?? change.url, carried !== undefined).catch((error: unknown) =>
    console.warn('tabrika: pairing link not read:', error),
  );
});

chrome.tabs.onRemoved.addListener((tabId) => {
  pairTabs.delete(tabId);
  swapped.delete(tabId);
  writeTabs.delete(tabId);
  localTabs.get(tabId)?.answer(false); // closing the tab gives nothing
});

/** The relay's link closed (it restarted, or Tabrika stopped): every page still waiting on it loses its link, and says
 * so (`restarted`) instead of waiting for good; a local ask the relay will not hear the answer of says so too. */
function lostPairPages(): void {
  linkKeys.clear();
  for (const [tabId, tab] of pairTabs) {
    if (tab.prompt !== undefined && !OPEN_STATES.includes(tab.prompt.state)) continue;
    pairTabs.delete(tabId);
    void chrome.tabs.sendMessage(tabId, { kind: 'pairPrompt', prompt: null }).catch(() => {});
  }
  for (const local of localTabs.values()) local.answer(false, 'restarted');
}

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
 * opened in that tab already is not opened again, and one that is not a link of this relay or meeting point says so
 * there, with nothing to answer. */
async function pairLinkOpened(tabId: number, url: string, onConsentPage = false): Promise<void> {
  if (relayPort === undefined || !/\/pair\//.test(url)) return;
  const link = pairingLinkIn({
    url,
    port: relayPort,
    meetingPoint,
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
  pairTabs.set(tabId, link);
  if (!onConsentPage) await chrome.tabs.update(tabId, { url: PAIR_PAGE });
  send({ event: 'pairOpened', tabId, ...link });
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
  const entry = linkKeys.get(prompt.link);
  const kept = prompt.state === 'allowed' && entry !== undefined ? await keepAgent(entry) : undefined;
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
  tab.prompt = shown;
  await tellPage(shown);
}

/** Passes a page what it shows. */
async function tellPage(prompt: PairPrompt): Promise<void> {
  await chrome.tabs.sendMessage(prompt.tabId, { kind: 'pairPrompt', prompt }).catch(() => {
    // the page is still loading: it reads the prompt when it is ready
  });
}

/** Messages from the consent page: it reads its tab's prompt, and sends the person's click. */
chrome.runtime.onMessage.addListener((message: unknown, sender, reply) => {
  const tabId = sender.tab?.id;
  if (sender.id !== chrome.runtime.id || tabId === undefined || !fromConsentPage(sender.url, PAIR_PAGE)) return false;
  const { kind, allow, grant, typed, name } = (typeof message === 'object' && message !== null ? message : {}) as {
    kind?: unknown;
    allow?: unknown;
    grant?: unknown;
    typed?: unknown;
    name?: unknown;
  };
  // a first-write card's address names its ask: the worker reads it again when it lost the tab (restoreWriteCard)
  const writeCard = writeTabs.has(tabId) || writeCardOf(sender.url, PAIR_PAGE) !== undefined;
  if (kind === 'pairPrompt') {
    const shown = pairTabs.get(tabId)?.prompt ?? localTabs.get(tabId)?.prompt ?? writeTabs.get(tabId)?.prompt;
    if (shown !== undefined || !writeCard) {
      reply(shown ?? null);
      return false;
    }
    void restoreWriteCard(tabId, sender.url).then(reply, () => reply(null));
    return true;
  }
  if (kind === 'pairAnswer' && typeof allow === 'boolean') {
    const answered = localTabs.has(tabId)
      ? localAnswer(tabId, allow)
      : writeCard
        ? restoreWriteCard(tabId, sender.url).then(() => writeAnswer(tabId, allow))
        : pairAnswer(tabId, allow, { grant, typed, name });
    void answered.then(reply, () => reply(false));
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
  return false;
});

/** What a page sent with Allow: the sites and length kept, the code typed, a new agent's name; checked here, never
 * passed on as sent. */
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
 * goes from any of its states that can be answered, waiting for the agent included, and ends the link and its room. */
async function pairAnswer(tabId: number, allow: boolean, sent: SentAnswer): Promise<boolean> {
  const tab = pairTabs.get(tabId);
  const prompt = tab?.prompt;
  if (tab === undefined || prompt === undefined || port === undefined) return false;
  if (prompt.state !== 'ask' && !cardOpen(prompt.state)) return false;
  if (!(await mayAnswerIn(tabId))) return false;
  if (!allow) {
    send({ event: 'pairAnswer', id: tab.id, code: tab.code, allow });
    return true;
  }
  if (prompt.state !== 'ask') return cardAnswer(tab, prompt, sent);
  if (prompt.sites === undefined || prompt.sites.length === 0) {
    send({ event: 'pairAnswer', id: tab.id, code: tab.code, allow });
    return true;
  }
  const grant = grantFrom({ sites: prompt.sites, askedForMs: prompt.askedForMs }, sent.grant);
  if (grant === undefined) return false;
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
    if (!check.ok) return false;
    name = check.name;
    const entry = linkKeys.get(tab.id);
    if (entry !== undefined) entry.name = name;
  }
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
  if (!takesCode(prompt) || !(await mayAnswerIn(tabId))) return false;
  send({ event: 'pairCode', id: tab.id, code: tab.code, typed: digits });
  return true;
}

/** The person chose "This is a different agent" on the red card of a key not saved whose name looks like a saved
 * agent's: the relay sends the card again as a new key's, which this extension then lets show. */
async function pairDifferent(tabId: number): Promise<boolean> {
  const tab = pairTabs.get(tabId);
  const prompt = tab?.prompt;
  if (tab === undefined || prompt === undefined || port === undefined || !offersDifferent(prompt)) return false;
  if (!(await mayAnswerIn(tabId))) return false;
  const entry = linkKeys.get(tab.id);
  if (entry !== undefined) entry.vouched = { ...entry.vouched, different: true };
  send({ event: 'pairDifferent', id: tab.id, code: tab.code });
  return true;
}

/** The person clicked Cancel on a remote link's page while it waits for its meeting point: the relay ends the pairing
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

// ---- known keys (0.12.0) -------------------------------------------------------------------------------------------
// The relay asks, for a remote link's first connection, this profile's signature over the value that connection exports
// (`signExporter`), with the agent's key and its own signature, or, when the agent showed no key, whether its name looks
// like a saved agent's (`nameCheck`); and asks again as it records an Allow (`lookupAgain`). This profile's key lives in
// IndexedDB and is never exported; the agents the person allowed live in chrome.storage.local (key-store.ts).

const keyStore = indexedDbKeys();
const agentStore = storedAgents();

/** What this extension vouched for a remote link (by link id): the key its agent proved, with its fingerprint, and the
 * verdict on it, or that it showed none; and the name the person kept with Allow. Kept until the link ends. */
interface LinkKey {
  key?: string;
  fingerprint?: string;
  vouched: Vouched;
  name?: string;
}

const linkKeys = new Map<string, LinkKey>();
/** No profile has this many links waiting at once (the relay holds 5). */
const LINK_KEYS_MAX = 32;

function rememberLink(link: string, entry: LinkKey): void {
  linkKeys.delete(link);
  linkKeys.set(link, entry);
  for (const oldest of linkKeys.keys()) {
    if (linkKeys.size <= LINK_KEYS_MAX) break;
    linkKeys.delete(oldest);
  }
}

/** The tab whose card shows link `link`, a remote one. */
function remoteCardOf(link: string): (PairTab & { remote: NonNullable<PairTab['remote']> }) | undefined {
  for (const tab of pairTabs.values()) {
    if (tab.id === link && tab.remote !== undefined) return { ...tab, remote: tab.remote };
  }
  return undefined;
}

type Asked<O extends Request['op']> = Extract<Request, { op: O }>;

/** Signs the value a remote link's first connection exports, only for a link whose card this profile shows under the
 * name its link gives, only 32 bytes, and only once the agent's own signature over it verifies; and says what this
 * profile holds of the agent's key. */
async function signFor({
  link,
  value,
  agent,
  calls,
}: Asked<'signExporter'>): Promise<SignedKey & { verdict: KeyVerdict }> {
  const tab = remoteCardOf(link);
  if (tab === undefined || calls !== tab.remote.agent)
    throw new Error('tabrika: no card of this profile shows that link');
  const bytes = fromBase64url(value);
  if (bytes?.length !== VALUE_BYTES) throw new Error(`tabrika: a connection's exported value is ${VALUE_BYTES} bytes`);
  const { key, sig } = (typeof agent === 'object' && agent !== null ? agent : {}) as Partial<SignedKey>;
  if (typeof key !== 'string' || typeof sig !== 'string' || !(await verifyAgent(key, sig, bytes))) {
    throw new Error("tabrika: the agent's signature does not verify");
  }
  const { fingerprint, verdict } = await lookup(agentStore, key, calls);
  const signed = await signExporter(keyStore, bytes);
  rememberLink(link, { key, fingerprint, vouched: { verdict } });
  return { ...signed, verdict };
}

/** For a remote link whose agent showed no key: the saved agent whose name its link's name looks like, if any. */
async function nameCheckFor({ link, calls }: Asked<'nameCheck'>): Promise<{ looksLike?: string }> {
  const tab = remoteCardOf(link);
  if (tab === undefined || calls !== tab.remote.agent)
    throw new Error('tabrika: no card of this profile shows that link');
  const looksLike = lookAlike(await listAgents(agentStore), calls);
  rememberLink(link, { vouched: { noKey: true, looksLike } });
  return looksLike === undefined ? {} : { looksLike };
}

/** Once a link is allowed: the key its agent proved, saved under the name the person kept, or seen now when it was
 * known already and is still saved (a key forgotten meanwhile is not saved again). An agent that showed no key saves
 * nothing. */
async function keepAgent(entry: LinkKey): Promise<KnownAgent | undefined> {
  const verdict = entry.vouched.verdict;
  if (entry.key === undefined || entry.fingerprint === undefined || verdict === undefined) return undefined;
  try {
    if (verdict.kind === 'saved') {
      return (await isSaved(agentStore, entry.fingerprint))
        ? await save(agentStore, entry.key, verdict.name, new Date())
        : undefined;
    }
    if (entry.name === undefined) return undefined;
    const made = await save(agentStore, entry.key, entry.name, new Date());
    // a key forgotten, then saved again: no Forget owed for it can end its new pairing
    await changeOwedForgets((owed) => owed.filter((fingerprint) => fingerprint !== made.fingerprint)).catch(() => {});
    return made;
  } catch (error) {
    console.warn('tabrika: the agent was not saved:', error instanceof Error ? error.message : error);
    return undefined;
  }
}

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
  for (const [link, entry] of linkKeys) if (entry.fingerprint === fingerprint) linkKeys.delete(link);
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
    await Promise.allSettled(step.closeTabs.tabIds.map((tabId) => chrome.tabs.remove(tabId)));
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

// ---- local agents: one click before a new name ---------------------------------------------------------------------
// A program on this computer that holds the relay token connects under a name; the first time a name connects (and the
// first time it asks for every tab), the person allows it here, on the extension's own page in a tab of its own. The
// names allowed stay in this profile's storage, each with Forget in the icon's menu.

/** chrome.storage.local key: the local agent names the person allowed (pairing.ts, `LocalAgents`). */
const LOCAL_KEY = 'localAgents';
/** How long the person has to answer: no answer refuses. */
const LOCAL_ASK_MS = 2 * 60_000;

/** The tabs showing a local agent's ask: what the page shows, and the answer the relay waits for. */
const localTabs = new Map<number, { agent: string; all: boolean; prompt: PairPrompt; answer: LocalAnswer }>();
/** The ask open for each name (and `all`): a second connection meanwhile waits for the same answer. */
const localAsks = new Map<string, Promise<boolean>>();

/** Gives the relay the answer once, and the page what it shows then. */
type LocalAnswer = (allow: boolean, shown?: PairPrompt['state']) => void;

async function readLocal(): Promise<LocalAgents> {
  const stored: Record<string, unknown> = await chrome.storage.local.get(LOCAL_KEY);
  return localAgentsIn(stored[LOCAL_KEY]);
}

/** Whether the person allows a local agent name: at once when they did before, else once they click on the page this
 * opens in a new tab; never asked (`ask` false), a name they did not allow before is a no. */
async function localAsk(agent: string, all: boolean, ask: boolean): Promise<boolean> {
  if (!isAgentName(agent)) return false;
  if (localAllowed(await readLocal(), agent, all)) return true;
  if (!ask) return false;
  const key = all ? `${agent} all` : agent;
  const open = localAsks.get(key);
  if (open !== undefined) return open;
  const asked = askPerson(agent, all).finally(() => localAsks.delete(key));
  localAsks.set(key, asked);
  return asked;
}

/** Opens the extension's own page in a new tab of its own, in the last window the person used, and waits for their
 * click, or `LOCAL_ASK_MS`. */
async function askPerson(agent: string, all: boolean): Promise<boolean> {
  const focused = await chrome.windows.getLastFocused({ windowTypes: ['normal'] }).catch(() => undefined);
  const where = focused?.id === undefined ? {} : { windowId: focused.id };
  const tab = await chrome.tabs.create({ url: PAIR_PAGE, active: true, ...where });
  const tabId = idOf(tab);
  // Chrome may put it in the agents' group, which hides it, and may say so only after it answered: it is the person's.
  // Read again now; a group it gets a moment later is taken off too, as for any new tab (tabs.onUpdated).
  await keepPersonsTab(await chrome.tabs.get(tabId).catch(() => tab)).catch(() => false);
  const profile = await profileName();
  const browser = profile === '' ? browserName() : `${browserName()} (${profile})`;
  return new Promise<boolean>((resolve) => {
    let answered = false;
    const prompt: PairPrompt = { tabId, link: '', state: all ? 'local-all' : 'local', agent, browser, local: true };
    const answer: LocalAnswer = (allow, shown) => {
      if (answered) return;
      answered = true;
      clearTimeout(timer);
      const entry = localTabs.get(tabId);
      if (entry !== undefined) {
        entry.prompt = { ...entry.prompt, state: shown ?? (allow ? 'allowed' : 'refused') };
        void tellPage(entry.prompt);
      }
      resolve(allow);
    };
    const timer = setTimeout(() => answer(false, 'expired'), LOCAL_ASK_MS);
    localTabs.set(tabId, { agent, all, prompt, answer });
    void tellPage(prompt);
  });
}

/** The person clicked Allow or Refuse on a local agent's page: an Allow keeps the name (with every tab, when asked). */
async function localAnswer(tabId: number, allow: boolean): Promise<boolean> {
  const local = localTabs.get(tabId);
  if (local === undefined || (local.prompt.state !== 'local' && local.prompt.state !== 'local-all')) return false;
  if (!(await mayAnswerIn(tabId))) return false;
  if (allow) {
    const kept = await readLocal();
    const before = Object.hasOwn(kept, local.agent) ? kept[local.agent] : undefined;
    await chrome.storage.local.set({
      [LOCAL_KEY]: { ...kept, [local.agent]: { all: local.all || before?.all === true } },
    });
  }
  local.answer(allow);
  return true;
}

chrome.tabs.onRemoved.addListener((tabId) => localTabs.delete(tabId));

// ---- the icon's menu: End a pairing, Forget a local or known agent -------------------------------------------------

let menuTurn: Promise<void> = Promise.resolve();
/** The relay's last list of this profile's live pairings. */
let livePairings: readonly PairingItem[] = [];
/** The check at Allow as the relay last said it (0.13.1): on, and whether the computer can ask. */
let osCheck: OsCheck | undefined;

/** Rebuilds the icon's menu from the relay's list of this profile's live pairings. */
function showPairings(list: readonly PairingItem[]): Promise<void> {
  livePairings = list;
  return showMenu();
}

/** Rebuilds the icon's menu: the site access item while Tabrika lacks it, an End item per live pairing with its sites
 * and how many tabs it closes (else a greyed "No agent is paired"), a Forget item per local agent the person allowed,
 * one per known agent (0.12.0), and the check at Allow's tick box while it shows (0.13.1), as the relay last said it. */
function showMenu(): Promise<void> {
  menuTurn = menuTurn.then(async () => {
    try {
      const local = await readLocal().catch((): LocalAgents => ({}));
      const tabs = await tabCounts().catch((): Record<string, number> => ({}));
      const known = (await listAgents(agentStore).catch((): KnownAgent[] => [])).map(({ fingerprint, name }) => ({
        fingerprint,
        name,
      }));
      const state = { tabs, noAccess: hostAccess === false, known, ...(osCheck === undefined ? {} : { osCheck }) };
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
  // a new local or known agent, or a tab an agent got or lost (the End items count them)
  if (area === 'local' && (LOCAL_KEY in changes || OWNERS_KEY in changes || AGENTS_KEY in changes)) void showMenu();
});

chrome.contextMenus.onClicked.addListener(({ menuItemId, checked }) => {
  if (menuItemId === OS_CHECK_ITEM) {
    // Chrome ticks or unticks the box at once; it shows what the relay holds until the relay says it took the click
    // (turning the check off asks the computer first, and a no keeps it on)
    send({ event: 'osCheck', on: checked === true });
    void showMenu();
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
  const agent = forgotBy(menuItemId);
  if (agent !== undefined) void forgetLocal(agent);
  const fingerprint = forgotKey(menuItemId);
  if (fingerprint !== undefined) {
    void forgetKnown(fingerprint).catch((error: unknown) => console.warn('tabrika: Forget did not finish:', error));
  }
});

/** Forgets a local agent name: the relay ends its live connections to this profile, and its next connection asks the
 * person again. */
async function forgetLocal(agent: string): Promise<void> {
  const kept = await readLocal();
  if (!Object.hasOwn(kept, agent)) return;
  delete kept[agent];
  await chrome.storage.local.set({ [LOCAL_KEY]: kept });
  send({ event: 'forgetLocal', agent });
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
    for (const grant of [...grants]) await applyWriteSteps(grant.id, writeAsksStartPlan(grant, now));
    await readHostAccess();
    await restoreTabs();
  });
}

/** The relay's list of this profile's live pairings and its own port: the rules follow them, then they are checked and
 * said held. */
function holdPairings(list: readonly PairingItem[], ownPort: number): Promise<void> {
  return inGrantsTurn(async () => {
    await applyGrantSteps(pairingsPlan(grants, list, Date.now(), ownPort));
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
    grants = [...grants.filter(({ id }) => id !== step.hold.id), step.hold];
    await saveGrants();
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
    const closed = await Promise.allSettled(tabIds.map((tabId) => chrome.tabs.remove(tabId)));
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
    await endWriteAsks(grant);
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
    if (made !== undefined) await chrome.tabs.remove(made).catch(() => {});
    throw error;
  }
  return made;
}

/** Closes a tab; one that stays open is said, and with `orLost` the relay hears this browser no longer holds that
 * pairing. */
async function closeTab(tabId: number, orLost: string | undefined): Promise<void> {
  const failed = await chrome.tabs.remove(tabId).then(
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
    if (DEBUGGABLE.test(urlOf(tab))) await report('tabCreated', tabId);
  } catch (error) {
    console.warn('tabrika: a new tab of a pairing was not given to its agent:', error);
  }
}

chrome.webNavigation.onCreatedNavigationTarget.addListener(({ sourceTabId, tabId, url }) =>
  tabEvent({ kind: 'opened', sourceTabId, tabId, url }),
);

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

// ---- the first change on each Write site (0.13.0) ------------------------------------------------------------------
// A Write site keeps the Read rules until the person allows its first change (grant-rules.ts, `firstWritePlan`): a
// change an agent's tab starts there, from the site's own page, that those rules block raises a notification; its click
// opens the card in a new tab, never by itself and never in one of the person's own tabs. The relay hears the ask and
// its answer, and tells the agent. A request the browser does not report blocked asks nothing: the site stays Read.

/** The tabs showing a first-write card: its pairing, its site, and what the page shows. */
const writeTabs = new Map<number, { id: string; site: string; prompt: PairPrompt }>();

chrome.webRequest.onErrorOccurred.addListener(
  ({ tabId, method, url, initiator, error }) => {
    // most failed requests are none of a pairing's: they cost nothing more than this
    if (error !== BLOCKED || tabId < 0 || /^(get|head|options)$/i.test(method)) return;
    inGrantsTurn(async () => {
      const now = Date.now();
      const grant = grants.find((each) => each.tabIds.includes(tabId) && Date.parse(each.until) > now);
      if (grant === undefined) return;
      await applyWriteSteps(grant.id, firstWritePlan(grant, { tabId, method, url, initiator, error }, now));
    }).catch(grantsFailed);
  },
  { urls: ['<all_urls>'] },
);

chrome.notifications.onClicked.addListener((noticeId) => {
  const asked = writeNoticeOf(noticeId);
  if (asked === undefined) return;
  void chrome.notifications.clear(noticeId).catch(() => false);
  inGrantsTurn(() => openWriteCard(asked.id, asked.site)).catch(grantsFailed);
});

/** The first-write card of an open ask, in a new tab of its own in the last window the person used, from a click on its
 * notification; the card already open comes to the front instead. Nothing once the ask ended. */
async function openWriteCard(id: string, site: string): Promise<void> {
  const grant = grants.find((each) => each.id === id);
  if (grant === undefined || !writeAskOpen(grant, site) || !(Date.parse(grant.until) > Date.now())) return;
  for (const [tabId, card] of writeTabs) {
    if (card.id !== id || card.site !== site || !WRITE_OPEN.includes(card.prompt.state)) continue;
    await chrome.tabs.update(tabId, { active: true });
    return;
  }
  const focused = await chrome.windows.getLastFocused({ windowTypes: ['normal'] }).catch(() => undefined);
  const where = focused?.id === undefined ? {} : { windowId: focused.id };
  // its address names its ask, so that the card reads how it stands after a restart (restoreWriteCard)
  const tab = await chrome.tabs.create({ url: writeCardAddress(PAIR_PAGE, id, site), active: true, ...where });
  const tabId = idOf(tab);
  // Chrome may put it in the agents' group, which hides it: it is the person's (as a local agent's ask)
  await keepPersonsTab(await chrome.tabs.get(tabId).catch(() => tab)).catch(() => false);
  const prompt: PairPrompt = { tabId, link: '', state: 'first-write', agent: grant.agent, until: grant.until, site };
  writeTabs.set(tabId, { id, site, prompt });
  await tellPage(prompt);
}

/** The person clicked Allow or Refuse on a first-write card (checked again: no agent owns, had or debugs its tab): the
 * answer goes through the plan once, and the card says how the ask ended, also when it ended before the click. */
async function writeAnswer(tabId: number, allow: boolean): Promise<boolean> {
  const card = writeTabs.get(tabId);
  if (card === undefined || card.prompt.state !== 'first-write' || !(await mayAnswerIn(tabId))) return false;
  await inGrantsTurn(async () => {
    // an Allow always asks the relay first, which answers at once while its check at Allow is off (0.13.1)
    if (allow) {
      await confirmWrite(card.id, card.site);
      return;
    }
    if (await answerWrite(card.id, card.site, 'refuse')) return;
    const grant = grants.find((each) => each.id === card.id);
    await showWriteCards(card.id, card.site, writeCardState(grant, card.site, Date.now()));
  });
  return true;
}

/** A first-write card whose tab the worker no longer knows (the worker restarted, or the extension or the browser
 * did), read again from the ask its address names (in the rules' turn, after the pairings were read at start): an open
 * ask may still be answered there; else the card says how it ended, never a lost link. A card the worker knows stays. */
function restoreWriteCard(tabId: number, url: string | undefined): Promise<PairPrompt | null> {
  return inGrantsTurn(async () => {
    const known = writeTabs.get(tabId);
    if (known !== undefined) return known.prompt;
    const named = writeCardOf(url, PAIR_PAGE);
    if (named === undefined) return null;
    const grant = grants.find((each) => each.id === named.id);
    const prompt: PairPrompt = {
      tabId,
      link: '',
      state: writeCardState(grant, named.site, Date.now()),
      site: named.site,
      ...(grant === undefined ? {} : { agent: grant.agent, until: grant.until }),
    };
    writeTabs.set(tabId, { id: named.id, site: named.site, prompt });
    return prompt;
  });
}

/** An answer to the ask about `site` in pairing `id`, or the end of its 5 minutes (in the rules' turn): whether it
 * counted. */
async function answerWrite(id: string, site: string, answer: WriteAnswer['answer']): Promise<boolean> {
  const grant = grants.find((each) => each.id === id);
  if (grant === undefined) return false;
  const steps = firstWritePlan(grant, { site, answer }, Date.now());
  await applyWriteSteps(id, steps);
  return steps.length > 0;
}

/** Applies a first-write plan's steps in order (in the rules' turn); one that fails does not stop the next. */
async function applyWriteSteps(id: string, steps: readonly FirstWriteStep[]): Promise<void> {
  for (const step of steps) {
    await applyWriteStep(id, step).catch((error: unknown) =>
      console.warn('tabrika: a step of a first-write ask failed:', error),
    );
  }
}

async function applyWriteStep(id: string, step: FirstWriteStep): Promise<void> {
  if ('hold' in step) {
    grants = [...grants.filter((each) => each.id !== step.hold.id), step.hold];
    await saveGrants();
  } else if ('setRules' in step) {
    const grant = grants.find((each) => each.id === step.setRules.id);
    if (grant !== undefined) await setGrantRules(grant, step.setRules.tabIds);
  } else if ('wait' in step) {
    await chrome.alarms.create(writeNoticeId(id, step.wait.site), { when: step.wait.when });
  } else if ('ask' in step) {
    const noticeId = writeNoticeId(id, step.ask.site);
    await chrome.alarms.create(noticeId, { when: Date.now() + ASK_MS });
    sendWriteEvent({ event: 'firstWriteAsk', pairing: id, site: step.ask.site });
    await chrome.notifications.create(noticeId, {
      type: 'basic',
      iconUrl: chrome.runtime.getURL('icons/128.png'),
      title: 'Tabrika',
      message: step.ask.text,
      requireInteraction: true,
    });
  } else {
    const { site } = step.notify;
    const allowed = step.notify.event === 'Tabrika.firstWriteAllowed';
    const reason = step.notify.event === 'Tabrika.firstWriteRefused' ? step.notify.reason : undefined;
    const noticeId = writeNoticeId(id, site);
    await chrome.alarms.clear(noticeId).catch(() => false);
    await chrome.notifications.clear(noticeId).catch(() => false);
    const why = reason === undefined ? {} : { reason };
    // the ask ended: an Allow still waiting for the relay's answer about it waits no more
    confirmingWrites.delete(writeKey(id, site));
    heldConfirms.delete(writeKey(id, site));
    sendWriteEvent({ event: 'firstWriteAnswer', pairing: id, site, allow: allowed, ...why });
    await showWriteCards(id, site, allowed ? 'allowed' : reason === 'refused' ? 'refused' : 'expired');
  }
}

/** The first-write cards of the ask about `site` in pairing `id` (all of a pairing's with no site) say how it ended;
 * also while the computer is asked, or cannot ask, about its Allow (0.13.1). */
async function showWriteCards(id: string, site: string | undefined, state: PairPrompt['state']): Promise<void> {
  for (const card of writeTabs.values()) {
    if (card.id !== id || (site !== undefined && card.site !== site) || !WRITE_OPEN.includes(card.prompt.state))
      continue;
    card.prompt = { ...card.prompt, state };
    await tellPage(card.prompt);
  }
}

/** The states of a first-write card while its ask is open: the card, the check at Allow over it, and its Allow waiting
 * for the relay (0.13.1). */
const WRITE_OPEN: readonly PairPrompt['state'][] = ['first-write', 'confirming', 'unavailable', 'holding'];

/** A first change's ask, by pairing and site. */
type WriteAskOf = { id: string; site: string };
const writeKey = (id: string, site: string): string => `${id} ${site}`;

/** The first-write Allows waiting for the relay's answer (0.13.1), by pairing and site: only an answer to an ask of
 * this worker's lifts anything, and a restart forgets them (the card asks again). */
const confirmingWrites = new Map<string, WriteAskOf>();
/** Those the relay has not heard on this connection: held while the link was down or before its first list, or sent
 * on a link that closed before the relay answered. They go with the next connection's first list. */
const heldConfirms = new Map<string, WriteAskOf>();

/** Allow on a first-write card (0.13.1), in the rules' turn: the card holds the Allow, and nothing is lifted until the
 * relay answers (writeConfirmed), at once while its check at Allow is off; the relay is asked now when the link is up
 * and has sent this connection's first list, else with that list (writeAllowPlan). With a relay older than 0.13.1,
 * which has no check, the Allow counts as it did there. One whose ask ended says how. */
async function confirmWrite(id: string, site: string): Promise<void> {
  const key = writeKey(id, site);
  const grant = grants.find((each) => each.id === id);
  const plan = writeAllowPlan({ up: port !== undefined, listed: listedOnce }, osCheck);
  if (grant === undefined || !writeAskOpen(grant, site) || plan.kind === 'allow') {
    confirmingWrites.delete(key);
    heldConfirms.delete(key);
    if (plan.kind === 'allow' && (await answerWrite(id, site, 'allow'))) return;
    await showWriteCards(id, site, writeCardState(grant, site, Date.now()));
    return;
  }
  confirmingWrites.set(key, { id, site });
  await showWriteCards(id, site, plan.state);
  if (plan.kind === 'hold') {
    heldConfirms.set(key, { id, site });
    return;
  }
  heldConfirms.delete(key);
  send({ event: 'firstWriteConfirm', pairing: id, site });
}

/** This connection's first list came (0.13.1): each first-write Allow held for the relay asks it now, in the rules'
 * turn. */
async function sendHeldWriteConfirms(): Promise<void> {
  for (const { id, site } of [...heldConfirms.values()]) await confirmWrite(id, site);
}

/** The relay link closed (0.13.1), in the rules' turn: each first-write Allow it was asked about and has not answered
 * is held for the next connection, and its card says it waits. */
async function holdWriteConfirms(): Promise<void> {
  for (const [key, ask] of confirmingWrites) {
    if (heldConfirms.has(key)) continue;
    heldConfirms.set(key, ask);
    await showWriteCards(ask.id, ask.site, 'holding');
  }
}

/** How the computer answered the check at Allow of a first change (0.13.1), in the rules' turn: confirmed lifts the Read
 * rules as an Allow does; failed lifts nothing, the card says so, and the ask ends as with no answer once its 5 minutes
 * pass; unavailable keeps the ask open, and its card says how to turn the check off. Only for an ask this worker sent. */
async function writeConfirmed(id: string, site: string, result: unknown): Promise<void> {
  const key = writeKey(id, site);
  heldConfirms.delete(key);
  if (!confirmingWrites.delete(key)) return;
  if (result === 'confirmed') {
    if (await answerWrite(id, site, 'allow')) return;
    const grant = grants.find((each) => each.id === id);
    await showWriteCards(id, site, writeCardState(grant, site, Date.now()));
    return;
  }
  if (result === 'unavailable') {
    await showWriteCards(id, site, 'unavailable');
    return;
  }
  await showWriteCards(id, site, 'failed');
}

/** The first-write cards that said the computer cannot ask show their ask again once the check is off (0.13.1), in the
 * rules' turn; one whose ask ended says how. */
async function writeCardsAgain(): Promise<void> {
  for (const card of writeTabs.values()) {
    if (card.prompt.state !== 'unavailable') continue;
    const grant = grants.find((each) => each.id === card.id);
    card.prompt = { ...card.prompt, state: writeCardState(grant, card.site, Date.now()) };
    await tellPage(card.prompt);
  }
}

/** A pairing's record goes: its open asks end with it, their notifications and waits too, and its cards say its access
 * ended. The agent's connections end with the pairing: it is told nothing more. */
async function endWriteAsks(grant: HeldGrant): Promise<void> {
  for (const [key, ask] of confirmingWrites) {
    if (ask.id !== grant.id) continue;
    confirmingWrites.delete(key);
    heldConfirms.delete(key);
  }
  for (const ask of grant.writeAsks) {
    if (ask.answer !== undefined) continue;
    const noticeId = writeNoticeId(grant.id, ask.site);
    await chrome.alarms.clear(noticeId).catch(() => false);
    await chrome.notifications.clear(noticeId).catch(() => false);
  }
  await showWriteCards(grant.id, undefined, 'unknown');
}

// ---- start --------------------------------------------------------------------------------------------------------

function browserName(): string {
  type Brands = { userAgentData?: { brands: { brand: string }[] } };
  const brands = (navigator as WorkerNavigator & Brands).userAgentData?.brands ?? [];
  return brands.map(({ brand }) => brand).find((brand) => !/^(Chromium|Not.A.Brand)$/.test(brand)) ?? 'Chromium';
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
