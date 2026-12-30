// The person's word on the agents of this computer that hold the relay token: before one is served that the browser it
// works in does not keep, that browser asks them (extension/src/local-agents.ts). Here are the asks under way, one at a
// time in each browser, what they refused, and what ends once they stop or forget an agent.
//
// They are asked about the tool and the folder the agent told last (0.28.0), so one Allow serves every session of that
// tool there, and one Refuse holds them all back. They are asked about its name in every other case: it told none, it
// wants the person's own tabs, the person stopped that very agent, or the extension is older.
//
// They may allow every agent of this computer at once instead (0.30.0), with their own tabs (0.32.0): the browser alone
// keeps that, and answers for it.
import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import { askerId, askerIn, askerName, isAgentName, sameAsker } from '../../extension/src/pairing.ts';
import type { Asker } from '../../extension/src/protocol.ts';
import type { Agent } from './agent.ts';
import type { Browser, LocalEvent } from './browser.ts';
import { log } from './log.ts';
import { madeSince } from './made-since.ts';
import type { Memory } from './memory.ts';
import type { Pairing } from './pairing.ts';
import type { ConnectRoute, RelayOptions } from './relay.ts';

/** How the person's word on a local agent's name stands: `asked` while the browser asks them, `refused` for the 10
 * minutes after they refused or did not answer. */
export type LocalWord = 'asked' | 'refused';

/** The person's word on one agent, for its own tabs and for every tab, while it holds the agent back. `asker`: the tool
 * and folder `own` is about, in words, when it is not the name's own (0.28.0). */
export interface LocalWords {
  own?: LocalWord;
  all?: LocalWord;
  asker?: string;
}

/** The first extension that is asked about a tool in a folder; an older one is asked about names alone. */
const ASKERS_SINCE = '0.28.0';
/** The first extension in which the person may allow every agent of this computer: a name they refused, or that waits, may
 * then be allowed by a click that was not about it. */
const EVERY_SINCE = '0.30.0';
/** The first extension that is told which agents see every tab. */
const SEEN_SINCE = '0.32.0';
/** What an agent whose connection ended here meets next. One the person stopped or forgot by its name is asked about; any
 * other may be let in at once, by what the browser still keeps, every agent of this computer among it. */
const ASKED = 'it asks again when it next connects';
const CHECKED = 'its next connection is checked again';
/** What ends the key of an ask about every tab: no other key does. */
const ALL = ' all';

/** How long the person has to allow a new local agent name, on the extension's page: past it the name is refused (403). */
export const LOCAL_ASK_MS = 2 * 60_000;
/** How long the relay waits for the browser's answer to an ask it sent: the person's 2 minutes on the page, and 10 s
 * more, so that a click near their end is not lost on the way. */
export const LOCAL_ANSWER_MS = LOCAL_ASK_MS + 10_000;
/** How long a connection under a name the browser has not allowed waits for its answer, which comes at once for a name
 * the person allowed before, before it is answered 503 while the person is asked. */
export const LOCAL_HOLD_MS = 2_000;
/** How long a name the person refused, or did not answer, is answered 403 before the browser asks again. */
export const LOCAL_REFUSED_MS = 10 * 60_000;
/** How long the browser may take to say whether it keeps a name the person allowed, asking nobody. */
const LOCAL_KEPT_MS = 5_000;

/** Why `/done` or `/downloads` is refused for a name. */
export const notAllowedText = (agent: string): string =>
  `tabrika: ${agent} is not a name the person allowed in a connected browser, nor a live pairing's; it connects first, ` +
  'and the person allows it';

/** What the asks need of the relay (relay.ts). */
export interface LocalHost {
  /** The tool and folder each agent told last, which a restart keeps. */
  readonly memory: Pick<Memory, 'askerOf' | 'setAsker'>;
  readonly options: Pick<RelayOptions, 'clock' | 'localAskMs' | 'localHoldMs'>;
  /** The browsers connected now, and the agents. */
  readonly browsers: readonly Browser[];
  readonly agents: ReadonlySet<Agent>;
  /** Whether the relay closes, or waits for newer code. */
  closing(): boolean;
  updating(): boolean;
  /** Newer code waits, while an agent connects, and until nobody has worked for a while. */
  holdQuiet(): void;
  armQuiet(): void;
  /** Serves an agent's connection. */
  accept(req: IncomingMessage, socket: Duplex, head: Buffer, route: ConnectRoute, browser: Browser): void;
  /** The pairing that holds a name, its browser, and whether a connection is a pairing's. */
  holding(agent: string): Pairing | undefined;
  pairedBrowser(pairing: Pairing): Browser | undefined;
  isPaired(agent: Agent): boolean;
}

