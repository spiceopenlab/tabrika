// Which program drives the browser for an agent's commands: agent-browser, as everywhere so far, or Tabrika's own
// driver (src/driver), a Node program, for a PC whose Smart App Control blocks agent-browser's unsigned program. Both
// speak agent-browser's commands and print its text, so the CLI and the agents read the same either way.
//
// TABRIKA_DRIVER=own or agent-browser picks one on any system. Else a file `driver` in Tabrika's home saying `own`
// picks the own driver: `tabrika install` writes it when it finds agent-browser blocked, and removes it when it does
// not. Else agent-browser runs, and the first command it is blocked at writes that file and runs at once on the own
// driver: the agent never sees the block. A module of its own, so that tests import it: src/cli/main.ts runs the CLI
// as it loads.
import { spawnSync } from 'node:child_process';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ToolRun } from '../../installer/src/windows.ts';
import { OwnDriver } from '../driver/client.ts';
import { argsOf, type Command, spawnOptions } from '../platform/command.ts';
import { type System, systemOf } from '../platform/system.ts';
import { BLOCKED_COMMAND, notStarted } from './agent-browser.ts';
import type { Result } from './resume.ts';
import { othersWhoCanRead, toolCommand } from './windows.ts';

/** What runs an agent's commands in its session. */
export interface Driver {
  /** Runs one agent-browser command in the agent's session. */
  run(args: string[]): Result | Promise<Result>;
  /** Whether the agent's session is up. */
  isRunning(): boolean | Promise<boolean>;
  /** Starts the session's connection, with the agent's tab kept at full speed in the background. */
  begin(): void | Promise<void>;
  /** Ends the session's connection; the agent's tabs stay open. */
  end(): void | Promise<void>;
  /** The session follows the relay's connection itself: it ends with it (a relay that restarts, a browser that left),
   * so the CLI never ends it for a newer connection, which would end the one another command just began. */
  readonly followsConnection?: boolean;
}

/** The file that picks the own driver, in Tabrika's home. */
export const driverFile = (home: string): string => join(home, 'driver');

/** Thrown by agent-browser's run when Windows blocks it and the own driver may take its place. */
export class Blocked extends Error {
  constructor() {
    super(BLOCKED_COMMAND);
  }
}

/** How agent-browser is found and run: this computer's, or the tests' stand-ins. */
export interface AgentBrowserParts {
  system?: System;
  env?: NodeJS.ProcessEnv;
  /** Finds agent-browser: by its name on macOS, by its full path on Windows (src/cli/windows.ts). */
  find?: () => Command | string;
  spawn?: (file: string, args: string[], options: Record<string, unknown>) => ReturnType<typeof spawnSync>;
  /** Runs reg.exe, to read Smart App Control's state. */
  reg?: ToolRun;
  /** Ends the command with this line and status (the CLI's `fail`). */
  fail?: (code: number, message: string) => never;
  /** A start Windows blocks throws `Blocked` instead of failing, for the own driver to take over. */
  switches?: boolean;
}

const exitWith = (code: number, message: string): never => {
  console.error(message);
  process.exit(code);
};

export class AgentBrowser implements Driver {
  private readonly agent: string;
  private readonly env: NodeJS.ProcessEnv;
  private readonly cdpUrl: string;
  private readonly home: string | undefined;
  private readonly parts: Required<Omit<AgentBrowserParts, 'find' | 'reg'>> & Pick<AgentBrowserParts, 'find' | 'reg'>;
  private found: Command | string | undefined;

  /** `home`: Tabrika's folder, whose tools.json keeps agent-browser's full path on Windows; none for a paired agent. */
  constructor(
    agent: string,
    cdpUrl: string,
    headers: Record<string, string>,
    home?: string,
    parts: AgentBrowserParts = {},
  ) {
    this.agent = agent;
    this.cdpUrl = cdpUrl;
    this.home = home;
    this.parts = {
      system: systemOf(),
      env: process.env,
      spawn: spawnSync as NonNullable<AgentBrowserParts['spawn']>,
      fail: exitWith,
      switches: false,
      ...parts,
    };
    // The token goes in a header, through the environment: never in a URL or on a command line.
    this.env = { ...this.parts.env, AGENT_BROWSER_CDP_HEADERS: JSON.stringify(headers) };
  }

  /** agent-browser by its name on macOS, by its full path on Windows (never one in the current folder), found once. */
  private command(): Command | string {
    const { system, env, find } = this.parts;
    this.found ??=
      find?.() ??
      toolCommand('agent-browser', { system, env, ...(this.home === undefined ? {} : { home: this.home }) });
    return this.found;
  }

  /** Why agent-browser did not start, as the CLI says it; undefined when it ran. A start Windows blocks throws
   * `Blocked` when the own driver may take over. */
  private stopped(result: ReturnType<typeof spawnSync>, command: Command): string | undefined {
    const { system, env, reg, switches } = this.parts;
    const ran = {
      status: result.status,
      signal: result.signal,
      stdout: result.stdout?.toString() ?? null,
      stderr: result.stderr?.toString() ?? null,
      error: result.error,
    };
    const stopped = notStarted(ran, command, { system, env, ...(reg === undefined ? {} : { run: reg }) });
    if (stopped === BLOCKED_COMMAND && switches) throw new Blocked();
    return stopped;
  }

