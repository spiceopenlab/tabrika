// The protocol between the Tabrika relay and this extension. Chrome starts the Tabrika host (native messaging), which
// pipes the messages to the relay's socket: only this extension can start the host, and no network port is involved.
// Every message is JSON. The relay sends requests and the extension answers each one by its id. The extension also
// sends events: what Chrome DevTools Protocol says about the tabs it debugs, and tabs that open or close.
import type { Assertion } from './webauthn.ts';

/** The number of these messages (0.29.0). It goes up when a message is removed or changes shape, so that the other side
 * would misread it, and never when one is added, or a part of one the other side may ignore. An extension from the store
 * and the relay are of different days: each works with the other for as long as the relay speaks the extension's number
 * (src/relay/store-copy.ts). test/protocol.test.ts holds a fingerprint of the messages beside it. */
export const PROTOCOL = 1;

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

/** Which program on this computer wants the browser, and where (0.28.0): `tool`, one of pairing.ts's `TOOLS`, and
 * `folder`, the real path of the folder it works in. Both are what the program says of itself, not proven. The person
 * allows the two together: any agent of that tool in that folder is then served, but for their own tabs. */
export interface Asker {
  tool: string;
  folder: string;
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
  /** The file a finished download of `url` that started after `startedAfter` (ms since the epoch) was saved to, when
   * exactly one not given before matches (downloads.ts); null otherwise. */
  findDownload: { request: { url: string; startedAfter: number }; result: SavedFile | null };
  /** Reloads the extension from its folder, which holds `version` (`<version>+<build>` from 0.3.0) built as `build`:
   * true when it reloads, false while a tab is debugged or once it reloaded for that version already, and `'stale'` when
   * it reloaded for it and still runs another build (the browser kept its old code: only the person's Reload click
   * helps). An extension older than 0.2.0 answers nothing useful, and a copy from the store always false (0.29.0): the
   * folder's code is not its own. */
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
   * as no. `asker` (0.28.0): the tool and folder the relay holds for the name, sent only to an extension of 0.28.0 or
   * later. The extension then answers at once when it keeps those too, and an Allow keeps them in place of the name; a
   * name the person stopped, and one that asks for every tab, is asked and kept by name all the same. With `ask: false`
   * a stopped name is a no, but with `ending` (0.28.0) too, for `/done` and `/downloads`: it may still end its session
   * and read its downloads. An older relay sends no `ending`, so none of its asks serves a stopped name. Once the person
   * allowed every agent of this computer (0.30.0), the answer is a yes at once for any name they did not stop, whatever
   * its tool and folder, or with none; for one that asks for every tab too, once they gave those as well (0.32.0). */
  localAsk: {
    request: { agent: string; all: boolean; ask?: boolean; ending?: boolean; asker?: Asker };
    result: boolean;
  };
  /** The names of the agents of this computer connected now that see every tab of this browser, the person's own too
   * (0.32.0), each time one comes or leaves: the home page and the badge count them as at work, whatever tab they drive.
   * None is told while there are none since hello. An older extension is not told, and one that hears nothing from an
   * older relay lists only the agents that drive a tab of their own. */
  everyTab: { request: { agents: string[] }; result: null };
  /** The relay's port and this profile's live pairings (0.7.0), at hello and at each change: the icon menu's End items;
   * and the hubs the person saved (`hubs`, 0.20.0), oldest first and empty with none, the only hosts whose remote links
   * the extension takes, sent to an extension whose hello says 0.20.0 or later in place of `meetingPoint` (0.9.0), the
   * first hub's host alone, which an older one still gets; and the check at Allow (`osCheck`, 0.13.1), for the menu's
   * switch, sent again once the relay took the person's `osCheck`. An extension of 0.20.0 that hears `meetingPoint` and
   * no `hubs` (an older relay) takes it as one hub, on unless the person switched it off there, and offers no add,
   * rename or remove; one that hears neither, from an older relay with none saved, or `hubsUnread`, from one that cannot
   * read its list now, knows nothing of them and forgets nothing. An
   * extension of 0.21.0 or later also hears `relay`, the relay's version, and `devices`, every device of every saved hub;
   * `devices` is left out while the relay cannot read its file, and the extension then forgets none. It keeps those of
   * the hubs on in its profile, drops one it holds that is no longer listed, and never adds one from this list. */
  pairings: {
    request: {
      port: number;
      list: PairingItem[];
      hubs?: Hub[];
      hubsUnread?: true;
      meetingPoint?: string;
      osCheck?: OsCheck;
      relay?: string;
      devices?: Device[];
    };
    result: null;
  };
  /** Answers a `hubChange` (0.20.0) by its `ask`: `hub`, the id of the hub added (never named `id`, which is the
   * request's own, as in `closeTabs`); `why`, one plain sentence, when nothing was changed. The new list came just
   * before, with `pairings`. Only the extension that sent the ask gets it. */
  hubChanged: { request: { ask: string; hub?: string; why?: string }; result: null };
  /** Answers a `deviceChange` (0.21.0) by its `ask`, sent only to the extension that asked: `why`, one plain sentence,
   * when nothing was changed; else `invite`, what an invite's link needs beside the extension's own secret, or `device`,
   * the device to keep, its key as the relay holds it. A new list, when there is one, came just before. */
  deviceChanged: {
    request: { ask: string; why?: string; invite?: { room: string; key: string; until: string }; device?: Device };
    result: null;
  };
  /** A device opened a channel with this profile's invite of hub `hub` (0.21.0) and says it holds it: `h`, the hash of
   * its channel's handshake, and `proof` (device-knock.ts, `helloHolds`). Sent only to the extension that opened the
   * invite, as the next two are. `taken` false closes that device's connection. */
  deviceHello: { request: { hub: string; hello: { h: string; proof: string } }; result: { taken: boolean } };
  /** That device asks to be added (0.21.0). `taken`: the extension checked it and waits for the person to type its code,
   * which `salt` and `h` give (device-knock.ts, `deviceCode`). */
  deviceKnock: {
    request: { hub: string; knock: DeviceKnock };
    result: { taken: false } | { taken: true; salt: string };
  };
  /** This profile's invite of hub `hub` ended in the relay (0.21.0), its time over or its room gone: `why`, one plain
   * sentence. The extension forgets the invite's secret. */
  inviteOver: { request: { hub: string; why: string }; result: null };
  /** A device of hub `hub` entered its page (0.22.0): `name`, what the person calls this browser on its home page, else
   * the browser's own name, never with the account; `newAgents`, whether the person lets a device allow new agents here.
   * This and the next three are asked only of an extension of 0.22.0 or later that said it holds the device, and answered
   * with an error for a device it does not hold or a hub off in this profile. */
  deviceEntered: { request: DeviceRef; result: { name: string; newAgents: boolean } };
  /** A device opened link `link` (0.22.0), whose agent's first connection is there now: as `signExporter`, for a link no
   * tab of this profile shows, with what the link asks. The answer's signature reaches the agent only when the relay
   * chose this profile among the device's; the verdict and the switch say whether it may take the Allow. */
  deviceOpened: {
    request: DeviceRef & {
      link: string;
      value: string;
      agent: SignedKey;
      calls: string;
      sites: Site[];
      forMs: number;
    };
    result: SignedKey & { verdict: KeyVerdict; newAgents: boolean };
  };
  /** A number for one Allow of link `link` by that device (0.22.0; device-allow.ts), good once and for 2 minutes: only
   * for a link whose agent's key this profile checked itself. */
  deviceNonce: { request: DeviceRef & { link: string }; result: { nonce: string } };
  /** The device allowed link `link` in this profile (0.22.0): the grant, the name a new agent is kept under, and the
   * passkey's answer over all of it on channel `h`. The extension builds that text itself, and with `taken` holds the
   * pairing to that grant alone once the list names it. `why`: `passkey`, `late`, `changed`, `name` or `grant`. */
  deviceAllow: {
    request: DeviceRef & {
      link: string;
      h: string;
      grant: PairGrant;
      name?: string;
      nonce: string;
      assertion: Assertion;
    };
    result: { taken: true } | { taken: false; why: string };
  };
  /** The first changes that wait for the person in the pairings that device allowed in this profile (0.23.0), each with a
   * number of its own for one answer (`deviceNonce`'s rules). One whose Allow waits for the computer or for the relay is
   * left out. This and the next are asked only of an extension of 0.23.0 or later. `until`: when the ask ends. */
  deviceWrites: {
    request: DeviceRef;
    result: { writes: { pairing: string; site: string; until: string; nonce: string }[] };
  };
  /** That device's answer about the first change on `site` (0.23.0): `keep`, it stays at Read; else an Allow, with the
   * passkey's answer over it on channel `h` (device-allow.ts, `writeText`). Only the device whose passkey allowed the
   * pairing here may answer, which the extension reads in its own keeping. `taken`: it counted, as a click on the card
   * does, and its `firstWriteAnswer` says so. `why`: `passkey`, `late` or `changed`. */
  deviceWrite: {
    request: DeviceRef & { pairing: string; site: string } & (
        | { keep: true }
        | { h: string; nonce: string; assertion: Assertion }
      );
    result: { taken: true } | { taken: false; why: string };
  };
  /** A pairing ended (0.11.0): the extension closes every tab of pairing `pairing` and answers once they are closed,
   * and the relay sends the pairings without it only after that answer, or after 5 seconds; the extension drops the
   * pairing's rules once its tabs are closed. The pairing's id is `pairing`, never `id`, which is the request's own.
   * An extension older than 0.11.0 answers at once, with an error or nothing, and closes nothing: the relay closes the
   * agent's tabs itself too. */
  closeTabs: { request: { pairing: string }; result: null };
  /** The key proof of a remote link's first connection (0.12.0), asked only of the extension of the browser profile that
   * opened link `link`, and only when its `hello` says 0.12.0 or later. `value`: the value that connection exports
   * (label `EXPORTER-tabrika-known-keys`, 32 bytes, base64url); `agent`: the agent's key and its signature over
   * `tabrika-keys/1` ‖ `agent` ‖ that value; `calls`: the name the link gives. The extension refuses a value that is not
   * 32 bytes and checks the agent's signature, then answers with this profile's key, its signature over
   * `tabrika-keys/1` ‖ `browser` ‖ the value (the one thing it ever signs), and what it holds of the agent's key. */
  signExporter: {
    request: { link: string; value: string; agent: SignedKey; calls: string };
    result: SignedKey & { verdict: KeyVerdict };
  };
  /** A remote link whose agent showed no key (0.12.0): `looksLike`, the saved agent whose name the link's name (`calls`)
   * looks like, if any. */
  nameCheck: { request: { link: string; calls: string }; result: { looksLike?: string } };
  /** Asked again as the relay records an Allow of link `link` (0.12.0): whether this profile still holds the agent key
   * whose fingerprint is `fingerprint`. The relay records nothing when the answer no longer fits the card the person
   * answered, nor when none comes in 5 seconds: a key forgotten while its card was open pairs nothing. */
  lookupAgain: { request: { link: string; fingerprint: string }; result: { saved: boolean } };
  /** How the computer answered the check at Allow (0.13.1) that this profile asked for the first change on Write site
   * `site` of pairing `pairing` (`firstWriteConfirm`): `confirmed`, and the extension lifts the Read rules there as its
   * Allow does with the check off; `failed` (a no, 60 seconds with no answer, or a helper that failed), and the site
   * stays Read, the ask ending as with no answer once its 5 minutes pass; or `unavailable` (the computer cannot ask
   * now), and the ask stays open while its card says how to turn the check off. Sent to that profile alone; with the
   * check off it says `confirmed` at once, so the extension lifts the Read rules only on this answer, never on what it
   * remembers of the check. */
  firstWriteConfirmed: {
    request: { pairing: string; site: string; result: 'confirmed' | 'failed' | 'unavailable' };
    result: null;
  };
  /** Sets or undoes site permissions for pairing `pairing` (0.18.0), one made on 0.18.0 or later: the extension checks
   * the sites again, never changes a setting the person chose, and undoes what it set as the pairing ends
   * (site-permissions.ts). `refused`: why nothing changed, as the agent reads it. An extension older than 0.18.0 answers
   * nothing, and the relay tells the agent so. */
  sitePermission: { request: { pairing: string; change: SitePermissionChange }; result: { refused?: string } };
}