export class LocalAsks {
  private readonly host: LocalHost;
  /** The browser's answer to each ask it has not given yet, by what the ask is about (`ownKey`; `all` apart). */
  private readonly localAsks = new WeakMap<Browser, Map<string, Promise<boolean | 'old'>>>();
  /** Until when what the person refused, or did not answer, is answered 403, by the same key (the pairings' clock). */
  private readonly localRefused = new WeakMap<Browser, Map<string, number>>();
  /** The last of each browser's asks about local agents: the person is asked one thing at a time, the others wait their
   * turn behind it. */
  private readonly localTurns = new WeakMap<Browser, Promise<void>>();
  /** The names the person stopped in each browser and has not allowed since, each with the count of `changes` then. */
  private readonly stopped = new WeakMap<Browser, Map<string, number>>();
  /** How many times the person stopped or forgot something in each browser, or took back their Allow for every agent of
   * this computer: an answer from before one is no answer. */
  private readonly changes = new WeakMap<Browser, number>();

  constructor(host: LocalHost) {
    this.host = host;
  }

  /** An agent of this computer says the tool and the folder it works for now, or that it has none (`POST /asker`), before
   * each command that drives the page. When they are not the ones it told last, its connections end, so that the next is
   * checked against them; its tabs stay. A live pairing's name tells none. How many connections ended. */
  tell(agent: string, asker: Asker | undefined): number {
    if (this.host.holding(agent) !== undefined || sameAsker(this.host.memory.askerOf(agent), asker)) return 0;
    this.host.memory.setAsker(agent, asker);
    return this.end(`${agent} works for another tool or folder now`, CHECKED, (each) => each.name === agent);
  }

  /** A local agent's connection, once the browser it works in says the person allowed it (and its `tabs=all`): at once
   * for one allowed before; else 503 while the browser asks the person, and 403 once they refuse or do not answer in
   * `LOCAL_ASK_MS`. */
  async admit(
    req: IncomingMessage,
    socket: Duplex,
    head: Buffer,
    route: ConnectRoute,
    browser: Browser,
  ): Promise<void> {
    const dropped = () => socket.destroy();
    socket.on('error', dropped);
    // An agent connects: newer code waits while the browser answers, and from the moment it is served (accept).
    this.host.holdQuiet();
    let served = false;
    try {
      const answer = await this.allowed(browser, route.agent, route.allTabs);
      if (socket.destroyed) return;
      if (answer === 'waiting') {
        socket.end(`HTTP/1.1 503 Service Unavailable\r\n\r\ntabrika: allow ${route.agent} in the browser\n`);
        return;
      }
      if (answer === 'old') {
        socket.end(
          `HTTP/1.1 503 Service Unavailable\r\n\r\ntabrika: Tabrika in ${browser.name} must update before it can ask the person about ${route.agent}: try again in a minute, or reload Tabrika on the browser's extensions page\n`,
        );
        return;
      }
      if (answer === 'refused') {
        socket.end(
          `HTTP/1.1 403 Forbidden\r\n\r\ntabrika: the person did not allow ${route.agent} in the browser${route.allTabs ? ' with all tabs' : ''}\n`,
        );
        return;
      }
      // The browser may have left, or newer code come, while it was asked; or the answer is about something else by now.
      if (
        answer === 'changed' ||
        this.host.closing() ||
        !this.host.browsers.includes(browser) ||
        this.host.updating()
      ) {
        socket.end('HTTP/1.1 503 Service Unavailable\r\n\r\ntabrika: try again in a few seconds\n');
        return;
      }
      socket.removeListener('error', dropped);
      served = true;
      this.host.accept(req, socket, head, route, browser);
    } catch (error) {
      log(`${route.agent}: refused a connection:`, error);
      socket.destroy();
    } finally {
      if (!served && !this.host.closing()) this.host.armQuiet();
    }
  }

