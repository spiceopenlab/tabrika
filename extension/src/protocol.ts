// The protocol between the Tabrika relay and this extension. Chrome starts the Tabrika host (native messaging), which
// pipes the messages to the relay's socket: only this extension can start the host, and no network port is involved.
// Every message is JSON. The relay sends requests and the extension answers each one by its id. The extension also
// sends events: what Chrome DevTools Protocol says about the tabs it debugs, and tabs that open or close.

/** A tab, as the relay sees it. */
export interface Target {
  /** The Chrome DevTools Protocol id of the tab. */
  targetId: string;
  tabId: number;
  url: string;
  title: string;
  /** The agent that owns the tab: the tab is in that agent's tab group. Absent for the person's own tabs. */
  agent?: string;
}

/** A Chrome DevTools Protocol command for a tab, or for a frame or worker in it (`sessionId`). */
export interface Command {
  tabId: number;
  sessionId?: string;
  method: string;
  params?: Record<string, unknown>;
}

/** What each request does, and what the extension answers. */
export interface Operations {
  /** Every tab the debugger can attach to. */
  listTargets: { request: Record<string, never>; result: Target[] };
  /** Opens a background tab in the agent's tab group. */
  openTab: { request: { agent: string; url: string }; result: Target };
  closeTab: { request: { tabId: number }; result: null };
  /** Attaches the debugger to a tab. Idempotent. */
  attach: { request: { tabId: number }; result: Target };
  detach: { request: { tabId: number }; result: null };
  command: { request: Command; result: unknown };
  /** The file a finished download of `url` that started after `startedAfter` (ms since the epoch) was saved to. */
  findDownload: { request: { url: string; startedAfter: number }; result: SavedFile | null };
  /** Reloads the extension from its folder, which holds `version` (`<version>+<build>` from 0.3.0) built as `build`:
   * true when it reloads, false while a tab is debugged or once it reloaded for that version already, and `'stale'` when
   * it reloaded for it and still runs another build (the browser kept its old code: only the person's Reload click
   * helps). An extension older than 0.2.0 answers nothing useful. */
  reload: { request: { version: string; build?: string }; result: boolean | 'stale' };
  /** What a pairing link's page shows in tab `tabId` (0.7.0): sent when the extension reports the link, and again at
   * each change of its state. */
  pairPrompt: { request: PairPrompt; result: null };
  /** A program on this computer connects with the relay token under a name this profile has not allowed (0.10.2): the
   * extension answers at once from the names it keeps (`all`: it also asked to see every tab), else opens its own page
   * in a new tab and answers once the person clicks Allow (true) or Refuse (false), or after 2 minutes with no answer
   * (false). With `ask: false` it answers from the names it keeps alone and opens no page: the relay asks so for
   * `/done` and `/downloads`, and for a name that connects while the person is asked about another, since the relay
   * asks the person one name at a time. An extension older than 0.10.2 answers nothing useful, and the relay takes that
   * as no. */
  localAsk: { request: { agent: string; all: boolean; ask?: boolean }; result: boolean };
  /** The relay's port and this profile's live pairings (0.7.0), at hello and at each change: the icon menu's End items;
   * and the meeting point the person saved (0.9.0), the one host whose remote links the extension takes. */
  pairings: { request: { port: number; list: PairingItem[]; meetingPoint?: string }; result: null };
  /** A pairing ended (0.11.0): the extension closes every tab of pairing `pairing` and answers once they are closed,
   * and the relay sends the pairings without it only after that answer, or after 5 seconds; the extension drops the
   * pairing's rules once its tabs are closed. The pairing's id is `pairing`, never `id`, which is the request's own.
   * An extension older than 0.11.0 answers at once, with an error or nothing, and closes nothing: the relay closes the
   * agent's tabs itself too. */
  closeTabs: { request: { pairing: string }; result: null };
}

/** A site of a pairing (0.11.0): a DNS host name as the relay cleans it (lower case, no trailing dot, an international
 * name in its `xn--` form), which covers its subdomains label by label. `write` false is Read: the browser sends the
 * site only GET, HEAD and OPTIONS requests from the agent's tabs. Lists of sites are sorted by host. */
export interface Site {
  host: string;
  write: boolean;
}

/** What the person kept on a pairing link's page with Allow (0.11.0): the sites, each with the same or less access than
 * asked and none that was not asked, and the length picked from the page's menu, in milliseconds. */
export interface PairGrant {
  sites: Site[];
  forMs: number;
}

/** A pairing link's page. `link`: the link's own id (0.10.2; `id` before, which the request's id overwrote, so no
 * answer was ever matched). `state`: `ask` while it can be answered; `allowed`, `refused`, `used`, `expired` or
 * `unknown` after (`why`: the reason a remote link cannot be used, 0.10.2). A remote link (part 2, 0.8.0) adds
 * `connecting` (allowed, waiting for the agent through the meeting point), `check` (the number to compare, in `check`),
 * `mismatch` (the person said the numbers differ), `meeting-point-down` and `stopped` (the agent left before the
 * number was confirmed, 0.10.2). `until`: when an allowed pairing would end, ISO 8601. `host`: the meeting point a
 * remote link goes through. The extension adds states of its own for its page: `restarted` (it or the relay restarted
 * and lost the link), and `local` and `local-all` with `local` set (its ask for a program on this computer, `localAsk`).
 * A link that names its sites (0.11.0) adds `sites`: in `ask` the sites the agent asked, once allowed the ones the
 * person kept; and `askedForMs`, the length the agent asked, which the page's length menu preselects. Its states add
 * `answer-refused` (the relay did not take the page's answer, `why` saying which part, and the pairing still waits)
 * and `no-sites` (a remote link of the older form, which names no sites and pairs nothing); the extension adds
 * `no-access` (it lacks site access on all sites, so it cannot hold a pairing to its sites). */
