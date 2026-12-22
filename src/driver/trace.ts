// `trace start|stop [path]` and `profiler start|stop [path]`: what the browser did in between, as the DevTools trace
// its Performance panel opens, in agent-browser 0.45's words (test/driver/golden/b-trace.txt). One runs at a time, as
// the browser records one; it is kept with the connection that started it. The browser records itself as a whole, so a
// trace names its other tabs: the relay lets no paired agent take one, and its refusal is said as it stands. With no
// path the file goes where agent-browser puts its own; wherever it goes, it is for the person alone to read. One that
// could not be written there is kept, for `stop` to write elsewhere.
import { flagValue, has, strange } from './args.ts';
import { defaultFile, fileError, save, streamed } from './files.ts';
import { Failure, printed, refused } from './output.ts';
import type { Command, Output, Session, Tab, Wire } from './types.ts';

type Kind = 'trace' | 'profiler';

/** What the browser recorded: the file's text, and how many events it holds. */
interface Taken {
  text: Buffer;
  events: number;
}

/** What each agent's connection records now and the tab it was started in; once it ended, what it holds until a file
 * does. */
const running = new WeakMap<Wire, { kind: Kind; tab: Tab; taken?: Taken }>();

/** How long the browser may take to start, and to hand over what it recorded. The tab it was started in may be another
 * than the current one by then, and held by a dialog: nothing waits on it for good. */
const START_MS = 30_000;
const END_MS = 60_000;
/** How long the browser may take to hand it over when the agent only goes to another tab. */
const LEAVE_MS = 10_000;

/** What a profile records when it is told nothing: what the Performance panel shows. */
export const PROFILE_CATEGORIES: readonly string[] = [
  'devtools.timeline',
  'disabled-by-default-devtools.timeline',
  'disabled-by-default-devtools.timeline.frame',
  'disabled-by-default-devtools.timeline.stack',
  'v8.execute',
  'disabled-by-default-v8.cpu_profiler',
  'blink',
  'blink.user_timing',
  'loading',
  'latencyInfo',
  'toplevel',
  'benchmark',
];

const CATEGORIES = { '--categories': 'value' } as const;
const BUSY = { trace: 'Tracing already active', profiler: 'Profiling/tracing already active' } as const;
const NONE = { trace: 'No tracing in progress', profiler: 'No profiling in progress' } as const;
const START_USAGE = { trace: 'trace start', profiler: 'profiler start [--categories <list>]' } as const;
const STOP_USAGE = { trace: 'trace stop <path>', profiler: 'profiler stop <path>' } as const;

async function start(kind: Kind, session: Session, categories: readonly string[] | undefined): Promise<Output> {
  const now = running.get(session.wire);
  if (now?.taken !== undefined) {
    throw new Failure(
      `The last ${now.kind === 'trace' ? 'trace' : 'profile'} is in no file yet: ${now.kind} stop <path>`,
    );
  }
  if (now !== undefined) throw new Failure(BUSY[kind]);
  const tab = await session.tabs.current();
  const traceConfig = {
    recordMode: 'recordContinuously',
    ...(categories === undefined ? {} : { includedCategories: categories }),
  };
  await tab.send('Tracing.start', { transferMode: 'ReturnAsStream', traceConfig }, START_MS);
  running.set(session.wire, { kind, tab });
  return { ...printed(kind === 'trace' ? '✓ Recording started' : '✓ Profiling started'), data: { started: true } };
}

/** Ends what runs, and gives the file's text and how many events it holds. */
async function ended(wire: Wire, tab: Tab, ms = END_MS): Promise<Taken> {
  const complete = wire.next('Tracing.tracingComplete', tab.sessionId, ms);
  await tab.send('Tracing.end', {}, ms);
  const { stream } = ((await complete) ?? {}) as { stream?: string };
  if (stream === undefined) throw new Failure(`The browser gave no trace in ${ms / 1000} s`);
  const text = await streamed(tab, stream);
  let events = 0;
  try {
    const { traceEvents } = JSON.parse(text.toString('utf8')) as { traceEvents?: unknown[] };
    events = traceEvents?.length ?? 0;
  } catch {
    // the file is written as the browser gave it, whatever it is
  }
  return { text, events };
}