  /** An agent of this computer came or left: its browser is told which ones see every tab now, so that its home page lists
   * each while it can, whoever opened the tab it works in. */
  moved({ allTabs, browser }: Agent): void {
    if (!allTabs || !madeSince(browser.version, SEEN_SINCE)) return;
    const there = [...this.host.agents].filter((each) => each.browser === browser && each.allTabs);
    const agents = [...new Set(there.map(({ name }) => name))].sort();
    browser.link.request('everyTab', { agents }).catch(() => {}); // a browser that left lists nobody
  }

  /** Whether the browser allows a local agent, with every tab when `all`: `waiting` while the person is asked, or while
   * another ask is with them; `old` from an extension older than 0.10.2, which cannot ask (it answers nothing), and so
   * allows nothing; `changed` when the agent told another tool or folder meanwhile, or the person stopped or forgot
   * something: the next connection asks anew. What the person refused, or did not answer, is refused with no new ask
   * for `LOCAL_REFUSED_MS`, with every tab too. */
  private async allowed(
    browser: Browser,
    agent: string,
    all: boolean,
  ): Promise<'allowed' | 'waiting' | 'refused' | 'old' | 'changed'> {
    const now = this.host.options.clock ?? Date.now;
    const refused = this.localRefused.get(browser) ?? new Map<string, number>();
    this.localRefused.set(browser, refused);
    const asks = this.localAsks.get(browser) ?? new Map<string, Promise<boolean | 'old'>>();
    this.localAsks.set(browser, asks);
    const own = this.ownKey(browser, agent);
    const key = all ? `${agent}${ALL}` : own;
    const asker = this.host.memory.askerOf(agent);
    const changes = this.changes.get(browser);
    const unchanged = () => this.changes.get(browser) === changes && sameAsker(this.host.memory.askerOf(agent), asker);
    const isRefused = () =>
      (all ? [key, own] : [key]).some((each) => {
        const until = refused.get(each);
        if (until !== undefined && now() >= until) refused.delete(each);
        return refused.has(each);
      });
    // A name the person allowed itself goes on, whatever they are asked, or said, of its tool and folder since; and so does
    // any agent once they allowed every one of this computer, whatever they said of its name before. Not one they stopped.
    const elsewhere = own !== agent || (madeSince(browser.version, EVERY_SINCE) && !this.stoppedIn(browser).has(agent));
    if (elsewhere && (isRefused() || asks.has(key))) {
      const kept = await this.keptBy(browser, agent, all);
      if (!unchanged()) return 'changed';
      if (kept) return 'allowed';
    }
    if (isRefused()) return 'refused';
    let asked = asks.get(key);
    const joined = asked !== undefined && own !== agent;
    if (asked === undefined) {
      const mark = this.stoppedIn(browser).get(agent);
      asked = this.askInTurn(browser, agent, all).then((allowed) => {
        asks.delete(key);
        const stopped = this.stoppedIn(browser);
        // An agent the person stopped while its ask waited was asked by its name: the others of its folder were not.
        if (allowed === false) refused.set(!all && stopped.has(agent) ? agent : key, now() + LOCAL_REFUSED_MS);
        if (allowed === true && stopped.get(agent) === mark) stopped.delete(agent);
        if (allowed !== 'old') {
          const what = all ? ' with all tabs' : own === agent ? '' : ', by its tool and folder';
          log(`${agent}: ${allowed ? 'allowed' : 'not allowed'} in ${browser.name}${what}`);
        }
        return allowed;
      });
      asks.set(key, asked);
    }
    let timer: NodeJS.Timeout | undefined;
    const held = new Promise<undefined>((resolve) => {
      timer = setTimeout(() => resolve(undefined), this.host.options.localHoldMs ?? LOCAL_HOLD_MS);
    });
    const answer = await Promise.race([asked, held]);
    clearTimeout(timer);
    if (answer === undefined) return 'waiting';
    if (answer === 'old') return 'old';
    if (!answer) return 'refused';
    // Another agent's yes may be its own name's alone: one that waited for it is served by what is kept for itself.
    if (joined && !(await this.keptBy(browser, agent, all))) return 'changed';
    return unchanged() ? 'allowed' : 'changed';
  }

