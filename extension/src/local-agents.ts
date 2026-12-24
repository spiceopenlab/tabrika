// The agents on this computer (background.ts): one click before a new one.
// A program on this computer that holds the relay token connects under a name. The person allows it here, on the
// extension's own page in a tab of its own, once for the tool and the folder it works in (0.28.0): every session of
// that tool there is then served. They are asked about the name itself when the program tells no tool or folder, wants
// every tab, or was stopped by them. What they allowed stays in this profile's storage, each with Forget in the icon's
// menu and on the home page.
import { type LocalAnswer, localTabs, PAIR_PAGE, tellPage } from './allow-tabs.js';
import {
  askerId,
  askerIn,
  askersIn,
  isAgentName,
  type LocalAgents,
  localAgentsIn,
  localAllowed,
  sameAsker,
} from './pairing.js';
import type { Asker, ExtensionMessage, PairPrompt } from './protocol.js';

/** chrome.storage.local key: the local agent names the person allowed (pairing.ts, `LocalAgents`). */
const LOCAL_KEY = 'localAgents';
/** chrome.storage.local key: the tools and folders they allowed (0.28.0), the one used last at the end. */
const ASKERS_KEY = 'localAskers';
/** chrome.storage.local key: the names they stopped, or forgot, and have not allowed since (0.28.0). */
const STOPPED_KEY = 'localStopped';
/** How many tools and folders are kept: past it the one unused longest goes, and asks again. */
const MOST_ASKERS = 200;
/** How long the person has to answer: no answer refuses. */
const LOCAL_ASK_MS = 2 * 60_000;

/** What the person allowed of this computer's agents, and the names they stopped, which come before both. */
export interface LocalKept {
  names: LocalAgents;
  askers: Asker[];
  stopped: string[];
}
export const NONE_KEPT: LocalKept = { names: {}, askers: [], stopped: [] };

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
    const stored: Record<string, unknown> = await chrome.storage.local.get([LOCAL_KEY, ASKERS_KEY, STOPPED_KEY]);
    const stopped = stored[STOPPED_KEY];
    // whom they stopped cannot be read: everyone is asked again
    if (stopped !== undefined && !Array.isArray(stopped)) return NONE_KEPT;
    return {
      names: localAgentsIn(stored[LOCAL_KEY]),
      askers: askersIn(stored[ASKERS_KEY]),
      stopped: (stopped ?? []).filter((name) => typeof name === 'string' && isAgentName(name)),
    };
  }

  /** The tool and folder a name asked with last since this worker started, if any. */
  askerOf(agent: string): Asker | undefined {
    return this.told.get(agent);
  }

  /** Whether the person allows a local agent: at once when they did before, by its tool and folder (`given`, for its own
   * tabs alone) or by its name, and have not stopped it since; else once they click on the page this opens in a new tab.
   * Never asked (`ask` false), one they did not allow before is a no, and so is one they stopped, but to end its session
   * or read its downloads (`ending`). */
  async ask(agent: string, all: boolean, ask: boolean, given?: unknown, ending = false): Promise<boolean> {
    if (!isAgentName(agent)) return false;
    const asker = askerIn(given);
    if (asker === undefined) this.told.delete(agent);
    else this.told.set(agent, asker);
    const kept = await this.read();
    const stopped = kept.stopped.includes(agent);
    if (!stopped || (ending && !ask)) {
      if (localAllowed(kept.names, agent, all)) return true;
      if (!all && asker !== undefined && kept.askers.some((each) => sameAsker(each, asker))) {
        this.used(asker).catch((error: unknown) => console.warn('tabrika: the last use was not kept:', error));
        return true;
      }
    }
    if (!ask) return false;
    const about = all || stopped ? undefined : asker;
    const key = all ? `${agent} all` : about === undefined ? agent : `asker ${askerId(about)}`;
    const open = this.localAsks.get(key);
    if (open !== undefined) return open;
    const asked = this.askPerson(agent, all, about).finally(() => this.localAsks.delete(key));
    this.localAsks.set(key, asked);
    return asked;
  }

  /** Opens the page for a local agent's ask, and waits for the person's click, or `LOCAL_ASK_MS`. */
  private async askPerson(agent: string, all: boolean, asker: Asker | undefined): Promise<boolean> {
    const tabId = await this.host.openCard(PAIR_PAGE);
    const browser = await this.host.ownName();
    return new Promise<boolean>((resolve) => {
      let answered = false;
      const prompt: PairPrompt = {
        tabId,
        link: '',
        state: all ? 'local-all' : 'local',
        agent,
        browser,
        local: true,
        ...(asker === undefined ? {} : { asker }),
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
    await this.change((kept) => {
      const names = { ...kept.names };
      if (forget) delete names[agent];
      return { ...kept, names, stopped: kept.stopped.includes(agent) ? kept.stopped : [...kept.stopped, agent] };
    });
    // Told once it is kept: the next connection finds it whatever becomes of this worker.
    this.host.send({ event: 'forgetLocal', agent, stop: true });
  }

  /** Forgets a tool in a folder (`id`, pairing.ts's `askerId`): the relay ends the live connections of every agent of
   * it, and the next one asks the person again. */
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
    const kept = await this.inTurn(async () => {
      const next = make(await this.read());
      const { names, askers, stopped } = next;
      await chrome.storage.local.set({ [LOCAL_KEY]: names, [ASKERS_KEY]: askers, [STOPPED_KEY]: stopped });
      return next;
    });
    this.host.changed();
    return kept;
  }

  private inTurn<T>(work: () => Promise<T>): Promise<T> {
    const done = this.turn.then(work);
    this.turn = done.catch(() => {});
    return done;
  }
}

/** The askers with one at the end, and no more of them than are kept. */
const withLast = (askers: readonly Asker[], asker: Asker): Asker[] =>
  [...askers.filter((each) => !sameAsker(each, asker)), asker].slice(-MOST_ASKERS);
