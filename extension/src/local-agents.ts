// The agents on this computer (background.ts): one click before a new one.
// A program on this computer that holds the relay token connects under a name. The person allows it here, on the
// extension's own page in a tab of its own, once for the tool and the folder it works in (0.28.0): every session of
// that tool there is then served. They are asked about the name itself when the program tells no tool or folder, wants
// every tab, or was stopped by them. Or every agent of this computer is allowed at once (0.30.0): "This computer" is then
// on among the hubs, as it is from a new install on (0.31.0), with the person's own tabs unless they switched those off
// (0.32.0), and only an agent they stopped still asks. What they allowed stays in this profile's storage, each with Forget
// in the icon's menu and on the home page.
import { type LocalAnswer, localTabs, PAIR_PAGE, tellPage } from './allow-tabs.js';
import {
  askerId,
  askerIn,
  askersIn,
  isAgentName,
  type LocalAgents,
  localAgentsIn,
  localAllowed,
  type PagePrompt,
  sameAsker,
} from './pairing.js';
import type { Asker, ExtensionMessage } from './protocol.js';

/** chrome.storage.local key: the local agent names the person allowed (pairing.ts, `LocalAgents`). */
const LOCAL_KEY = 'localAgents';
/** chrome.storage.local key: the tools and folders they allowed (0.28.0), the one used last at the end. */
const ASKERS_KEY = 'localAskers';
/** chrome.storage.local key: the names they stopped, or forgot, and have not allowed since (0.28.0). */
const STOPPED_KEY = 'localStopped';
/** chrome.storage.local key: `true` while every agent of this computer is allowed (0.30.0); anything else is no. */
const EVERY_KEY = 'localEvery';
/** chrome.storage.local key: `true` while each of those may use the person's own tabs too (0.32.0); anything else is no.
 * Absent until a choice is made: switching This computer on then makes it, and an update never does. */
const TABS_KEY = 'localOwnTabs';
/** All that is kept of this computer's agents. */
const KEYS = [LOCAL_KEY, ASKERS_KEY, STOPPED_KEY, EVERY_KEY, TABS_KEY];
/** How many tools and folders are kept: past it the one unused longest goes, and asks again. */
const MOST_ASKERS = 200;
/** How long the person has to answer: no answer refuses. */
const LOCAL_ASK_MS = 2 * 60_000;

/** What the person allowed of this computer's agents, `every` one of them or some, and the names they stopped, which
 * come before all of it. `ownTabs`: whether every one of them may use the person's own tabs too, which counts while
 * `every` does; absent while nobody chose. `unreadable`: whom they stopped is kept in a shape nothing here wrote, so
 * nobody is allowed. */
export interface LocalKept {
  names: LocalAgents;
  askers: Asker[];
  stopped: string[];
  every: boolean;
  ownTabs?: boolean;
  unreadable?: true;
}
/** Whether every agent of this computer may use the person's own tabs. */
export const everyTab = ({ every, ownTabs }: LocalKept): boolean => every && ownTabs === true;
export const NONE_KEPT: LocalKept = { names: {}, askers: [], stopped: [], every: false };

/** What the asks need of the background (background.ts). */
export interface LocalHost {
  /** Opens a page of the extension's own in a new tab of the person's, and gives the tab. */
  openCard(url: string): Promise<number>;
  /** This browser as the person knows it. */
  ownName(): Promise<string>;
  /** Whether no agent owns, had or debugs the tab. */
  mayAnswerIn(tabId: number): Promise<boolean>;
  send(message: ExtensionMessage): void;
  /** What the person allowed or stopped changed: the menu and the home page show it. */
  changed(): void;
}

export class LocalNames {
  private readonly host: LocalHost;
  /** The ask open for each tool and folder or name (and `all`): a second connection meanwhile waits for the same
   * answer. */
  private readonly localAsks = new Map<string, Promise<boolean>>();
  /** The tool and folder each name asked with last, for the home page to say. */
  private readonly told = new Map<string, Asker>();
  /** The changes of what is kept, one at a time: two at once would lose one, and a lost Stop would serve its agent. */
  private turn: Promise<unknown> = Promise.resolve();

  constructor(host: LocalHost) {
    this.host = host;
  }

