// Whether a tool this computer has starts, and why it does not. Windows 11's Smart App Control stops a program that is
// neither signed nor known to Microsoft: such a tool is on the PC, so "install it" would be wrong, and nothing the
// person installs or Tabrika does makes it start. The CLI (src/cli/agent-browser.ts) asks the same questions.
import { npmLine } from './checks.ts';
import { AGENT_BROWSER_MIN, atLeast } from './release.ts';
import { runTool, system32, type Tool, type ToolRun } from './windows.ts';

/** What running a tool gave, as spawnSync gives it. */
export interface Ran {
  status: number | null;
  signal?: NodeJS.Signals | null;
  stdout?: string | null;
  stderr?: string | null;
  error?: Error | undefined;
}

/** What npm's agent-browser prints, then exits 1, when the program its script launches does not start. */
const LAUNCHER = /^Error executing binary: (.+)$/m;

/** Why a run never became the tool's own: the system's error, or its launcher's; undefined when the tool ran, whatever
 * it answered. */
export function startError({ status, stderr, error }: Ran): string | undefined {
  if (error !== undefined) return error.message;
  return status === 0 ? undefined : LAUNCHER.exec(stderr ?? '')?.[1]?.trim();
}

/** Whether Windows refused to start the program: a policy's refusal (4551) has no name in Node, which says `UNKNOWN`. */
function refused(ran: Ran): boolean {
  if (ran.error !== undefined) return (ran.error as NodeJS.ErrnoException).code === 'UNKNOWN';
  return /\bspawn UNKNOWN$/.test(startError(ran) ?? '');
}

/** Where Windows keeps Smart App Control's state: 1 on, 2 evaluation (it watches and stops nothing), 0 off. An older
 * Windows has no such value. */
const STATE = ['HKLM\\SYSTEM\\CurrentControlSet\\Control\\CI\\Policy', '/v', 'VerifiedAndReputablePolicyState'];

/** Whether Smart App Control is on, as reg.exe reads it; anything reg.exe does not print is not on. */
export function smartAppControlOn(env: Readonly<Record<string, string | undefined>>, run: ToolRun = runTool): boolean {
  const { status, stdout } = run(system32(env, 'reg.exe'), ['query', ...STATE], { ...env });
  return status === 0 && /^\s*VerifiedAndReputablePolicyState\s+REG_DWORD\s+0x0*1\s*$/m.test(stdout);
}

/** How a tool answered `--version`: it ran; it is not here; Smart App Control blocks it; or it is here and did not
 * start, with what was said. */
export type Start =
  { is: 'running'; printed: string } | { is: 'absent' } | { is: 'blocked' } | { is: 'stopped'; said: string };

/** What a run that did not work said, on one line: the system's error, else what it printed, else how it ended. */
function saidOf(ran: Ran): string {
  const printed = `${ran.stderr ?? ''}\n${ran.stdout ?? ''}`.replace(/\s+/g, ' ').trim();
  const ended = ran.signal ? `it was stopped by ${ran.signal}` : `it ended with ${ran.status}`;
  return (ran.error?.message ?? (printed || ended)).slice(0, 300);
}

/** Reads a tool's answer. "Blocked" is said only when both are true: Windows refused to start it, and Smart App Control
 * (`controlOn`, asked only then) is on. */
