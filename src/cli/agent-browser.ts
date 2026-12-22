// What the CLI says when agent-browser, which every command runs, does not start. A module of its own, so that tests
// import it: src/cli/main.ts runs the CLI as it loads.
import { type Ran, smartAppControlOn, startError, startOf, stoppedLine } from '../../installer/src/starts.ts';
import type { ToolRun } from '../../installer/src/windows.ts';
import type { Command } from '../platform/command.ts';
import type { Env, System } from '../platform/system.ts';
import { agentBrowserProblem } from './prerequisites.ts';

const BLOCKED = "Windows' Smart App Control blocks agent-browser, which its makers do not sign yet";

/** The last line of an install on a PC whose Smart App Control blocks agent-browser: how agents browse there. */
export const BLOCKED_INSTALL = `${BLOCKED}, so agents on this PC browse with Tabrika's own driver, with the same commands. This browser is also ready for agents on another computer, by a remote link.`;

/** What a command answers there when TABRIKA_DRIVER=agent-browser keeps Tabrika's own driver from taking over. */
export const BLOCKED_COMMAND = `tabrika: ${BLOCKED}. Agents on this PC browse with Tabrika's own driver: TABRIKA_DRIVER=agent-browser asks for agent-browser instead, so leave it unset.`;

export interface Computer {
  system: System;
  env: Env;
  /** Runs reg.exe; the tests give its answer. */
  run?: ToolRun;
}

const controlOn =
  ({ system, env, run }: Computer) =>
  (): boolean =>
    system === 'win32' && smartAppControlOn(env, run);

/** What agent-browser's `--version` says to an install: go on; go on without it, Smart App Control blocks it; or the
 * line that stops the install. */
export function atInstall(ran: Ran, command: Command, computer: Computer): { blocked: boolean; problem?: string } {
  const start = startOf(ran, controlOn(computer));
  if (start.is === 'blocked') return { blocked: true };
  const problem =
    start.is === 'stopped'
      ? stoppedLine('agent-browser', command, start.said, computer.system === 'win32')
      : agentBrowserProblem(start.is === 'running' ? start.printed : undefined, computer.system);
  return problem === undefined ? { blocked: false } : { blocked: false, problem };
}

/** The errors of a run spawnSync ended itself, after the program had started. */
const ENDED = new Set(['ENOBUFS', 'ETIMEDOUT']);

/** The one line for a command whose agent-browser never ran; undefined when it ran, whatever it answered. */
export function notStarted(ran: Ran, command: Command, computer: Computer): string | undefined {
  if (startError(ran) === undefined) return undefined;
  if (ran.error !== undefined && ENDED.has((ran.error as NodeJS.ErrnoException).code ?? ''))
    return `tabrika: cannot run agent-browser: ${ran.error.message}`;
  const { blocked, problem } = atInstall(ran, command, computer);
  return blocked ? BLOCKED_COMMAND : `tabrika: ${problem}`;
}