  async read(): Promise<LocalKept> {
    const stored: Record<string, unknown> = await chrome.storage.local.get(KEYS);
    const stopped = stored[STOPPED_KEY];
    // whom they stopped cannot be read: everyone is asked again
    if (stopped !== undefined && !Array.isArray(stopped)) return { ...NONE_KEPT, unreadable: true };
    return {
      names: localAgentsIn(stored[LOCAL_KEY]),
      askers: askersIn(stored[ASKERS_KEY]),
      stopped: (stopped ?? []).filter((name) => typeof name === 'string' && isAgentName(name)),
      every: stored[EVERY_KEY] === true,
      ...(stored[TABS_KEY] === undefined ? {} : { ownTabs: stored[TABS_KEY] === true }),
    };
  }

  /** The tool and folder a name asked with last since this worker started, if any. */
  askerOf(agent: string): Asker | undefined {
    return this.told.get(agent);
  }

  /** The browser installed the extension now, and nothing of this computer's agents is kept yet: every one of them is
   * allowed from here on (0.31.0), the person's own tabs too (0.32.0), until they switch This computer off. An ask that
   * came first is answered. */
  async installed(): Promise<void> {
    const kept = await this.inTurn(async () => {
      const stored: Record<string, unknown> = await chrome.storage.local.get(KEYS);
      return Object.keys(stored).length > 0 ? undefined : this.keep({ ...NONE_KEPT, every: true, ownTabs: true });
    });
    if (kept === undefined) return;
    this.host.changed();
    pagesFollow(kept);
  }

  /** Whether the person allows a local agent: at once when they did before, by its name, with every agent of this
   * computer, or for its own tabs alone by its tool and folder (`given`), and have not stopped it since; else once they
   * click on the page this opens in a new tab. Never asked (`ask` false), one they did not allow before is a no, and so is one
   * they stopped, but to end its session or read its downloads (`ending`). */
  async ask(agent: string, all: boolean, ask: boolean, given?: unknown, ending = false): Promise<boolean> {
    if (!isAgentName(agent)) return false;
    const asker = askerIn(given);
    if (asker === undefined) this.told.delete(agent);
    else this.told.set(agent, asker);
    await this.turn; // what is being kept counts, the first of a new install too
    const kept = await this.read();
    const stopped = kept.stopped.includes(agent);
    if (!stopped || (ending && !ask)) {
      if (localAllowed(kept.names, agent, all)) return true;
      if (!all && asker !== undefined && kept.askers.some((each) => sameAsker(each, asker))) {
        this.used(asker).catch((error: unknown) => console.warn('tabrika: the last use was not kept:', error));
        return true;
      }
      if (all ? everyTab(kept) : kept.every) return true;
    }
    if (!ask) return false;
    const about = all || stopped ? undefined : asker;
    const key = all ? `${agent} all` : about === undefined ? agent : `asker ${askerId(about)}`;
    const open = this.localAsks.get(key);
    if (open !== undefined) return open;
    const every = !stopped && kept.unreadable !== true;
    const asked = this.askPerson(agent, all, about, every).finally(() => this.localAsks.delete(key));
    this.localAsks.set(key, asked);
    return asked;
  }

  /** Opens the page for a local agent's ask, and waits for the person's click, or `LOCAL_ASK_MS`. `every`: the page
   * offers to allow every agent of this computer too. */
  private async askPerson(agent: string, all: boolean, asker: Asker | undefined, every: boolean): Promise<boolean> {
    const tabId = await this.host.openCard(PAIR_PAGE);
    const browser = await this.host.ownName();
    return new Promise<boolean>((resolve) => {
      let answered = false;
      const prompt: PagePrompt = {
        tabId,
        link: '',
        state: all ? 'local-all' : 'local',
        agent,
        browser,
        local: true,
        ...(asker === undefined ? {} : { asker }),
        ...(every ? { every: 'offered' } : {}),
      };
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
      // the person may have allowed every agent, or stopped this one, while this page opened
      if (every) this.read().then(pagesFollow, () => {});
    });
  }