export function startOf(ran: Ran, controlOn: () => boolean): Start {
  if (ran.error === undefined && ran.status === 0) return { is: 'running', printed: ran.stdout ?? '' };
  if ((ran.error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT') return { is: 'absent' };
  if (refused(ran) && controlOn()) return { is: 'blocked' };
  return { is: 'stopped', said: saidOf(ran) };
}

/** The line the installer says when its own pnpm is there and did not answer `--version`, before it takes the one on
 * the computer: what it ran, and why that did not start (its start error, else what it said). */
export function ownPnpmLine({ file, prefix }: Tool, ran: Ran): string {
  const why = (startError(ran) ?? saidOf(ran)).slice(0, 300).replace(/\.$/, '');
  return `its own pnpm did not run (${[file, ...prefix, '--version'].join(' ')}): ${why}. It uses the pnpm of this computer instead.`;
}

const at = (name: string, { file, prefix }: Tool): string => {
  const path = prefix[0] ?? file;
  return path === name ? '' : ` (${path})`;
};

/** How a tool is put on this computer again. `pnpm` is the version of pnpm Tabrika uses, a script Node runs. */
function again(name: string, windows: boolean, pnpm: string): string {
  if (name === 'pnpm') return npmLine(windows, `install --global pnpm@${pnpm}`);
  if (name === 'git') return windows ? 'Git for Windows, from https://git-scm.com/download/win' : 'brew reinstall git';
  return windows
    ? npmLine(windows, 'install --global agent-browser@latest')
    : 'brew reinstall agent-browser (or: npm install -g agent-browser@latest)';
}

/** The line for a tool that is on the computer and did not start: what it said, never that it is missing, and how to
 * install it again. */
export function stoppedLine(name: string, tool: Tool, said: string, windows: boolean, pnpm = '10'): string {
  return `${name} is installed${at(name, tool)} and did not start: ${said.replace(/\.$/, '')}. Install it again: ${again(name, windows, pnpm)}`;
}

/** A tool the installer runs, and how it answered. */
export interface Checked {
  name: string;
  tool: Tool | undefined;
  start: Start;
}

const tooOld = (printed: string): boolean => {
  const version = /(\d+\.\d+\.\d+)/.exec(printed)?.[1];
  return version !== undefined && !atLeast(version, AGENT_BROWSER_MIN);
};

/** How the tools that are not here are put on this computer, one entry for each installer that brings them. */
function missingText(missing: readonly string[], windows: boolean, pnpm: string): string[] {
  if (!windows)
    return [
      `Install ${missing.join(' and ')}: this line does it.\n  brew install ${missing.join(' ')}\nNo Homebrew? Get it at https://brew.sh first.`,
    ];
  const lines: string[] = [];
  if (missing.includes('git'))
    lines.push('Install Git for Windows: download it from https://git-scm.com/download/win and run it.');
  const fromNpm = missing.filter((name) => name !== 'git').map((name) => (name === 'pnpm' ? `pnpm@${pnpm}` : name));
  if (fromNpm.length > 0)
    lines.push(
      `Install ${fromNpm.join(' and ')}: this line does it.\n  ${npmLine(windows, `install --global ${fromNpm.join(' ')}`)}`,
    );
  return lines;
}

/**
 * Why the install stops at this computer's tools: each reason with what to do, all of them at once, or none when it
 * goes on. What is not here, or is an agent-browser too old, is named with the line that installs it; a tool that is
 * here and does not start is said as that. An agent-browser Smart App Control blocks stops nothing: the browser still
 * works for an agent on another computer, and `tabrika install` says so at its end. On a Mac a git that does not answer
 * is Apple's stand-in for one that is not installed. `pnpm` is the version of pnpm this package uses.
 */
export function toolsProblems(windows: boolean, tools: readonly Checked[], pnpm: string): string[] {
  const missing = tools
    .filter(({ name, start }) => {
      if (start.is === 'running') return name === 'agent-browser' && tooOld(start.printed);
      return start.is === 'absent' || (!windows && name === 'git');
    })
    .map(({ name }) => name);
  const problems = missing.length > 0 ? missingText(missing, windows, pnpm) : [];
  for (const { name, tool = { file: name, prefix: [] }, start } of tools) {
    if (missing.includes(name)) continue;
    if (start.is === 'stopped') problems.push(stoppedLine(name, tool, start.said, windows, pnpm));
    if (start.is === 'blocked' && name !== 'agent-browser')
      problems.push(
        `${name} is installed${at(name, tool)}, and Windows' Smart App Control blocks it: ${
          name === 'git'
            ? `Tabrika is fetched and checked with git.\nInstall ${again(name, windows, pnpm)}, in its place. If Windows blocks that one too, Tabrika cannot be installed on this PC yet.`
            : `Tabrika's packages are installed with it.\nInstall one that Node runs in its place: ${again(name, windows, pnpm)}`
        }`,
      );
  }
  return problems;
}

/** The oldest Node Tabrika runs on. */
const NODE_MIN = 24;

/** The line for a Node too old to run Tabrika (`version` as `process.versions.node` says it); undefined for one that
 * runs it. */
export const nodeProblem = (version: string): string | undefined =>
  Number(version.split('.')[0]) >= NODE_MIN
    ? undefined
    : `Tabrika needs Node ${NODE_MIN} or later, and this is ${version}. Install Node ${NODE_MIN} from https://nodejs.org, then open a new terminal.`;