/** Ends what was started in a tab the agent leaves, as the browser records for that tab's session, and keeps it for
 * `stop` to write; gives the line that says so. */
export async function traceEnded(wire: Wire, tab: Tab): Promise<string | undefined> {
  const now = running.get(wire);
  if (now?.tab !== tab || now.taken !== undefined) return undefined;
  const what = now.kind === 'trace' ? 'trace' : 'profile';
  running.delete(wire);
  try {
    running.set(wire, { ...now, taken: await ended(wire, tab, LEAVE_MS) });
    return `⚠ The ${what} ended with the tab it was started in: ${now.kind} stop <path> writes it`;
  } catch (error) {
    return `⚠ The ${what} was lost with the tab it was started in: ${(error as Error).message}`;
  }
}

async function stop(kind: Kind, session: Session, cwd: string, path: string | undefined): Promise<Output> {
  const now = running.get(session.wire);
  if (now?.kind !== kind) throw new Failure(NONE[kind]);
  let { taken } = now;
  if (taken === undefined) {
    // whatever comes of it, the browser is not taken as recording after
    running.delete(session.wire);
    taken = await ended(session.wire, now.tab);
    running.set(session.wire, { ...now, taken });
  }
  const { text, events } = taken;
  const said =
    path ?? (kind === 'trace' ? defaultFile('traces', 'trace', 'json') : defaultFile('profiles', 'profile', 'json'));
  try {
    // it holds the addresses of the browser's other tabs, whatever is in them
    await save(said, text, { cwd, own: path === undefined, secret: true });
  } catch (error) {
    throw new Failure(`Failed to write ${kind === 'trace' ? 'trace' : 'profile'} to ${said}: ${fileError(error)}`);
  }
  running.delete(session.wire);
  return {
    ...printed(kind === 'trace' ? `✓ Trace saved to ${said}` : `✓ Profile saved to ${said} (${events} events)`),
    data: { path: said, eventCount: events },
  };
}

/** `trace` or `profiler`. A flag its word does not take is refused with that word's usage. */
const recording = (kind: Kind): Command => ({
  ...(kind === 'profiler' ? { flags: CATEGORIES } : {}),
  async run(call, session) {
    const [word, path] = call.words;
    if (word === undefined) {
      const usage = kind === 'trace' ? 'trace <start|stop> [path]' : 'profiler <start|stop> [options]';
      return refused(`Missing arguments for: ${kind}`, `Usage: agent-browser ${usage}`);
    }
    if (word !== 'start' && word !== 'stop') {
      return refused(`Unknown subcommand: ${word}`, 'Valid options: start, stop');
    }
    const usage = (word === 'start' ? START_USAGE : STOP_USAGE)[kind];
    const unknown = strange(call, kind === 'profiler' && word === 'start' ? CATEGORIES : {});
    if (unknown !== undefined) {
      return refused(`unknown flag '${unknown}' for ${kind} ${word}`, `Usage: agent-browser ${usage}`);
    }
    if (word === 'stop') return stop(kind, session, call.cwd, path);
    if (kind === 'trace') return start(kind, session, undefined);
    const given = flagValue(call, '--categories');
    if (has(call, '--categories') && !given) {
      return refused('Missing arguments for: profiler start --categories', `Usage: agent-browser ${usage}`);
    }
    const categories = given?.split(',').map((each) => each.trim());
    return start(kind, session, categories?.filter((each) => each !== '') ?? PROFILE_CATEGORIES);
  },
});

export const TRACE_COMMANDS: Readonly<Record<string, Command>> = {
  trace: recording('trace'),
  profiler: recording('profiler'),
};