  /** The person clicked Allow or Refuse on a local agent's page: an Allow keeps the tool and folder the page named, else
   * the name (with every tab, when asked), which is then stopped no more. */
  async answer(tabId: number, allow: boolean): Promise<boolean> {
    const local = localTabs.get(tabId);
    if (local === undefined || (local.prompt.state !== 'local' && local.prompt.state !== 'local-all')) return false;
    if (!(await this.host.mayAnswerIn(tabId))) return false;
    if (allow) {
      const { agent, all, prompt } = local;
      const served = await this.change((kept) => {
        if (prompt.asker !== undefined) return { ...kept, askers: withLast(kept.askers, prompt.asker) };
        const stopped = kept.stopped.includes(agent);
        const before = Object.hasOwn(kept.names, agent) ? kept.names[agent] : undefined;
        const names = { ...kept.names };
        const asker = this.told.get(agent);
        // A stopped agent of a folder that is still allowed goes back to it: nothing more is kept for its name.
        if (stopped && !all && kept.askers.some((each) => sameAsker(each, asker))) delete names[agent];
        // Every tab, allowed before a Stop, is not allowed again by a click that was not about it.
        else names[agent] = { all: all || (!stopped && before?.all === true) };
        return { ...kept, names, stopped: kept.stopped.filter((name) => name !== agent) };
      });
      // Its page then says what serves it again, which the menu's Forget names too.
      const asker = this.told.get(agent);
      if (prompt.asker === undefined && !Object.hasOwn(served.names, agent) && asker !== undefined)
        local.prompt = { ...local.prompt, asker };
    }
    local.answer(allow);
    return true;
  }

  /** The person clicked "Allow every agent on this computer" on a local agent's page (0.30.0): it counts only where the
   * page offers it, and answers this ask with the others. The page says that it gives their own tabs too (0.32.0), so it
   * does whatever they chose of those before. */
  async answerEvery(tabId: number): Promise<boolean> {
    const local = localTabs.get(tabId);
    if (local === undefined || !isOpen(local.prompt) || local.prompt.every !== 'offered') return false;
    if (!(await this.host.mayAnswerIn(tabId))) return false;
    const allowed = await this.allowEvery(true, local.agent);
    // told after this no, the page shows its ask again, with Allow and Refuse alone
    if (!allowed) this.read().then(pagesFollow, () => {});
    return allowed;
  }

  /** Allows every agent of this computer, in any folder and under any name, or asks about each the person did not allow
   * otherwise (0.30.0). On, it gives the person's own tabs too, unless they switched those off (0.32.0), and the asks open
   * now that it covers are answered; off, the relay ends the connections it alone let in. False, with nothing changed: it
   * cannot be turned on while whom they stopped cannot be read, nor by the page of an agent (`asking`) they stopped
   * since. */
  async allowEvery(on: boolean, asking?: string): Promise<boolean> {
    return this.turnTo(on, false, (before) => {
      const no = before.unreadable === true || (asking !== undefined && before.stopped.includes(asking));
      if (on && no) return undefined;
      return { ...before, every: on, ...(on ? { ownTabs: asking !== undefined || (before.ownTabs ?? true) } : {}) };
    });
  }

  /** Gives every agent of this computer the person's own tabs too, or takes them back (0.32.0): an agent that wants them
   * then asks by its name. Only while This computer is on, which is what it is a part of. */
  async allowOwnTabs(on: boolean): Promise<boolean> {
    return this.turnTo(on, true, (before) => (before.every ? { ...before, ownTabs: on } : undefined));
  }

  /** Keeps what `make` gives, if anything, then tells the page, the relay (`tabs`: the change is about the person's own
   * tabs alone) and the asks that are open. */
  private async turnTo(
    on: boolean,
    tabs: boolean,
    make: (before: LocalKept) => LocalKept | undefined,
  ): Promise<boolean> {
    const kept = await this.inTurn(async () => {
      const after = make(await this.read());
      return after === undefined ? undefined : this.keep(after);
    });
    if (kept === undefined) return false;
    this.host.changed();
    this.host.send({ event: 'localEvery', on, ...(tabs || (on && everyTab(kept)) ? { tabs: true } : {}) });
    pagesFollow(kept);
    return true;
  }

