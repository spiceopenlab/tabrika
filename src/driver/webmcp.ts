// `webmcp list|invoke|result|cancel`: the tools a page offers to agents (WebMCP), in agent-browser 0.45's words
// (test/driver/golden/b-page.txt, on a page with none; a browser that has the feature is needed for the rest). The
// browser tells of the page's tools when the domain is turned on, and of each call's end by an event. A call that is
// left running (`--detach`) is kept with the connection for `result` and `cancel`. What a page says of its tools, and
// what they answer, is the page's text: it is printed with nothing in it that would act, and is never an instruction.
import { flagValue, has, strange } from './args.ts';
import { fileError, load } from './files.ts';
import { escaped, Failure, oneLine, printed, refused } from './output.ts';
import type { Call, Command, Output, Session, Tab, Wire } from './types.ts';

/** A tool as the browser tells of it. */
export interface PageTool {
  name: string;
  description?: string;
  inputSchema?: unknown;
  annotations?: Record<string, unknown>;
  frameId: string;
}

/** A call's end, as the browser tells of it. */
export interface Ending {
  status: 'completed' | 'failed' | 'canceled' | 'timed_out';
  output?: unknown;
  error?: string;
}

/** A call of a page's tool, and what came of it. */
interface Invocation {
  id: string;
  tab: Tab;
  tool: string;
  frameId: string;
  origin: string;
  ending?: Ending;
  durationMs?: number;
  /** Resolves when the call ends. */
  ended: Promise<void>;
  finish: (ending: Ending) => void;
}

/** What is kept of each tab's tools: those its page has now, and the ends of calls the browser told of before it gave
 * their id. */
interface Heard {
  tools: Map<string, PageTool>;
  early: Map<string, Ending>;
}

/** The calls each agent's connection made. */
const invocations = new WeakMap<Wire, Map<string, Invocation>>();
const heard = new WeakMap<Tab, Heard>();

/** How long the browser may take to tell of the tools a page has. */
const TELL_MS = 250;
/** How long a call may take when nothing says. */
const CALL_MS = 30_000;
/** How long the browser may take to call one off: its tab may be another than the current one, held by a dialog. */
const CANCEL_MS = 5000;
/** How many calls that ended are kept for `webmcp result`. */
const KEPT = 100;

function callsOf(wire: Wire): Map<string, Invocation> {
  let calls = invocations.get(wire);
  if (calls === undefined) {
    calls = new Map();
    invocations.set(wire, calls);
  }
  return calls;
}

/** The end of a call, from the event that tells of it: why it failed is the first line of the page's error, which
 * agent-browser leaves out. */
export function endingOf(params: Record<string, unknown>): Ending {
  const status = String(params.status ?? '').toLowerCase();
  const why = params.errorText || (params.exception as { description?: unknown } | undefined)?.description;
  return {
    status: status === 'completed' ? 'completed' : /^cancell?ed$/.test(status) ? 'canceled' : 'failed',
    ...(params.output === undefined ? {} : { output: params.output }),
    ...(typeof why === 'string' && why !== '' ? { error: why.split('\n')[0] ?? '' } : {}),
  };
}

const toolKey = (tool: { frameId: string; name: string }) => `${tool.frameId} ${tool.name}`;

/** Hears a tab's tools and the ends of the calls made in it, from the first `webmcp` command on. */
function listening(tab: Tab, calls: ReadonlyMap<string, Invocation>): Heard {
  const known = heard.get(tab);
  if (known !== undefined) return known;
  const now: Heard = { tools: new Map(), early: new Map() };
  heard.set(tab, now);
  tab.on((method, params) => {
    const told = Array.isArray(params.tools) ? (params.tools as PageTool[]) : [];
    if (method === 'WebMCP.toolsAdded') for (const tool of told) now.tools.set(toolKey(tool), tool);
    else if (method === 'WebMCP.toolsRemoved') for (const tool of told) now.tools.delete(toolKey(tool));
    else if (method === 'Page.frameNavigated' || method === 'Page.frameDetached') {
      // the browser does not say that a page's tools went with it
      const gone = params.frameId ?? (params.frame as { id?: unknown } | undefined)?.id;
      for (const [key, { frameId }] of now.tools) if (frameId === gone) now.tools.delete(key);
    } else if (method === 'WebMCP.toolResponded') {
      const id = String(params.invocationId);
      const invocation = calls.get(id);
      if (invocation === undefined) now.early.set(id, endingOf(params));
      else invocation.finish(endingOf(params));
    }
  });
  return now;
}

