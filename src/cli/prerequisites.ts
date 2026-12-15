// What a Mac needs before Tabrika works, said in words a person or an agent can act on: agent-browser, the CLI every
// command runs, and the folder the `tabrika` command is linked into on the PATH.
import { delimiter, join } from 'node:path';

/** The oldest agent-browser whose commands the relay's allow list was built from (src/relay/policy.ts). */
export const AGENT_BROWSER_MIN = '0.45.0';

export const INSTALL_AGENT_BROWSER = 'brew install agent-browser (or: npm install -g agent-browser)';

const parts = (version: string) => version.split('.').map((part) => Number.parseInt(part, 10) || 0);

/** Whether `version` is at least `min`, both `major.minor.patch`. */
export function atLeast(version: string, min: string): boolean {
  const [a, b] = [parts(version), parts(min)];
  for (let index = 0; index < 3; index += 1) {
    if ((a[index] ?? 0) !== (b[index] ?? 0)) return (a[index] ?? 0) > (b[index] ?? 0);
  }
  return true;
}

/** What is wrong with the agent-browser found, from what `agent-browser --version` printed (undefined: none ran). */
export function agentBrowserProblem(printed: string | undefined): string | undefined {
  if (printed === undefined) return `agent-browser is not installed: ${INSTALL_AGENT_BROWSER}`;
  const version = /(\d+\.\d+\.\d+)/.exec(printed)?.[1];
  if (version === undefined) return undefined;
  if (!atLeast(version, AGENT_BROWSER_MIN)) {
    return `agent-browser ${version} is older than ${AGENT_BROWSER_MIN}, which Tabrika needs: brew upgrade agent-browser (or: npm install -g agent-browser@latest)`;
  }
  return undefined;
}

/** The line to give when the folder of the `tabrika` command is not on the PATH, else undefined. */
export function pathAdvice(path: string, home: string): string | undefined {
  const bin = join(home, '.local/bin');
  if (path.split(delimiter).some((entry) => entry.replace(/\/+$/, '') === bin)) return undefined;
  return (
    `The tabrika command is in ${bin}, which is not on your PATH: add it with\n` +
    `  echo 'export PATH="$HOME/.local/bin:$PATH"' >> ~/.zprofile\n` +
    `then open a new terminal (or start new agent sessions). Until then, run ${join(bin, 'tabrika')}.`
  );
}