  /** What the person is asked about before an agent uses its own tabs: its tool and folder, else its name, which no key
   * of a tool and folder equals. */
  private ownKey(browser: Browser, agent: string): string {
    const { asker } = this.askerFor(browser, agent);
    return asker === undefined || this.stoppedIn(browser).has(agent) ? agent : `asker ${askerId(asker)}`;
  }

  /** The tool and folder an ask carries: the ones the agent told last, to an extension that knows them. */
  private askerFor(browser: Browser, agent: string): { asker?: Asker } {
    const asker = madeSince(browser.version, ASKERS_SINCE) ? this.host.memory.askerOf(agent) : undefined;
    return asker === undefined ? {} : { asker };
  }

  /** The names the person stopped in a browser: what it said when it connected, and each Stop since. */
  private stoppedIn(browser: Browser): Map<string, number> {
    const stopped = this.stopped.get(browser) ?? new Map<string, number>(browser.stopped.map((agent) => [agent, 0]));
    this.stopped.set(browser, stopped);
    return stopped;
  }

  /** How the person's word on an agent stands in a browser: nothing while nobody is asked and nobody refused, whatever
   * else holds its connection back. */
  words(browser: Browser, agent: string): LocalWords {
    const key = this.ownKey(browser, agent);
    const own = this.word(browser, key);
    const all = own === 'refused' ? own : this.word(browser, `${agent}${ALL}`);
    const asker = own === undefined || key === agent ? undefined : this.host.memory.askerOf(agent);
    return {
      ...(own === undefined ? {} : { own }),
      ...(all === undefined ? {} : { all }),
      ...(asker === undefined ? {} : { asker: askerName(asker) }),
    };
  }

  private word(browser: Browser, key: string): LocalWord | undefined {
    if (this.localAsks.get(browser)?.has(key)) return 'asked';
    const until = this.localRefused.get(browser)?.get(key);
    return until !== undefined && (this.host.options.clock ?? Date.now)() < until ? 'refused' : undefined;
  }

  /** The browser's answer about a local agent, the person being asked one thing at a time in each browser: an agent that
   * comes while another's ask is open is answered at once when the browser keeps it, else it waits its turn. One the
   * person stopped always waits: only their click serves it. A timeout, or a browser that leaves, is no answer, and no
   * answer is an Allow. */
  private async askInTurn(browser: Browser, agent: string, all: boolean): Promise<boolean | 'old'> {
    const asker = this.askerFor(browser, agent); // the ones the ask is kept under, whatever the agent tells meanwhile
    if (
      this.localTurns.has(browser) &&
      !this.stoppedIn(browser).has(agent) &&
      (await this.keptBy(browser, agent, all))
    ) {
      return true;
    }
    const asked = (this.localTurns.get(browser) ?? Promise.resolve()).then(() =>
      browser.link.request('localAsk', { agent, all, ...asker }, this.host.options.localAskMs ?? LOCAL_ANSWER_MS).then(
        (allowed): boolean | 'old' => (typeof allowed === 'boolean' ? allowed : 'old'),
        () => false,
      ),
    );
    const turn = asked.then(() => {});
    this.localTurns.set(browser, turn);
    void turn.then(() => {
      if (this.localTurns.get(browser) === turn) this.localTurns.delete(browser);
    });
    return asked;
  }

  /** Whether the browser keeps a local agent the person allowed, by its name (with every tab, when `all`), by its tool and
   * folder or with every agent of this computer, asking nobody. One they stopped is kept only for `ending`: to close its
   * tabs and read its downloads. An extension that does not answer keeps none. */
  private async keptBy(browser: Browser, agent: string, all: boolean, ending = false): Promise<boolean> {
    const ask = { agent, all, ask: false, ...(ending ? { ending } : {}), ...this.askerFor(browser, agent) };
    return (await browser.link.request('localAsk', ask, LOCAL_KEPT_MS).catch(() => false)) === true;
  }

