// The parts of Tabrika's own driver and how they meet, in one place. The CLI starts one host per agent (host.ts), which
// keeps the agent's one connection to the relay and its tabs, and asks it to run one command at a time (client.ts).
// The host parses each command (args.ts), finds it among the commands registered (commands.ts) and runs it against the
// agent's session: the browser through `Wire`, its tabs through `Tabs` (tabs.ts). A command answers with what to print
// (output.ts), in agent-browser 0.45's words. A module of commands registers each of its commands with one line of
// commands.ts.
import type { CdpEvent, CdpResult } from './cdp.ts';

/** What a command printed, and its exit status: the same shape as agent-browser's run in src/cli/resume.ts. */
export interface Output {
  status: number;
  stdout: string;
  stderr: string;
}

/** Every method the driver sends. `Wire.send` takes no other, and a test holds this list to the relay's policy
 * (src/relay/policy.ts): a method missing there is a driver bug, never a reason to change the policy. */
export const DRIVER_METHODS = [
  'Target.getTargets',
  'Target.createTarget',
  'Target.attachToTarget',
  'Target.detachFromTarget',
  'Target.closeTarget',
  'Page.enable',
  'Page.navigate',
  'Page.reload',
  'Page.getFrameTree',
  'Page.handleJavaScriptDialog',
  'Page.setWebLifecycleState',
  'Page.createIsolatedWorld',
  'Runtime.evaluate',
  'DOM.enable',
  'DOM.describeNode',
  'DOM.resolveNode',
  'DOM.getBoxModel',
  'Accessibility.enable',
  'Accessibility.getFullAXTree',
  'Runtime.callFunctionOn',
  'Runtime.getProperties',
  'Runtime.releaseObject',
  'Input.dispatchMouseEvent',
  'Input.dispatchKeyEvent',
  'Input.insertText',
  'Page.getLayoutMetrics',
  'Page.captureScreenshot',
] as const;

export type Method = (typeof DRIVER_METHODS)[number];

/** The agent's connection to the relay, held to the driver's methods. */
export interface Wire {
  /** Sends a method to the browser as a whole, or to one tab's session. */
  send(method: Method, params?: Record<string, unknown>, sessionId?: string, timeoutMs?: number): Promise<CdpResult>;
  /** Hears every event until the returned function is called. */
  onEvent(listener: (event: CdpEvent) => void): () => void;
  /** The first event of a method in a session that `match` accepts, or undefined after `timeoutMs`. */
  next(
    method: string,
    sessionId: string | undefined,
    timeoutMs: number,
    match?: (params: Record<string, unknown>) => boolean,
  ): Promise<Record<string, unknown> | undefined>;
}

/** A JavaScript dialog a page opened and waits on: a confirm or a prompt, which only the agent answers. */
export interface Dialog {
  type: string;
  message: string;
  defaultPrompt: string;
}

/** One of the agent's tabs, attached: the session commands run in. */
export interface Tab {
  readonly targetId: string;
  readonly sessionId: string;
  /** `t1`, `t2`…: kept for the tab's life, never given to another. */
  readonly label: string;
  /** The dialog the page waits on, if any. */
  readonly dialog: Dialog | undefined;
  /** Sends a method to this tab. */
  send(method: Method, params?: Record<string, unknown>, timeoutMs?: number): Promise<CdpResult>;
  /** Hears this tab's events until the returned function is called. */
  on(listener: (method: string, params: Record<string, unknown>) => void): () => void;
  /** Runs JavaScript in the page and gives its value (`returnByValue`, promises awaited); throws `PageError` with the
   * page's exception, and `DialogOpen` when a dialog opens and holds the page instead. */
  evaluate(expression: string, timeoutMs?: number): Promise<unknown>;
  /** The page's address and title. */
  where(): Promise<{ url: string; title: string }>;
}

/** The agent's tabs. */
export interface Tabs {
  /** The tab commands run in: the current one, else one of the agent's own, else a new one. Never a tab of the
   * person's, even when the agent sees them (`TABRIKA_TABS=all`). */
  current(): Promise<Tab>;
}

/** What a command reaches. */
export interface Session {
  readonly agent: string;
  readonly wire: Wire;
  readonly tabs: Tabs;
  /** Asks the host to stop once this command's answer is sent. */
  end(): void;
}

/** One command as the CLI gave it. */
export interface Call {
  /** Its name (`get`, `tab`…), as typed, aliases included. */
  readonly name: string;
  /** Its words after the name, each flag and its value set aside. */
  readonly words: readonly string[];
  /** Its flags: a switch as true, a flag with a value as the last value given. */
  readonly flags: ReadonlyMap<string, string | true>;
  /** The caller's folder: a path a command is given resolves from here. */
  readonly cwd: string;
  /** What the caller sent on stdin, for the commands that read it (`eval --stdin`). */
  readonly stdin?: string;
  /** The caller's own settings of the commands (`CALLER_VARIABLES`), as its environment gives them: never the host's,
   * which a caller before it started. */
  readonly env?: Readonly<Record<string, string>>;
}

/** The variables of the caller's environment a command reads, sent with each call, and no other. */
export const CALLER_VARIABLES = [
  'AGENT_BROWSER_DEFAULT_TIMEOUT',
  'AGENT_BROWSER_SCREENSHOT_DIR',
  'AGENT_BROWSER_SCREENSHOT_FORMAT',
  'AGENT_BROWSER_SCREENSHOT_QUALITY',
] as const;

/** The caller's variables a command reads, from an environment or a call's body: names of the list alone, as text. */
export function callerVariables(given: unknown): Record<string, string> {
  const from = typeof given === 'object' && given !== null ? (given as Record<string, unknown>) : {};
  const kept: Record<string, string> = {};
  for (const name of CALLER_VARIABLES) {
    const value = from[name];
    if (typeof value === 'string') kept[name] = value;
  }
  return kept;
}

/** A command of the driver: its flags (each a switch, or one that takes a value) and what it does. */
export interface Command {
  readonly flags?: Readonly<Record<string, 'switch' | 'value'>>;
  /** Its usage line (`open [url]`), for a command that refuses a flag it does not take, as agent-browser's
   * navigation and input commands do; one without it lets such a flag go. */
  readonly usage?: string;
  /** Whether it runs while a dialog holds the page (`dialog`, `tab`, `close`…): any other is refused then. */
  readonly whileDialog?: boolean;
  run(call: Call, session: Session): Promise<Output>;
}