/** What a page asks the person for that a pairing may set (0.18.0), as the browser's site settings name them. */
export type SitePermissionType = 'location' | 'notifications' | 'camera' | 'microphone' | 'clipboard';
export type SitePermissionSetting = 'allow' | 'block' | 'ask';

/** A change of a pairing's site permissions (0.18.0): these permissions set on one origin of its sites, or with no
 * `origin` on each of its sites and the pages it has open there; or everything the pairing set undone. */
export type SitePermissionChange =
  { types: SitePermissionType[]; setting: SitePermissionSetting; origin?: string } | { reset: true };

/** A site of a pairing (0.11.0): a host as the relay cleans it (lower case, no trailing dot, an international name in
 * its `xn--` form). A name covers its subdomains label by label; an IP address (0.18.0, an IPv6 one in brackets) or a
 * name with no dot other than `localhost` is held exactly. `write` false is Read: the browser sends the site only GET,
 * HEAD and OPTIONS requests from the agent's tabs. Lists of sites are sorted by host. */
export interface Site {
  host: string;
  write: boolean;
}

/** What the person kept on a pairing link's page with Allow (0.11.0): the sites, each with the same or less access than
 * asked and none that was not asked, and the length picked from the page's menu, in milliseconds. `writeNow` (0.19.0):
 * the kept Write sites, sorted, whose tick says to skip the second question, so that their first change is allowed from
 * the start; sent only when one is ticked and the relay's prompt offered it. */
