// What each agent set on each of its tabs to change how the page looks (a phone or desktop format, a colour scheme, a
// user agent), and the browser it works in, kept by the relay beyond the agent's connection and beyond a restart of the
// relay: an agent that reconnects, by itself or after an update, finds its tabs as it left them, in the same browser. Only the look is kept: the domains an agent
// turns on and its scripts belong to its connection, and a new connection sets them again. Kept with them: the tool and
// folder each agent of this computer last said it works for (0.28.0), which the person's Allow is checked against.
import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { askerIn } from '../../extension/src/pairing.ts';
import type { Asker } from '../../extension/src/protocol.ts';
import type { Params } from './cdp.ts';

/** A command that set part of a tab's look, as the agent sent it. */
export interface Kept {
  method: string;
  params: Params;
}

/** Whether the command sets part of the tab's look: the settings a reconnecting agent gets back. */
export function isLook(method: string): boolean {
  return (
    (method.startsWith('Emulation.set') && method !== 'Emulation.setScriptExecutionDisabled') ||
    method === 'Network.setUserAgentOverride'
  );
}

type Tabs = Record<string, Kept[]>;
type Agents = Record<string, Tabs>;
type Browsers = Record<string, Agents>;
interface Saved {
  /** Each browser's agents' looks, by tab. */
  looks: Browsers;
  /** The browser each agent works in. */
  homes: Record<string, string>;
  /** The tool and folder of each agent that told them, the last to change at the end; none before 0.28.0. */
  askers: Record<string, Asker>;
}

/** How many agents' tools and folders are kept: past it the oldest goes, and that agent is asked by name until its next
 * command, which tells them again. */
const MOST_ASKERS = 500;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** A record with no prototype: a key such as `constructor` or `__proto__` is only ever its own entry. */
function dict<T>(from: Record<string, T> = {}): Record<string, T> {
  return Object.assign(Object.create(null) as Record<string, T>, from);
}

/** The saved looks, every level a record with no prototype. */
function browsersOf(read: Record<string, unknown>): Browsers {
  const browsers = dict<Agents>();
  for (const [browser, agents] of Object.entries(read)) {
    if (!isRecord(agents)) continue;
    browsers[browser] = dict<Tabs>();
    for (const [agent, tabs] of Object.entries(agents)) {
      if (isRecord(tabs)) (browsers[browser] as Agents)[agent] = dict(tabs as Tabs);
    }
  }
  return browsers;
}

export class Memory {
  private readonly file: string | undefined;
  private browsers: Browsers = dict();
  private homes: Record<string, string> = dict();
  private askers: Record<string, Asker> = dict();

  /** Kept in `file` (the relay's folder, readable by this user only); without one, for this run only. */
  constructor(file?: string) {
    this.file = file;
    if (file === undefined) return;
    try {
      const read: unknown = JSON.parse(readFileSync(file, 'utf8'));
      if (isRecord(read) && isRecord(read.looks) && isRecord(read.homes)) {
        this.browsers = browsersOf(read.looks);
        this.homes = dict(read.homes as Record<string, string>);
        for (const [agent, given] of Object.entries(isRecord(read.askers) ? read.askers : {})) {
          const asker = askerIn(given);
          if (asker !== undefined) this.askers[agent] = asker;
        }
      }
    } catch {
      // none yet, or unreadable: start empty
    }
  }

  /** The browser the agent works in: after a restart it goes back there, whichever browser connects first. */
  homeOf(agent: string): string | undefined {
    return this.homes[agent];
  }

  setHome(agent: string, browser: string): void {
    if (this.homes[agent] === browser) return;
    this.homes[agent] = browser;
    this.save();
  }

  /** The tool and folder the agent last told, if any. */
  askerOf(agent: string): Asker | undefined {
    return this.askers[agent];
  }

  /** The agent works for another tool or folder now, or for none. */
  setAsker(agent: string, asker: Asker | undefined): void {
    delete this.askers[agent];
    if (asker !== undefined) this.askers[agent] = asker;
    for (const oldest of Object.keys(this.askers).slice(0, -MOST_ASKERS)) delete this.askers[oldest];
    this.save();
  }

  /** The look the agent last gave the tab, in the order it set it. */
  of(browser: string, agent: string, tabId: number): Kept[] {
    return this.browsers[browser]?.[agent]?.[String(tabId)] ?? [];
  }

  /** Keeps the tab's look as the agent has set it now; an empty look forgets the tab. */
  keep(browser: string, agent: string, tabId: number, look: Kept[]): void {
    const agents = this.browsers[browser] ?? dict<Tabs>();
    this.browsers[browser] = agents;
    const tabs = agents[agent] ?? dict<Kept[]>();
    agents[agent] = tabs;
    if (look.length > 0) tabs[String(tabId)] = look;
    else delete tabs[String(tabId)];
    if (Object.keys(tabs).length === 0) delete agents[agent];
    this.save();
  }

  /** The tab closed: nobody's look for it is kept. */
  forgetTab(browser: string, tabId: number): void {
    const agents = this.browsers[browser];
    if (agents === undefined) return;
    let changed = false;
    for (const [agent, tabs] of Object.entries(agents)) {
      if (!(String(tabId) in tabs)) continue;
      delete tabs[String(tabId)];
      if (Object.keys(tabs).length === 0) delete agents[agent];
      changed = true;
    }
    if (changed) this.save();
  }

  /** The browser's tabs as it lists them now: a look kept for a tab that is gone, or that is not the agent's own now,
   * goes (a browser that restarted numbers its tabs anew, so an old number may be someone else's tab). */
  keepOnly(browser: string, tabs: readonly { tabId: number; agent?: string }[]): void {
    const agents = this.browsers[browser];
    if (agents === undefined) return;
    const owner = new Map(tabs.map(({ tabId, agent }) => [String(tabId), agent]));
    let changed = false;
    for (const [agent, kept] of Object.entries(agents)) {
      for (const tabId of Object.keys(kept)) {
        if (owner.get(tabId) === agent) continue;
        delete kept[tabId];
        changed = true;
      }
      if (Object.keys(kept).length === 0) delete agents[agent];
    }
    if (changed) this.save();
  }

  /** The agent is done: its looks go, in every browser, and its browser. Its tool and folder stay, for a tab that did
   * not close to be closed by another `done`. */
  forgetAgent(agent: string): void {
    let changed = agent in this.homes;
    delete this.homes[agent];
    for (const agents of Object.values(this.browsers)) {
      if (agent in agents) {
        delete agents[agent];
        changed = true;
      }
    }
    if (changed) this.save();
  }

  private save(): void {
    if (this.file === undefined) return;
    const draft = `${this.file}.new`;
    const kept: Saved = { looks: this.browsers, homes: this.homes, askers: this.askers };
    writeFileSync(draft, `${JSON.stringify(kept)}\n`, { mode: 0o600 });
    renameSync(draft, this.file); // whole or not at all, should the relay stop mid-write
  }
}