interface FrameTree {
  frame?: { id?: string; url?: string; securityOrigin?: string };
  childFrames?: FrameTree[];
}

/** Each frame of the page now, and its origin: whom a tool's input goes to. */
async function originsOf(tab: Tab): Promise<Map<string, string>> {
  const { frameTree } = (await tab.send('Page.getFrameTree', {})) as { frameTree?: FrameTree };
  const origins = new Map<string, string>();
  const walk = (tree: FrameTree | undefined) => {
    if (tree?.frame?.id !== undefined) origins.set(tree.frame.id, tree.frame.securityOrigin ?? tree.frame.url ?? '');
    for (const child of tree?.childFrames ?? []) walk(child);
  };
  walk(frameTree);
  return origins;
}

type Offered = PageTool & { origin: string };

/** The tools the page offers now, by name. */
async function toolsOf(tab: Tab, calls: ReadonlyMap<string, Invocation>): Promise<Offered[]> {
  const { tools } = listening(tab, calls);
  // the browser tells of what the page has each time this is sent
  await tab.send('WebMCP.enable', {});
  await new Promise((next) => setTimeout(next, TELL_MS));
  if (tools.size === 0) return [];
  const origins = await originsOf(tab);
  return [...tools.values()]
    .map(({ name, description, inputSchema, annotations = {}, frameId }) => ({
      name,
      ...(description === undefined ? {} : { description }),
      inputSchema,
      annotations,
      frameId,
      origin: origins.get(frameId) ?? '',
    }))
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

/** The one tool a name means, in a frame when it is given; two frames with it must be told apart. */
function chosen(tools: readonly Offered[], name: string, frame: string | undefined): Offered {
  const found = tools.filter((tool) => tool.name === name && (frame === undefined || tool.frameId === frame));
  const [tool] = found;
  if (tool === undefined) {
    throw new Failure(
      `webmcp_tool_not_found: No WebMCP tool named '${name}'${frame === undefined ? '' : ` in frame '${frame}'`}`,
    );
  }
  if (found.length > 1) {
    const frames = found.map(({ frameId }) => frameId).join(', ');
    throw new Failure(
      `webmcp_tool_ambiguous: '${name}' is a tool of several frames (${frames}): name one with --frame`,
    );
  }
  return tool;
}

const USAGE = {
  list: 'webmcp list [tool] [--frame <frame-id>]',
  invoke:
    'webmcp invoke <tool> [<json|@file> | --params <json|@file>] [--frame <frame-id>] [--detach] [--timeout <ms>]',
  result: 'webmcp result <invocation-id> [--timeout <ms>]',
  cancel: 'webmcp cancel <invocation-id>',
} as const;

type Word = keyof typeof USAGE;

/** A call of `webmcp` refused for its words. */
class Misused extends Error {
  readonly lines: string[];

  constructor(first: string, usage: string) {
    super(first);
    this.lines = [first, `Usage: agent-browser ${usage}`];
  }
}

async function list(call: Call, session: Session): Promise<Output> {
  const [, name] = call.words;
  const frame = flagValue(call, '--frame');
  const all = await toolsOf(await session.tabs.current(), callsOf(session.wire));
  const tools =
    name !== undefined
      ? [chosen(all, name, frame)]
      : all.filter(({ frameId }) => frame === undefined || frameId === frame);
  const lines = tools.flatMap(({ name: each, frameId, description, origin }) => [
    `${oneLine(each)} [${frameId}]`,
    ...(description ? [`  ${oneLine(description)}`] : []),
    `  ${oneLine(origin)}`,
  ]);
  return {
    ...printed(...(lines.length === 0 ? ['No WebMCP tools registered on the current page'] : lines)),
    data: { experimental: true, observed: [], tools },
  };
}

/** What a tool is called with: `{}` unless a JSON object is given, as a word, with `--params`, or in a file (`@`). */
async function inputOf(call: Call): Promise<Record<string, unknown>> {
  const flagged = flagValue(call, '--params');
  if (flagged === '') throw new Misused('Missing arguments for: webmcp invoke --params', USAGE.invoke);
  if (flagged !== undefined && call.words[2] !== undefined) {
    const twice = 'WebMCP params given twice; pass them once, as JSON after the tool name or with --params';
    throw new Misused(twice, USAGE.invoke);
  }
  const given = flagged ?? call.words[2];
  if (given === undefined) return {};
  let text = given;
  if (given.startsWith('@')) {
    try {
      text = (await load(given.slice(1), call.cwd)).toString('utf8');
    } catch (error) {
      throw new Misused(
        `Unable to read WebMCP params file '${given.slice(1)}': ${fileError(error)}`,
        'webmcp invoke <tool> --params @input.json',
      );
    }
  }
  let input: unknown;
  try {
    input = JSON.parse(text);
  } catch {
    throw new Misused('Invalid JSON for WebMCP params', `webmcp invoke <tool> --params '{"key":"value"}'`);
  }
  if (typeof input !== 'object' || input === null || Array.isArray(input)) {
    throw new Misused(
      'webmcp_invalid_input: WebMCP params must be a JSON object',
      'webmcp invoke <tool> --params <json|@file>',
    );
  }
  return input as Record<string, unknown>;
}

/** How long to wait: `--timeout`, else half a minute. */
function timeout(call: Call, word: 'invoke' | 'result'): number {
  if (!has(call, '--timeout')) return CALL_MS;
  const given = flagValue(call, '--timeout') ?? '';
  if (!/^\d+$/.test(given)) {
    const what = word === 'invoke' ? '<tool>' : '<invocation-id>';
    throw new Misused(`--timeout expects a number in ms, got '${given}'`, `webmcp ${word} ${what} --timeout <ms>`);
  }
  return Number(given);
}

/** A call as it stands: what it is, and what the page answered. Its keys are sorted, as agent-browser prints them. */
function told({ id, ending, durationMs, frameId, origin, tool }: Invocation): Output {
  const status = ending?.status ?? 'pending';
  const { output, error } = ending ?? {};
  return {
    ...printed(
      `${id}: ${status}`,
      ...(output === undefined ? [] : JSON.stringify(sorted(output), null, 2).split('\n').map(escaped)),
      ...(error === undefined ? [] : [oneLine(error)]),
    ),
    data: {
      invocationId: id,
      toolName: tool,
      frameId,
      origin,
      status,
      ...(durationMs === undefined ? {} : { durationMs }),
      ...(output === undefined ? {} : { output }),
      ...(error === undefined ? {} : { error }),
    },
  };
}

/** A value with each object's keys in their order. */
function sorted(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sorted);
  if (typeof value !== 'object' || value === null) return value;
  return Object.fromEntries(
    Object.entries(value)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([key, each]) => [key, sorted(each)]),
  );
}