  /** The browsers `/done` and `/downloads` reach for a name: a paired agent's own browser (asked with the relay token
   * too, under the name of a live pairing), else each browser that keeps the name the person allowed, asking nobody;
   * undefined when none does. */
  async servedFor(agent: string, pairing: Pairing | undefined): Promise<Browser[] | undefined> {
    const paired = pairing ?? this.host.holding(agent);
    if (paired?.state === 'allowed')
      return [this.host.pairedBrowser(paired)].filter((browser) => browser !== undefined);
    const kept = await Promise.all(
      this.host.browsers.map(async (browser) =>
        (await this.keptBy(browser, agent, false, true)) ? browser : undefined,
      ),
    );
    const browsers = kept.filter((browser) => browser !== undefined);
    return browsers.length > 0 ? browsers : undefined;
  }

  /** The person stopped or forgot an agent in a browser, forgot a tool in a folder, or took back their Allow for every
   * agent of this computer: the connections there of that agent, of every agent that told that tool and folder last, or
   * of each one nothing else lets in, end now, and the next asks them again, but for what else they allow. */
  heard(browser: Browser, event: LocalEvent): void {
    const changes = (this.changes.get(browser) ?? 0) + 1;
    if (event.event === 'localEvery') {
      const tabs = event.tabs === true;
      if (event.on === true) {
        this.dropRefusals(browser, tabs);
      } else {
        this.changes.set(browser, changes);
        void this.endUnkept(browser, tabs);
      }
      return;
    }
    if (event.event === 'forgetLocal') {
      const { agent, stop } = event;
      if (!isAgentName(agent)) return;
      if (stop === true) this.stoppedIn(browser).set(agent, changes);
      this.changes.set(browser, changes);
      const why = `the person ${stop === true ? 'stopped' : 'forgot'} ${agent} in ${browser.name}`;
      this.end(why, ASKED, (each) => each.name === agent && each.browser === browser);
      return;
    }
    const asker = askerIn(event.asker);
    if (asker === undefined) return;
    this.changes.set(browser, changes);
    this.end(
      `the person forgot ${askerName(asker)} in ${browser.name}`,
      CHECKED,
      (each) => each.browser === browser && sameAsker(this.host.memory.askerOf(each.name), asker),
    );
  }

  /** The person allowed every agent of this computer: what they refused before is over, but every tab unless they gave
   * their own too (`tabs`), and an agent they stopped. */
  private dropRefusals(browser: Browser, tabs: boolean): void {
    log(`the person allows every agent on this computer in ${browser.name}${tabs ? ', with their own tabs' : ''}`);
    const refused = this.localRefused.get(browser);
    const stopped = this.stoppedIn(browser);
    for (const key of [...(refused?.keys() ?? [])]) {
      const all = key.endsWith(ALL);
      if ((!all || tabs) && !stopped.has(all ? key.slice(0, -ALL.length) : key)) refused?.delete(key);
    }
  }

  /** Ends the connections with the relay token in a browser that it does not keep: it says so of each, by what it keeps
   * now. An answer that does not come ends one too. `tabs`: the person took back their own tabs alone. */
  private async endUnkept(browser: Browser, tabs: boolean): Promise<void> {
    const live = [...this.host.agents].filter((each) => each.browser === browser && !this.host.isPaired(each));
    const kept = await Promise.all(live.map((each) => this.keptBy(browser, each.name, each.allTabs)));
    const gone = new Set(live.filter((_, at) => kept[at] !== true));
    const why = tabs
      ? `the person took back the use of their own tabs in ${browser.name}`
      : `the person no longer allows every agent on this computer in ${browser.name}`;
    this.end(why, ASKED, (each) => gone.has(each));
  }

  /** Ends the connections with the relay token that `which` says, telling each why and what comes next, and counts
   * them. */
  private end(why: string, next: string, which: (agent: Agent) => boolean): number {
    const live = [...this.host.agents].filter((each) => which(each) && !this.host.isPaired(each));
    for (const each of live) each.end(`tabrika: ${why}; ${next}`);
    log(`${why}${live.length > 0 ? `; ${live.length} connection(s) end` : ''}`);
    return live.length;
  }
}