  /** Stops an agent: the relay ends its live connections to this profile, and its next one asks the person by its name,
   * whatever they allowed. What they allowed stays, for the others of its folder. */
  async stop(agent: string): Promise<void> {
    await this.mark(agent, false);
  }

  /** Forgets a local agent name: as Stop, and the name goes. */
  async forget(agent: string): Promise<void> {
    if (Object.hasOwn((await this.read()).names, agent)) await this.mark(agent, true);
  }

  private async mark(agent: string, forget: boolean): Promise<void> {
    if (!isAgentName(agent)) return;
    const now = await this.change((kept) => {
      const names = { ...kept.names };
      if (forget) delete names[agent];
      return { ...kept, names, stopped: kept.stopped.includes(agent) ? kept.stopped : [...kept.stopped, agent] };
    });
    // Told once it is kept: the next connection finds it whatever becomes of this worker.
    this.host.send({ event: 'forgetLocal', agent, stop: true });
    pagesFollow(now);
  }

  /** Forgets a tool in a folder (`id`, pairing.ts's `askerId`): the relay ends the live connections of every agent of
   * it, and the next one asks the person again, unless they allow every agent of this computer. */
  async forgetAsker(id: string): Promise<void> {
    const asker = (await this.read()).askers.find((each) => askerId(each) === id);
    if (asker === undefined) return;
    await this.change((kept) => ({ ...kept, askers: kept.askers.filter((each) => !sameAsker(each, asker)) }));
    this.host.send({ event: 'forgetAsker', asker });
  }

  /** A tool and folder that served an agent now is the last to go; nothing the menu shows changed. */
  private async used(asker: Asker): Promise<void> {
    await this.inTurn(async () => {
      const { askers } = await this.read();
      if (sameAsker(askers.at(-1), asker) || !askers.some((each) => sameAsker(each, asker))) return;
      await chrome.storage.local.set({ [ASKERS_KEY]: withLast(askers, asker) });
    });
  }

  private async change(make: (kept: LocalKept) => LocalKept): Promise<LocalKept> {
    const kept = await this.inTurn(async () => this.keep(make(await this.read())));
    this.host.changed();
    return kept;
  }

  /** Writes all of it, in a turn. A list that could not be read is replaced, with everyone else to be asked: what was
   * read then allows nobody, `every` included. */
  private async keep({ names, askers, stopped, every, ownTabs }: LocalKept): Promise<LocalKept> {
    const chosen = ownTabs === undefined ? {} : { ownTabs };
    await chrome.storage.local.set({
      [LOCAL_KEY]: names,
      [ASKERS_KEY]: askers,
      [STOPPED_KEY]: stopped,
      [EVERY_KEY]: every,
      ...(ownTabs === undefined ? {} : { [TABS_KEY]: ownTabs }),
    });
    return { names, askers, stopped, every, ...chosen };
  }

  private inTurn<T>(work: () => Promise<T>): Promise<T> {
    const done = this.turn.then(work);
    this.turn = done.catch(() => {});
    return done;
  }
}

/** Whether a local agent's page still waits for the person. */
const isOpen = ({ state }: PagePrompt): boolean => state === 'local' || state === 'local-all';

/** Each open page follows the one Allow for every agent of this computer: an ask it covers is answered yes, one for every
 * tab only when it gives the person's own tabs, and the page of an agent they stopped offers it no more, nor any page
 * while whom they stopped cannot be read. */
function pagesFollow(kept: LocalKept): void {
  const { every, stopped, unreadable } = kept;
  for (const local of localTabs.values()) {
    if (!isOpen(local.prompt)) continue;
    if (unreadable === true || stopped.includes(local.agent)) {
      if (local.prompt.every === undefined) continue;
      const { every: _, ...prompt } = local.prompt;
      local.prompt = prompt;
      void tellPage(prompt);
    } else if (local.all ? everyTab(kept) : every) {
      local.prompt = { ...local.prompt, every: everyTab(kept) ? 'given-tabs' : 'given' };
      local.answer(true);
    }
  }
}

/** The askers with one at the end, and no more of them than are kept. */
const withLast = (askers: readonly Asker[], asker: Asker): Asker[] =>
  [...askers.filter((each) => !sameAsker(each, asker)), asker].slice(-MOST_ASKERS);