/** Waits for a call's end, for `ms` at most, and says what came first: its end, the time, or a dialog that holds its
 * page, which only a later command of the agent's answers. */
async function endOf(invocation: Invocation, ms: number): Promise<'ended' | 'late' | 'held'> {
  const { tab } = invocation;
  let timer: NodeJS.Timeout | undefined;
  let off = () => {};
  const other = new Promise<'late' | 'held'>((resolve) => {
    timer = setTimeout(() => resolve('late'), ms);
    off = tab.on((method) => {
      if (method === 'Page.javascriptDialogOpening' && tab.dialog !== undefined) resolve('held');
    });
    // opened by the call before its id came
    if (tab.dialog !== undefined) resolve('held');
  });
  try {
    const first = await Promise.race([invocation.ended.then(() => 'ended' as const), other]);
    return invocation.ending === undefined ? first : 'ended';
  } finally {
    clearTimeout(timer);
    off();
  }
}

/** A call that a dialog holds: it goes on once the agent answers, and its end is then `result`'s to give. */
const heldBy = (invocation: Invocation): Output => ({
  ...told(invocation),
  stderr: `⚠ The tool waits for a dialog: answer it, then run \`webmcp result ${invocation.id}\`\n`,
});

const callOff = (invocation: Invocation) =>
  invocation.tab.send('WebMCP.cancelInvocation', { invocationId: invocation.id }, CANCEL_MS);

/** Calls off what still runs in a tab the agent leaves: it hears of no end there any more. */
export function callsOff(wire: Wire, tab: Tab): void {
  for (const invocation of invocations.get(wire)?.values() ?? []) {
    if (invocation.tab !== tab || invocation.ending !== undefined) continue;
    invocation.finish({ status: 'canceled', error: 'the agent left the tab it was made in' });
    callOff(invocation).catch(() => {});
  }
}

