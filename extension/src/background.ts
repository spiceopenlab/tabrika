// The Tabrika extension: a thin, privileged transport. It attaches the debugger to tabs, runs Chrome DevTools Protocol
// commands, opens and closes background tabs, and reports what happens. The relay decides everything else.
import { BUILD } from './build.js';
import { addressOf, countDrop, type PageDrops } from './drops.js';
import { attachWithin, DEBUGGER_LIMIT_MS, SCRIPT_LIMIT_MS, within } from './limit.js';
import { endedBy, endItems, newInstallId, pairingLinkIn } from './pairing.js';
import type { Command, ExtensionMessage, PairingItem, PairPrompt, Request, SavedFile, Target } from './protocol.js';
import { AgentDownloads, bubbleQuiet } from './quiet.js';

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

function connect(): void {
  if (port) return;
  port = chrome.runtime.connectNative(HOST);
  port.onMessage.addListener((request: Request) => void handle(request));
  port.onDisconnect.addListener(() => {
    console.warn('tabrika: relay link closed:', chrome.runtime.lastError?.message ?? 'host exited');
    port = undefined;
    relayPort = undefined;
    meetingPoint = undefined;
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
      meetingPoint = request.meetingPoint;
      await showPairings(request.list);
      return null;
  }
}

/** Reloads the extension from its folder when the relay runs newer code there, so an update needs no click: never while
 * a tab is debugged (its agent would lose it), and once per version, so a folder whose manifest still says an older
 * version cannot make it reload again and again. */
async function reloadFor(version: string, build?: string): Promise<boolean | 'stale'> {
  if (attached.size > 0) return false;
  const { reloadedFor } = (await chrome.storage.local.get('reloadedFor')) as { reloadedFor?: string };
  if (reloadedFor === version) return build !== undefined && build !== BUILD ? 'stale' : false;
  await chrome.storage.local.set({ reloadedFor: version });
  setTimeout(() => chrome.runtime.reload(), 200); // once the answer has left
  return true;
}

/** Downloads may start up to this long before the relay heard of them. */
const DOWNLOAD_CLOCK_SLACK_MS = 2_000;

/** The newest finished download of the address that started after the time: the relay tells which download is an
 * agent's from its tab's own events, and only asks here where the browser saved it. */
async function findDownload(url: string, startedAfter: number): Promise<SavedFile | null> {
  const items = await chrome.downloads.search({
    startedAfter: new Date(startedAfter - DOWNLOAD_CLOCK_SLACK_MS).toISOString(),
    state: 'complete',
    orderBy: ['-startTime'],
  });
  const item = items.find((download) => download.url === url || download.finalUrl === url);
  return item ? { path: item.filename, bytes: item.fileSize } : null;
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

/** Opens a tab behind the person's work: inactive, in the agents' group, never discarded to save memory. */
async function openTab(agent: string, url: string): Promise<Target> {
  const window = await chrome.windows.getLastFocused({ windowTypes: ['normal'] }).catch(() => undefined);
  if (window?.id === undefined) throw new Error('tabrika: no browser window is open');
  const tab = await chrome.tabs.create({ windowId: window.id, url, active: false });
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

// Read the active tab now: by the time the handler has awaited anything, the new tab may be the active one.
chrome.tabs.onCreated.addListener((tab) => void tabCreated(tab, activeTabs.get(tab.windowId)));

/** A page in an agent tab opened a tab: the new tab is the agent's too, and if it came to the front, the tab the
 * person was on comes back. */
async function tabCreated(tab: chrome.tabs.Tab, personsTab: number | undefined): Promise<void> {
  try {
    const opener = tab.openerTabId === undefined ? undefined : await chrome.tabs.get(tab.openerTabId);
    const agent = opener && ownerOf(opener, await readOwners());
    if (agent !== undefined) {
      if (tab.active && personsTab !== undefined && personsTab !== tab.id) {
        await chrome.tabs.update(personsTab, { active: true });
      }
      await adopt(agent, tab);
    }
    if (DEBUGGABLE.test(urlOf(tab))) await report('tabCreated', idOf(tab));
  } catch (error) {
    console.warn('tabrika: new tab not reported:', error);
  }
}

chrome.tabs.onUpdated.addListener((tabId, change, tab) => {
  if (change.url === undefined && change.title === undefined && change.groupId === undefined) return;
  if (!DEBUGGABLE.test(urlOf(tab))) return;
  report('tabUpdated', tabId).catch((error: unknown) => console.warn('tabrika: tab change not reported:', error));
});

chrome.tabs.onRemoved.addListener((tabId) => {
  drops.delete(tabId);
  givenUp.delete(tabId);
  send({ event: 'tabRemoved', tabId });
  void forget(() => [tabId]);
});

// Chrome reuses tab ids after a restart: owners from the last run could name other tabs.
chrome.runtime.onStartup.addListener(() => void forget((owners) => Object.keys(owners).map(Number)));

chrome.alarms.onAlarm.addListener(({ name }) => {
  if (name === RECONNECT_ALARM) connect();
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

/** The tabs showing a pairing link's consent page: the link's id and code, and what the relay last said for it. */
const pairTabs = new Map<number, { id: string; code: string; prompt?: PairPrompt }>();

chrome.tabs.onUpdated.addListener((tabId, change) => {
  if (change.url === undefined) return;
  if (change.url.split('#')[0] === PAIR_PAGE) return;
  pairTabs.delete(tabId);
  void pairLinkOpened(tabId, change.url).catch((error: unknown) =>
    console.warn('tabrika: pairing link not read:', error),
  );
});

chrome.tabs.onRemoved.addListener((tabId) => pairTabs.delete(tabId));

/** A tab went to an address: if it is a pairing link of the relay, in the person's own tab, the consent page takes it. */
async function pairLinkOpened(tabId: number, url: string): Promise<void> {
  if (relayPort === undefined || !/\/pair\//.test(url)) return;
  const link = pairingLinkIn({
    url,
    port: relayPort,
    meetingPoint,
    agentTab: await isAgentsOwn(tabId),
    attached: await isDebugged(tabId),
  });
  if (link === undefined) return;
  pairTabs.set(tabId, link);
  await chrome.tabs.update(tabId, { url: PAIR_PAGE });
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

/** What the relay says a consent page shows: kept for the page to read, and passed to it at once. */
async function showPrompt(prompt: PairPrompt): Promise<void> {
  const tab = pairTabs.get(prompt.tabId);
  if (tab === undefined || tab.id !== prompt.id) return;
  tab.prompt = prompt;
  await chrome.tabs.sendMessage(prompt.tabId, { kind: 'pairPrompt', prompt }).catch(() => {
    // the page is still loading: it reads the prompt when it is ready
  });
}

/** Messages from the consent page: it reads its tab's prompt, and sends the person's click. */
chrome.runtime.onMessage.addListener((message: unknown, sender, reply) => {
  const tabId = sender.tab?.id;
  if (sender.id !== chrome.runtime.id || tabId === undefined || sender.url?.split('#')[0] !== PAIR_PAGE) return false;
  const { kind, allow, same } = (typeof message === 'object' && message !== null ? message : {}) as {
    kind?: unknown;
    allow?: unknown;
    same?: unknown;
  };
  if (kind === 'pairPrompt') {
    reply(pairTabs.get(tabId)?.prompt ?? null);
    return false;
  }
  if (kind === 'pairAnswer' && typeof allow === 'boolean') {
    void pairAnswer(tabId, allow).then(reply, () => reply(false));
    return true;
  }
  if (kind === 'pairConfirm' && typeof same === 'boolean') {
    void pairConfirm(tabId, same).then(reply, () => reply(false));
    return true;
  }
  return false;
});

/** The person clicked Allow or Refuse on the consent page of `tabId`: the relay gets the answer with the link's code. */
async function pairAnswer(tabId: number, allow: boolean): Promise<boolean> {
  const tab = pairTabs.get(tabId);
  if (tab?.prompt?.state !== 'ask' || port === undefined) return false;
  if ((await isAgentsOwn(tabId)) || (await isDebugged(tabId))) return false;
  send({ event: 'pairAnswer', id: tab.id, code: tab.code, allow });
  return true;
}

/** The person compared a remote pairing's number with the agent's on the page of `tabId`: the relay gets the answer
 * with the link's code. */
async function pairConfirm(tabId: number, same: boolean): Promise<boolean> {
  const tab = pairTabs.get(tabId);
  if (tab?.prompt?.state !== 'check' || port === undefined) return false;
  if ((await isAgentsOwn(tabId)) || (await isDebugged(tabId))) return false;
  send({ event: 'pairConfirm', id: tab.id, code: tab.code, same });
  return true;
}

// ---- the icon's menu: End a pairing --------------------------------------------------------------------------------

let menuTurn: Promise<void> = Promise.resolve();

/** Rebuilds the icon's menu from the relay's list of this profile's live pairings. */
function showPairings(list: readonly PairingItem[]): Promise<void> {
  menuTurn = menuTurn.then(async () => {
    try {
      await chrome.contextMenus.removeAll();
      for (const { id, title, parentId } of endItems(list)) {
        chrome.contextMenus.create({
          id,
          title,
          contexts: ['action'],
          ...(parentId === undefined ? {} : { parentId }),
        });
      }
    } catch (error) {
      console.warn('tabrika: the End items were not shown:', error);
    }
  });
  return menuTurn;
}

chrome.contextMenus.onClicked.addListener(({ menuItemId }) => {
  const id = endedBy(menuItemId);
  if (id !== undefined) send({ event: 'pairEnd', id });
});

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
void Promise.all([detachLeftovers(), forgetLeftovers()]).finally(connect);