export interface PairPrompt {
  tabId: number;
  link: string;
  state:
    | 'ask'
    | 'allowed'
    | 'refused'
    | 'used'
    | 'expired'
    | 'unknown'
    | 'connecting'
    | 'check'
    | 'mismatch'
    | 'meeting-point-down'
    | 'stopped'
    | 'restarted'
    | 'local'
    | 'local-all'
    | 'answer-refused'
    | 'no-sites'
    | 'no-access';
  agent?: string;
  until?: string;
  browser?: string;
  host?: string;
  check?: string;
  why?: string;
  local?: boolean;
  sites?: Site[];
  askedForMs?: number;
}

/** A live pairing of this browser profile, for its End item; `sites` (0.11.0): the sites it holds, none for a pairing
 * that names no sites. */
export interface PairingItem {
  id: string;
  agent: string;
  until: string;
  sites?: Site[];
}

/** Why the extension ended a pairing itself (0.11.0): a tab its page opened went outside its sites first, or its time
 * ran out. */
export type PairEndWhy = 'a tab left its sites' | 'its time ran out';

/** A downloaded file: its absolute path and its size in bytes. */
export interface SavedFile {
  path: string;
  bytes: number;
}

export type Operation = keyof Operations;

export type Request = { [O in Operation]: { id: number; op: O } & Operations[O]['request'] }[Operation];

export type Reply = { id: number; result: unknown } | { id: number; error: string };

export type Event =
  /** The first message: which browser this is, and the extension's version (none before 0.2.0). */
  /** `profile`: the account the browser profile is signed in to, else a short name of its own: two profiles of one
   * browser are two browsers to the relay. */
  /** `build`: the fingerprint of the code it runs (src/version/build.ts), none before 0.3.0. */
  /** `install`: a random id this profile's extension keeps, which a pairing binds to (0.7.0). */
  | {
      event: 'hello';
      browser: string;
      userAgent: string;
      version?: string;
      profile?: string;
      build?: string;
      install?: string;
    }
  | ({ event: 'cdp' } & Command)
  /** The debugger left a tab: the tab closed, went to a page it cannot debug, the person clicked Cancel on the browser's
   * "started debugging this browser" bar (`reason: 'canceled_by_user'`), or another extension kept putting its frame in
   * the page (`reason: 'foreign_frames'`, `extensions` naming them): that page is left to them and the person until the
   * tab holds another page. */
  | { event: 'detached'; tabId: number; reason: string; extensions?: string[] }
  /** The browser ended the debugging of an agent's tab that lives on, because a page in it took in another extension's
   * frame (Chrome lets no extension debug a page that holds another extension's frame). The extension took such frames
   * out and attached again: the new debugger session has none of the agents' settings. */
  | { event: 'reattached'; tabId: number }
  | { event: 'tabCreated'; target: Target }
  /** A tab went to another page, got a new title, or moved in or out of an agent's group. */
  | { event: 'tabUpdated'; target: Target }
  | { event: 'tabRemoved'; tabId: number }
  /** What the downloads bubble is as an agent's download begins or ends, for the relay's log (0.6.4). */
  | { event: 'downloadsBubble'; why: string; quiet: boolean; focus: string; agentDownloads: number }
  /** A tab that is not an agent's and not debugged went to one of the relay's pairing links (0.7.0), or to a remote
   * link of the person's meeting point (`remote`: the agent and the length its fragment names, 0.8.0; `host`, the
   * meeting point's, 0.9.0; `sites`, the fragment's sites part exactly as it stands, which the relay cleans and binds
   * into the first connection's key, 0.11.0, absent from a link of the older form). */
  | {
      event: 'pairOpened';
      tabId: number;
      id: string;
      code: string;
      remote?: { agent: string; forMs: number; host: string; sites?: string };
    }
  /** The person clicked Allow or Refuse on a pairing link's page; or, `allow: false` (0.10.2), Cancel on a remote
   * link's page while it waits for the agent or for the number check. `grant` (0.11.0): with Allow on a link that
   * names its sites, what the person kept. */
  | { event: 'pairAnswer'; id: string; code: string; allow: boolean; grant?: PairGrant }
  /** The person compared a remote pairing's number with the agent's: the same, or not (0.8.0). */
  | { event: 'pairConfirm'; id: string; code: string; same: boolean }
  /** The person ended a pairing from the icon's menu; or, with `why` (0.11.0), the extension ended it itself. */
  | { event: 'pairEnd'; id: string; why?: PairEndWhy }
  /** The person chose Forget for a local agent name in the icon's menu (0.10.2): the relay ends that name's live
   * connections to this browser profile, and its next connection asks the person again. */
  | { event: 'forgetLocal'; agent: string }
  /** This profile's rules hold pairing `id` on each of its open tabs (0.11.0), read back from the browser: sent at each
   * connection to the relay and when site access comes back. The relay runs none of the pairing's commands until it
   * hears it after the browser connected, nor after `grantLost`. */
  | { event: 'grantHeld'; id: string }
  /** The rules can no longer hold pairing `id` (0.11.0): the extension lost its site access, and closed its tabs. */
  | { event: 'grantLost'; id: string };

export type ExtensionMessage = Reply | Event;