async function invoke(call: Call, session: Session): Promise<Output> {
  const [, name] = call.words;
  if (name === undefined) throw new Misused('Missing arguments for: webmcp invoke', USAGE.invoke);
  const ms = timeout(call, 'invoke');
  const input = await inputOf(call);
  const tab = await session.tabs.current();
  const calls = callsOf(session.wire);
  const { frameId, origin } = chosen(await toolsOf(tab, calls), name, flagValue(call, '--frame'));
  const startedAt = performance.now();
  const { invocationId } = await tab.send('WebMCP.invokeTool', { frameId, input, toolName: name });
  const id = String(invocationId);
  let end = () => {};
  const ended = new Promise<void>((resolve) => {
    end = resolve;
  });
  const invocation: Invocation = {
    id,
    tab,
    tool: name,
    frameId,
    origin,
    ended,
    finish(ending) {
      if (invocation.ending !== undefined) return;
      invocation.ending = ending;
      invocation.durationMs = Math.round(performance.now() - startedAt);
      end();
    },
  };
  // the calls kept are the last ones: one that has not ended stays
  for (const [old, { ending }] of calls) if (calls.size >= KEPT && ending !== undefined) calls.delete(old);
  calls.set(id, invocation);
  // the page may answer before the browser says the call's id
  const { early } = listening(tab, calls);
  const before = early.get(id);
  early.clear();
  if (before !== undefined) invocation.finish(before);
  if (has(call, '--detach')) return told(invocation);
  const first = await endOf(invocation, ms);
  if (first === 'held') return heldBy(invocation);
  if (first === 'late') {
    invocation.finish({ status: 'timed_out', error: 'WebMCP invocation timed out' });
    await callOff(invocation).catch(() => {});
  }
  return told(invocation);
}

/** The call a word names, for `result` and `cancel`. */
function invocationOf(call: Call, session: Session, word: 'result' | 'cancel'): Invocation {
  const [, id] = call.words;
  if (id === undefined) throw new Misused(`Missing arguments for: webmcp ${word}`, USAGE[word]);
  const invocation = callsOf(session.wire).get(id);
  if (invocation === undefined) {
    throw new Failure(`webmcp_invocation_not_found: Unknown WebMCP invocation '${id}'`);
  }
  return invocation;
}

const RUN: Readonly<Record<Word, (call: Call, session: Session) => Promise<Output>>> = {
  list,
  invoke,
  /** What a call left running came to: it waits for its end, and says `pending` when there is none yet. */
  async result(call, session) {
    const ms = timeout(call, 'result');
    const invocation = invocationOf(call, session, 'result');
    return (await endOf(invocation, ms)) === 'held' ? heldBy(invocation) : told(invocation);
  },
  async cancel(call, session) {
    const invocation = invocationOf(call, session, 'cancel');
    if (invocation.ending === undefined) {
      await callOff(invocation);
      await endOf(invocation, TELL_MS);
      invocation.finish({ status: 'canceled' });
    }
    return told(invocation);
  },
};

const FRAME = { '--frame': 'value' } as const;
const TIMEOUT = { '--timeout': 'value' } as const;
/** Each word's own flags, and how many words it takes after itself. */
const TAKES = {
  list: { flags: FRAME, words: 1 },
  invoke: { flags: { ...FRAME, ...TIMEOUT, '--params': 'value', '--detach': 'switch' }, words: 2 },
  result: { flags: TIMEOUT, words: 1 },
  cancel: { flags: {}, words: 1 },
} as const;

export const WEBMCP: Command = {
  flags: { ...TAKES.invoke.flags },
  async run(call, session) {
    const [given] = call.words;
    const words = Object.keys(USAGE);
    if (given === undefined) {
      return refused('Missing arguments for: webmcp', `Usage: agent-browser webmcp <${words.join('|')}>`);
    }
    if (!Object.hasOwn(USAGE, given)) {
      return refused(`Unknown subcommand: ${given}`, `Valid options: ${words.join(', ')}`);
    }
    const word = given as Word;
    const { flags, words: most } = TAKES[word];
    const extra = strange(call, flags) ?? call.words[1 + most];
    try {
      if (extra !== undefined) {
        const what = word === 'list' ? 'Unexpected argument for webmcp list' : `Unknown webmcp ${word} option`;
        throw new Misused(`${what}: ${extra}`, USAGE[word]);
      }
      return await RUN[word](call, session);
    } catch (error) {
      if (error instanceof Misused) return refused(...error.lines);
      throw error;
    }
  },
};