export interface PairGrant {
  sites: Site[];
  forMs: number;
  writeNow?: string[];
}

/** A key and its signature (0.12.0): `key`, an ECDSA P-256 public key in SPKI DER, base64url, whose fingerprint is the
 * SHA-256 of that form, base64url; `sig`, a signature with it, ECDSA with SHA-256 in IEEE P1363 form (r‖s), base64url. */
export interface SignedKey {
  key: string;
  sig: string;
}

/** What this browser profile holds of an agent's key (0.12.0): `saved`, under the name the person gave it, since `since`
 * (ISO 8601); `unsaved`; or `clash`: not saved, and the name its link gives looks like that of the saved agent `name`. */
export type KeyVerdict =
  { kind: 'saved'; name: string; since: string } | { kind: 'unsaved' } | { kind: 'clash'; name: string };

/** What a remote link's card says of its agent (0.12.0): `calls`, the name its link gives; `name` and `since`, the name
 * the person saved its key under and when (ISO 8601); `clashWith`, the saved agent whose name `calls` looks like;
 * `noKey`, the agent showed no key (its `name-clash` card then offers Refuse alone); `triesLeft`, after a wrong code;
 * `matched`, the relay took the typed code, and Allow turns on 1.5 s later. */
export interface PairCard {
  calls: string;
  name?: string;
  since?: string;
  clashWith?: string;
  noKey?: boolean;
  triesLeft?: number;
  matched?: boolean;
}

