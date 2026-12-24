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
  /** What `--json` says of it (json.ts), when the command gives it itself; it never leaves the host as it is. */
  data?: unknown;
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
  // the page's log, its network and its frames (events.ts, network.ts, har.ts, frames.ts)
  'Runtime.enable',
  'Runtime.runIfWaitingForDebugger',
  'Target.setAutoAttach',
  'DOM.getFrameOwner',
  'Browser.getVersion',
  'Network.enable',
  'Network.getResponseBody',
  'Fetch.enable',
  'Fetch.disable',
  'Fetch.continueRequest',
  'Fetch.continueWithAuth',
  'Fetch.fulfillRequest',
  'Fetch.failRequest',
  // what `set` changes (emulation.ts), and the site's cookies (site-data.ts, state.ts)
  'Network.setExtraHTTPHeaders',
  'Network.emulateNetworkConditions',
  'Network.getCookies',
  'Network.setCookies',
  'Network.deleteCookies',
  'Emulation.setDeviceMetricsOverride',
  'Emulation.setTouchEmulationEnabled',
  'Emulation.setUserAgentOverride',
  'Emulation.setEmulatedMedia',
  'Emulation.setGeolocationOverride',
  // a page's files (pdf.ts, trace.ts) and the ones a form takes (more-input.ts)
  'Page.printToPDF',
  'IO.read',
  'IO.close',
  'Tracing.start',
  'Tracing.end',
  'DOM.setFileInputFiles',
  // a finger on the page (more-input.ts), the page's own tools (webmcp.ts), its first scripts (init-scripts.ts), and a
  // background tab at its own pace (tabs.ts)
  'Input.dispatchTouchEvent',
  'WebMCP.enable',
  'WebMCP.disable',
  'WebMCP.invokeTool',
  'WebMCP.cancelInvocation',
  'Page.addScriptToEvaluateOnNewDocument',
  'Page.removeScriptToEvaluateOnNewDocument',
  'Emulation.setFocusEmulationEnabled',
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
  /** The page answered nothing since the driver attached to it: a dialog that was open before, whose words the browser
   * tells to no one who comes later and whose answer it takes from none of them. */
  earlier?: true;
}

/** Where a script of a frame runs: the session its process answers in, and the frame's main JavaScript world there. */
export interface FramePlace {
  readonly frameId: string;
  readonly sessionId: string;
  readonly contextId: number;
}

/** A frame of the page as the browser gives it now, with the session of the process it runs in. */
export interface FrameNow {
  readonly id: string;
  readonly parentId: string | undefined;
  readonly loaderId: string;
  readonly name: string;
  readonly url: string;
  /** The site of its document as the browser has it: none a script of the page can change, nor one in a sandbox. */
  readonly origin: string;
  readonly sessionId: string;
}

/** The frames of a tab's page (page-frames.ts). A frame of another site runs in a process of its own, which answers
 * in a session of its own. */
export interface Frames {
  /** The frame the commands act in (`frame <selector>`), by its id; undefined for the page itself. */
  chosen: string | undefined;
  /** Sends a method to one of the page's sessions. */
  sendTo(sessionId: string, method: Method, params?: Record<string, unknown>, timeoutMs?: number): Promise<CdpResult>;
  /** The session a remote object lives in, when it is not the tab's own. */
  homeOf(objectId: unknown): string | undefined;
  /** Where a frame's scripts run; undefined when the page has no such frame, or the driver may not reach it. */
  place(frameId: string): Promise<FramePlace | undefined>;
  /** The page's frames now, by id, the main one first. */
  now(): Promise<Map<string, FrameNow>>;
  /** The page's sessions: the tab's own first, then those of its frames and workers that have one. */
  sessions(): string[];
  /** The frame at the root of a session of the page's; undefined for the tab's own session. */
  rootOf(sessionId: string): string | undefined;
}

/** One of the agent's tabs, attached: the session commands run in. */
export interface Tab {
  readonly targetId: string;
  readonly sessionId: string;
  /** `t1`, `t2`…: kept for the tab's life, never given to another. */
  readonly label: string;
  /** The dialog the page waits on, if any. */
  readonly dialog: Dialog | undefined;
  /** False for a tab of the person's that the agent sees too (`TABRIKA_TABS=all`): what is set, routed or recorded for
   * the agent's own tabs never holds there, and what a command run in it changes holds there alone. */
  readonly own?: boolean;
  /** Has the driver follow the page's log, its requests and its frames, once. The agent's own tab is followed before a
   * command runs in it; one of the person's only when a command run in it asks for them. */
  watch?(): Promise<void>;
  /** The page's frames; a tab without them (a test's own) is its main frame alone. */
  readonly frames?: Frames;
  /** Sends a method to this tab; one that names a remote object goes to the session that gave the object. */
  send(method: Method, params?: Record<string, unknown>, timeoutMs?: number): Promise<CdpResult>;
  /** Waits, up to `ms`, for the pictures of the page the browser still takes, or for a dialog that holds the page. */
  drawn?(ms: number): Promise<void>;
  /** Hears this tab's events, and those of its frames and workers with a session of their own, until the returned
   * function is called; `from` is the session an event came from. */
  on(listener: (method: string, params: Record<string, unknown>, from: string) => void): () => void;
  /** Runs JavaScript in the page, or in the frame `at` says, and gives its value (`returnByValue`, promises awaited);
   * throws `PageError` with the page's exception, and `DialogOpen` when a dialog opens and holds the page instead. */
  evaluate(expression: string, timeoutMs?: number, at?: FramePlace): Promise<unknown>;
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
  /** Whether a word that starts with a dash and is no flag of its own is one of its words, as agent-browser takes it
   * for the commands that take a text or a file's name: `fill @e5 "- item"`, `keydown -`. */
  readonly dashWords?: boolean;
  /** Whether it runs while a dialog holds the page (`dialog`, `tab`, `close`…): any other is refused then. */
  readonly whileDialog?: boolean;
  /** Whether it takes the tab away from the page it shows: it runs too when a dialog of before holds that page
   * (`Dialog.earlier`), which nothing else here ends. */
  readonly leavesPage?: boolean;
  run(call: Call, session: Session): Promise<Output>;
}