  run(args: string[]): Result {
    const command = this.command();
    if (typeof command === 'string') return this.parts.fail(5, command);
    const result = this.parts.spawn(
      command.file,
      argsOf(command, ['--session', this.agent, '--cdp', this.cdpUrl, ...args]),
      spawnOptions({ encoding: 'utf8', env: this.env, maxBuffer: 256 * 1024 * 1024 }),
    );
    const stopped = this.stopped(result, command);
    if (stopped !== undefined) return this.parts.fail(5, stopped);
    return { status: result.status ?? 1, stdout: String(result.stdout ?? ''), stderr: String(result.stderr ?? '') };
  }

  /** What agent-browser printed for these arguments, or nothing when it cannot be found or run. */
  private quietly(args: string[]): string {
    const command = this.command();
    if (typeof command === 'string') return '';
    const result = this.parts.spawn(command.file, argsOf(command, args), spawnOptions({ encoding: 'utf8' }));
    this.stopped(result, command);
    return String(result.stdout ?? '');
  }

  isRunning(): boolean {
    return this.quietly(['session', 'list'])
      .split(/\r?\n/)
      .some((line) => line.trim() === this.agent);
  }

  /** A background tab is throttled by the browser: keep the agent's tab running at full speed. */
  begin(): void {
    this.run(['tab', 'keep', 'live']);
  }

  end(): void {
    this.quietly(['--session', this.agent, 'close']);
  }
}

/** agent-browser until Windows blocks it, then the own driver for good: the file that says so is written at once. */
class Switching implements Driver {
  private current: Driver;
  private readonly own: () => Driver;
  private readonly home: string;

  constructor(agentBrowser: AgentBrowser, own: () => Driver, home: string) {
    this.current = agentBrowser;
    this.own = own;
    this.home = home;
  }

  run(args: string[]): Promise<Result> {
    return this.switching(() => this.current.run(args));
  }

  isRunning(): Promise<boolean> {
    return this.switching(() => this.current.isRunning());
  }

  begin(): Promise<void> {
    return this.switching(() => this.current.begin());
  }

  end(): Promise<void> {
    return this.switching(() => this.current.end());
  }

  get followsConnection(): boolean {
    return this.current.followsConnection === true;
  }

  private async switching<T>(work: () => T | Promise<T>): Promise<T> {
    try {
      return await work();
    } catch (error) {
      if (!(error instanceof Blocked)) throw error;
      useOwnDriver(this.home, true);
      this.current = this.own();
      return work();
    }
  }
}

/** Writes or removes the file that picks the own driver: at `tabrika install`, once setup is done (an install that stops
 * leaves it as it was), and when Windows blocks agent-browser. A file that cannot be written is written at the next block. */
export function useOwnDriver(home: string, own: boolean): void {
  try {
    if (own) writeFileSync(driverFile(home), 'own\n', { mode: 0o600 });
    else rmSync(driverFile(home), { force: true });
  } catch {
    // the next command blocked writes it again
  }
}

export interface DriverChoice {
  env: NodeJS.ProcessEnv;
  /** Tabrika's home (a paired agent's own folder): where the `driver` file is. */
  home: string;
  agent: string;
  cdpUrl: string;
  headers: Record<string, string>;
  /** Tabrika's folder whose tools.json keeps agent-browser's path; none for a paired agent. */
  toolsHome?: string;
  system?: System;
  /** For the tests: agent-browser's parts, and the own driver. */
  agentBrowser?: AgentBrowserParts;
  own?: () => Driver;
}

/** The driver for this agent's commands (the file's comment says how it is chosen). */
export function driverOf(choice: DriverChoice): Driver {
  const { env, home, agent, cdpUrl, headers, toolsHome, system = systemOf() } = choice;
  const own =
    choice.own ??
    (() =>
      new OwnDriver({
        agent,
        cdpUrl,
        headers,
        home,
        system,
        ...(system === 'win32' ? { othersRead: othersReadOnWindows } : {}),
      }));
  const agentBrowser = (switches: boolean) =>
    new AgentBrowser(agent, cdpUrl, headers, toolsHome, { system, env, switches, ...choice.agentBrowser });
  const picked = (env.TABRIKA_DRIVER ?? '').trim().toLowerCase();
  if (picked === 'own') return own();
  if (picked === 'agent-browser') return agentBrowser(false);
  let saved = '';
  try {
    saved = readFileSync(driverFile(home), 'utf8').trim();
  } catch {
    // no file: agent-browser
  }
  if (saved === 'own') return own();
  return new Switching(agentBrowser(true), own, home);
}

/** Whether another account may read a file on Windows: its access list, through icacls (src/cli/windows.ts). */
function othersReadOnWindows(path: string): boolean {
  try {
    return othersWhoCanRead(path) !== undefined;
  } catch {
    return true;
  }
}