/** A hub the person saved (0.20.0). `everyProfile`: saved while there was none, so it is on in each browser profile
 * until the person switches it off there; a later one is off until they switch it on, or add it on a page there. */
export interface Hub {
  id: string;
  name: string;
  host: string;
  everyProfile: boolean;
}

/** A change of the hubs the person saved, as a page of the extension asks it (0.20.0): the relay makes the same check
 * of an added host as `tabrika meeting-point <host>`, and names a hub by its id, never by its place in a list. */
export type HubChange =
  { add: { name: string; host: string } } | { rename: { id: string; name: string } } | { remove: { id: string } };

/** A phone or another browser the person added to a hub (0.21.0), as the relay keeps it. `hub`: the hub's id; `room` and
 * `relayKey`: this computer's room on that hub and the key its page knows this computer by; `credential`, `alg` and
 * `key`: its passkey's id, kind (-7 or -257) and public key (SPKI DER); all base64url but the numbers. `email` signed in
 * on the hub. `shared`: the passkey may be on the person's other devices too. `added` and `used`: ISO 8601. `addedIn`:
 * the browser it was added in, as the home page names it. `mine`: this profile's extension told the relay it holds it.
 * `lost`: its hub no longer knows this computer, so it can reach it no more. */
export interface Device {
  hub: string;
  room: string;
  relayKey: string;
  credential: string;
  alg: number;
  key: string;
  shared: boolean;
  name: string;
  email: string;
  added: string;
  used: string;
  addedIn: string;
  mine: boolean;
  lost: boolean;
}

/** A device by its hub's id and its passkey's id. */
export interface DeviceRef {
  hub: string;
  credential: string;
}

/** A device's ask to be added (0.21.0). `knock`: the relay's own id of it; `email`: who signed in on the hub, on the
 * hub's word; `h`: its channel's handshake hash; `proof`: over all but `email` (device-knock.ts, `knockHolds`). */
export interface DeviceKnock {
  knock: string;
  email: string;
  h: string;
  name: string;
  credential: string;
  alg: number;
  key: string;
  shared: boolean;
  proof: string;
}

/** What a page of the extension changes of the devices (0.21.0). `invite`: opens an invite for hub `hub`, after the
 * computer's own check; `end`: ends it, and `why` is what its devices hear: the person stopped it, too many wrong codes,
 * or too many devices. `save`: keeps the device of knock `knock`; then `held` says the extension keeps its key, and only
 * then is it added, or the relay drops it. `trust`: gives this profile a device added in another, after the computer's
 * check, and `held` says it keeps it. `remove`: removes it for every profile, and with `stop` (0.22.0) ends the pairings
 * it allowed first. `newAgents` (0.22.0): asks the computer's check before the extension lets a device of that hub allow
 * new agents in this profile, which the extension keeps itself. */
export type DeviceChange =
  | { invite: { hub: string } }
  | { end: { hub: string; why: 'stopped' | 'tries' | 'devices' } }
  | { save: { hub: string; knock: string } }
  | { held: { hub: string; credential: string } }
  | { trust: { hub: string; credential: string } }
  | { remove: { hub: string; credential: string; stop?: boolean } }
  | { newAgents: { hub: string } };

/** The check at Allow (0.13.1): whether the person turned it on, and whether this computer can ask Touch ID or Windows
 * Hello now. */
export interface OsCheck {
  on: boolean;
  available: boolean;
}

/** A pairing link's page. `link`: the link's own id (0.10.2; `id` before, which the request's id overwrote, so no
 * answer was ever matched). `state`: `ask` while it can be answered; `allowed`, `refused`, `used`, `expired` or
 * `unknown` after (`why`: the reason a remote link cannot be used, 0.10.2). A remote link (part 2, 0.8.0) adds
 * `connecting` (allowed, waiting for the agent through the meeting point), `check` (the number to compare, in `check`),
 * `mismatch` (the person said the numbers differ), `meeting-point-down` and `stopped` (the agent left before the
 * number was confirmed, 0.10.2). `until`: when an allowed pairing would end, ISO 8601. `host`: the meeting point a
 * remote link goes through. The extension adds states of its own for its page: `restarted` (it or the relay restarted
 * and lost the link; from 0.12.0 the relay sends it too, for a remote link that waited when it restarted), and `local`
 * and `local-all` with `local` set (its ask for a program on this computer, `localAsk`).
 * A link that names its sites (0.11.0) adds `sites`: in `ask` the sites the agent asked, once allowed the ones the
 * person kept; and `askedForMs`, the length the agent asked, which the page's length menu preselects. Its states add
 * `answer-refused` (the relay did not take the page's answer, `why` saying which part, and the pairing still waits)
 * and `no-sites` (a remote link of the older form, which names no sites and pairs nothing); the extension adds
 * `no-access` (it lacks site access on all sites, so it cannot hold a pairing to its sites). From 0.12.0 a remote link's
 * card proves its agent's key before Allow, and `card` says what it shows of the agent: `waiting-agent` (the agent has
 * not connected yet), `known` (a saved key whose agent trusts this browser: no code), `known-code` (a saved key whose
 * agent asks its code once more), `new` (a key this profile has not saved: the typed code and a name), `older` (an
 * agent that showed no key: the typed code, nothing saved), `name-clash` (an unsaved key, or no key, under a name that
 * looks like a saved agent's), `code-wrong` (a wrong code, with the tries left), and the ends `code-locked` (three wrong
 * codes) and `signature-bad` (a signature or the code's commitment did not check); `stopped` then also ends a link whose
 * agent never connected. The card replaces the number check: `connecting`, `check`, `mismatch` and the number go.
 * The extension adds `first-write` (0.13.0), with `site` set: its card before an agent's first change on a Write site,
 * opened by a click on its notification, with no `link`; once answered it says `allowed`, `refused`, `expired` (no
 * answer in 5 minutes) or `unknown` (the pairing ended), `site` still set.
 * With the check at Allow on (0.13.1), an Allow the relay would record (a link's, or a first change's) first shows
 * `confirming` while the computer asks Touch ID or Windows Hello; then `failed` (a no, or 60 seconds with no answer:
 * a link ends, a first change stays Read) or `unavailable` (the computer cannot ask now: nothing is recorded and the
 * link or the ask still waits, and shows its card again once the person turns the check off). A first change's Allow
 * says `holding` while it waits for the relay's answer with the check not known to be on, or while the relay link is
 * down or has not sent this connection's first list: it lifts nothing until the relay answers.
 * `writeNow` (0.19.0), with `sites` while the link waits: the relay takes `writeNow` in the answer's grant, so the page
 * may show the tick under each site set to Change. An older relay never sends it, and the page then shows none.
 * `by`: the name of the device that answered: a link, with `used` (0.22.0), or a first change, with `allowed` or
 * `refused` (0.23.0).
 * `asker` (0.28.0): on a local agent's page, the tool and the folder asked about, in place of the agent's name. */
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
    | 'meeting-point-down'
    | 'stopped'
    | 'restarted'
    | 'local'
    | 'local-all'
    | 'answer-refused'
    | 'no-sites'
    | 'no-access'
    | 'waiting-agent'
    | 'known'
    | 'known-code'
    | 'new'
    | 'older'
    | 'name-clash'
    | 'code-wrong'
    | 'code-locked'
    | 'signature-bad'
    | 'first-write'
    | 'confirming'
    | 'failed'
    | 'unavailable'
    | 'holding';
  agent?: string;
  until?: string;
  browser?: string;
  host?: string;
  why?: string;
  by?: string;
  local?: boolean;
  sites?: Site[];
  askedForMs?: number;
  writeNow?: boolean;
  card?: PairCard;
  site?: string;
  asker?: Asker;
}

/** A live pairing of this browser profile, for its End item; `sites` (0.11.0): the sites it holds, none for a pairing
 * that names no sites; `fingerprint` (0.12.0): the fingerprint of the key its agent proved, which Forget ends it by;
 * `hub` (0.20.0): the id of the hub it was made through, absent from a pairing on this computer; `device` (0.22.0): the
 * device that allowed it, by its passkey's id and its name then. */
export interface PairingItem {
  id: string;
  agent: string;
  until: string;
  sites?: Site[];
  fingerprint?: string;
  hub?: string;
  device?: { credential: string; name: string };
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
  /** `install`: a random id this profile's extension keeps, which a pairing binds to (0.7.0). `stopped`: the local
   * agent names the person stopped here and has not allowed since (0.28.0), when there are any. `protocol`: its
   * `PROTOCOL` (0.29.0), none before. `store`: it is not the folder's copy but the store's, or one a policy or another
   * program put there (0.29.0), which no reload updates. */
  | {
      event: 'hello';
      browser: string;
      userAgent: string;
      version?: string;
      profile?: string;
      build?: string;
      install?: string;
      stopped?: string[];
      protocol?: number;
      store?: true;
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
  /** A tab closed. `ours` (0.28.2): this extension closed it itself, as with a pairing's end or a tab its rules could not
   * hold, so its agent is not told that the person did; an older relay reads the tab alone. */
  | { event: 'tabRemoved'; tabId: number; ours?: true }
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
   * names its sites, what the person kept. `code` is the link's own secret, as in every pairing event. On a remote
   * link's card (0.12.0) Allow also carries the code the person typed, spaces dropped (`typed`), and on a new key's
   * card the name the person kept for its agent (`name`). */
  | {
      event: 'pairAnswer';
      id: string;
      code: string;
      allow: boolean;
      grant?: PairGrant;
      typed?: string;
      name?: string;
    }
  /** The person typed the code its agent shows on a remote link's card (0.12.0), spaces dropped (`typed`): the relay
   * checks it against the code it derived and sends the card again, with `card.matched`, or as `code-wrong` with the
   * tries left, or as `code-locked` after the third wrong code. */
  | { event: 'pairCode'; id: string; code: string; typed: string }
  /** The person chose "This is a different agent" on the `name-clash` card of an agent that showed its key (0.12.0):
   * the relay sends the card again as `new`. */
  | { event: 'pairDifferent'; id: string; code: string }
  /** The person ended a pairing from the icon's menu; or, with `why` (0.11.0), the extension ended it itself. */
  | { event: 'pairEnd'; id: string; why?: PairEndWhy }
  /** The person stopped or forgot a local agent name in this profile: the relay ends that name's live connections to it,
   * and its next connection asks the person again. With `stop` (0.28.0; always, from this version on) the relay asks and
   * refuses it by its name until they allow it, whatever this profile keeps for its tool and folder. An older relay ends
   * its connections alone, and the extension asks. */
  | { event: 'forgetLocal'; agent: string; stop?: true }
  /** The person chose Forget for a tool in a folder (0.28.0): the relay ends the live connections of every agent it
   * holds that asker for in this browser profile, and the next one asks, unless the person allows every agent of this
   * computer (0.30.0). An older relay holds none. */
  | { event: 'forgetAsker'; asker: Asker }
  /** The person allowed every agent of this computer in this profile (`on`, 0.30.0), which this profile alone keeps: the
   * relay drops what they refused before, but of an agent they stopped. Or they took it back: the relay ends the live
   * connections of those nothing else lets in (it asks `localAsk` about each, with `ask: false`), and the next one asks.
   * An older relay does not know it: it holds a name they refused back for what is left of its 10 minutes, and those
   * connections go on until they end by themselves; the extension asks about the next one all the same. `tabs` (0.32.0):
   * on, it gives the person's own tabs too, so a refusal of those is dropped as well; off, only those were taken back,
   * and `localAsk` says so of each connection that sees them. A relay that does not know `tabs` ends the same ones. */
  | { event: 'localEvery'; on: boolean; tabs?: true }
  /** The person chose Forget for a known agent in the icon's menu (0.12.0), `fingerprint` naming its key: the relay ends
   * that key's live pairings and refuses an Allow from a card still open for it. */
  | { event: 'forgetAgent'; fingerprint: string }
  /** This profile's rules hold pairing `id` on each of its open tabs (0.11.0), read back from the browser: sent at each
   * connection to the relay and when site access comes back. The relay runs none of the pairing's commands until it
   * hears it after the browser connected, nor after `grantLost`. `writeAllowed` (0.13.0): the pairing's Write sites
   * whose first change the person allowed in this profile, sorted, so that an Allow whose own `firstWriteAnswer` was
   * lost while the link was down still reaches the relay: it keeps each with the pairing and tells the agent's
   * connections `Tabrika.firstWriteAllowed {site}` once per site and pairing. */
  | { event: 'grantHeld'; id: string; writeAllowed?: string[] }
  /** The rules can no longer hold pairing `id` (0.11.0): the extension lost its site access, and closed its tabs. */
  | { event: 'grantLost'; id: string }
  /** A tab of pairing `pairing` started a change on its Write site `site` that the Read rules blocked, and the extension
   * asked the person with a notification (0.13.0): the first change on each Write site waits for one Allow. */
  | { event: 'firstWriteAsk'; pairing: string; site: string }
  /** How that ask ended (0.13.0), once the extension holds it: Allow, on its card, lifted the Read rules on `site` for
   * the rest of the pairing; with `allow: false`, `reason` says whether the person refused (it stays Read for the
   * pairing; `refused`, the default) or did not answer in 5 minutes (`no answer`: asked again at the next change, at
   * most once in 10 minutes). The relay keeps an allowed site with the pairing and tells the agent's connections
   * `Tabrika.firstWriteAllowed {site}` (once per site: `grantHeld` may have carried it first) or
   * `Tabrika.firstWriteRefused {site, reason}`. One sent while the link was down goes with the next connection.
   * `device` (0.23.0): the answer was that of the device whose passkey allowed the pairing (`deviceWrite`), not a click
   * in this profile. */
  | {
      event: 'firstWriteAnswer';
      pairing: string;
      site: string;
      allow: boolean;
      reason?: 'refused' | 'no answer';
      device?: true;
    }
  /** The person ticked or unticked "Ask Touch ID or Windows Hello at Allow" in the icon's menu (0.13.1): before the
   * relay turns the check on it asks the computer once, and only a yes turns it on; before it turns the check off it
   * asks the computer, while the computer can ask; then it sends `pairings` with `osCheck`. */
  | { event: 'osCheck'; on: boolean }
  /** The person clicked Allow on the first-write card of `site` in pairing `pairing` (0.13.1, sent at every such Allow,
   * whether or not the extension thinks the check at Allow is on): the extension lifts nothing until the relay, having
   * asked the computer while the check is on, answers `firstWriteConfirmed`. */
  | { event: 'firstWriteConfirm'; pairing: string; site: string }
  /** The person added, renamed or removed a hub on a page of the extension (0.20.0): the relay answers `hubChanged`
   * with the same `ask`, a value of the extension's own, and takes one change at a time. */
  | { event: 'hubChange'; ask: string; change: HubChange }
  /** The person changed the devices of a hub on the home page (0.21.0): the relay answers `deviceChanged` with the same
   * `ask`. `save`, `held` and `end` count only from the extension that opened the invite. */
  | { event: 'deviceChange'; ask: string; change: DeviceChange };

export type ExtensionMessage = Reply | Event;
