// `console` and `errors`: what the pages the agent acted in logged, and the errors they let go, since the session
// began, in agent-browser 0.45's words (test/driver/golden/a-console.txt). One log for all the agent's tabs, frames of
// another site and workers included; a page left keeps its lines, until `--clear`. What a tab of the person's own logs is
// kept once a command run there asks for it, and told there alone. A page's text is given as it wrote
// it, on as many lines, without the characters that would act in what the agent reads.
import { has } from './args.ts';
import { clipped } from './caps.ts';
import { oneLine, printed } from './output.ts';
import type { Command, Tab } from './types.ts';

/** A value the page logged, as the browser describes it. */
export interface Logged {
  type?: string;
  subtype?: string;
  value?: unknown;
  unserializableValue?: string;
  description?: string;
  preview?: {
    description?: string;
    subtype?: string;
    overflow?: boolean;
    /** A map's or a set's members, which its name counts (`Map(1)`). */
    entries?: unknown[];
    properties?: { name: string; type?: string; subtype?: string; value?: string }[];
  };
}

/** One line of the console. */
export interface Message {
  type: string;
  text: string;
  args: unknown[];
}

/** One error a page let go. */
export interface PageFault {
  text: string;
  /** The script's address, which agent-browser never gives; null for one with none (`eval`). */
  url: string | null;
  line: number;
  column: number;
}

/** The most the log holds: its oldest lines go first. */
const MOST = 1000;
const MOST_CHARACTERS = 8 * 1024 * 1024;
/** The most one message holds, and its values. */
const LONGEST = 64 * 1024;

/** A page's text on its own lines, without the characters that would act; its tabs stay. */
export const pageText = (text: string): string =>
  text
    .split(/\r\n|\n/)
    .map((line) => line.split('\t').map(oneLine).join('\t'))
    .join('\n');

/** A value inside a logged object: a text in quotes, anything else as the browser shortens it. */
const inner = ({ type, value = '' }: { type?: string; value?: string }): string =>
  type === 'string' ? JSON.stringify(value) : value;

/** A logged value as text: a text as it is, an object or a list by its first members (`{three: 3}`, `[4, "five"]`),
 * another by its name. */
export function loggedText(logged: Logged): string {
  const { type, subtype, value, unserializableValue, description, preview } = logged;
  if (type === 'undefined') return 'undefined';
  if (type === 'string') return String(value ?? '');
  if (subtype === 'null') return 'null';
  if (unserializableValue !== undefined) return unserializableValue;
  if (type === 'object' && preview !== undefined && preview.entries === undefined && subtype !== 'error') {
    const members = preview.properties ?? [];
    const rest = preview.overflow === true ? [members.length === 0 ? '...' : ', ...'] : [];
    if (subtype === 'array') return `[${members.map(inner).join(', ')}${rest.join('')}]`;
    return `{${members.map((member) => `${member.name}: ${inner(member)}`).join(', ')}${rest.join('')}}`;
  }
  if (type === 'object' || type === 'function' || type === 'symbol') return description ?? type;
  return description ?? String(value);
}

/** What the browser says of an exception, as an error's text: its own description with its stack, else `Uncaught`. */
interface Thrown {
  exceptionDetails?: {
    text?: string;
    url?: string;
    lineNumber?: number;
    columnNumber?: number;
    exception?: { description?: string };
  };
}

/** A line or an error with the tab of the person's it came from, if it came from one: it is told in that tab alone. */
interface From<T> {
  what: T;
  tab: string | undefined;
}

/** Those of the agent's own tabs, and of the tab the command runs in. */
const told = <T>(all: readonly From<T>[], current: Tab): T[] =>
  all.filter(({ tab }) => tab === undefined || tab === current.targetId).map(({ what }) => what);

const theirs = (tab: Tab): string | undefined => (tab.own === false ? tab.targetId : undefined);

/** The session's log. One host serves one agent's session, so the host's one `PageLog` is the session's. */
export class PageLog {
  private said: From<Message>[] = [];
  private threw: From<PageFault>[] = [];
  private size = 0;
  /** When each tab last logged, by target id: the browser tells a page's past lines again to a tab attached anew. */
  private readonly last = new Map<string, number>();

  /** What was logged, as a command in this tab is told it. */
  messages(current: Tab): Message[] {
    return told(this.said, current);
  }

  faults(current: Tab): PageFault[] {
    return told(this.threw, current);
  }

  /** Keeps what a tab's page logs from now on. */
  follow(tab: Tab): void {
    const before = this.last.get(tab.targetId) ?? 0;
    tab.on((method, params) => {
      if (method !== 'Runtime.consoleAPICalled' && method !== 'Runtime.exceptionThrown') return;
      const at = Number(params.timestamp ?? 0);
      if (at !== 0 && at <= before) return;
      this.last.set(tab.targetId, Math.max(at, this.last.get(tab.targetId) ?? 0));
      if (method === 'Runtime.exceptionThrown') this.fault(params as Thrown, theirs(tab));
      else this.message(params, theirs(tab));
    });
  }

  clearMessages(): void {
    this.said = [];
    this.size = 0;
  }

  clearFaults(): void {
    this.threw = [];
  }

  private message(params: Record<string, unknown>, tab: string | undefined): void {
    const { type = 'log', args = [] } = params as { type?: string; args?: Logged[] };
    const whole = args.map(loggedText).join(' ');
    const text =
      whole.length <= LONGEST ? whole : `${clipped(whole, LONGEST)}...[truncated ${whole.length - LONGEST} bytes]`;
    const values = JSON.stringify(args).length <= LONGEST ? args : ['[arguments left out: too large]'];
    this.said.push({ what: { type, text, args: values }, tab });
    this.size += text.length;
    while (this.said.length > MOST || (this.size > MOST_CHARACTERS && this.said.length > 1)) {
      this.size -= this.said.shift()?.what.text.length ?? 0;
    }
  }

  private fault({ exceptionDetails = {} }: Thrown, tab: string | undefined): void {
    const { text, url, lineNumber = 0, columnNumber = 0, exception } = exceptionDetails;
    this.threw.push({
      what: {
        text: clipped(exception?.description ?? text ?? 'Uncaught', LONGEST),
        url: url === undefined || url === '' ? null : clipped(url, LONGEST),
        line: lineNumber,
        column: columnNumber,
      },
      tab,
    });
    if (this.threw.length > MOST) this.threw.shift();
  }
}

/** The log of this host's session. */
export const LOG = new PageLog();

const lines = (text: string): string[] => pageText(text).split('\n');

/** `console [--clear]`: each line as `[type] text`. */
export const consoleCommand = (log: PageLog = LOG): Command => ({
  usage: 'console [--clear]',
  flags: { '--clear': 'switch' },
  async run(call, session) {
    if (has(call, '--clear')) {
      log.clearMessages();
      return { ...printed('✓ Console log cleared'), data: { cleared: true } };
    }
    const tab = await session.tabs.current();
    await tab.watch?.(); // the page's log so far comes as it is followed
    const messages = log.messages(tab);
    return {
      ...printed(...messages.flatMap(({ type, text }) => lines(`[${type}] ${text}`))),
      data: { messages },
    };
  },
});

/** `errors [--clear]`: each error a page let go, with its stack. */
export const errorsCommand = (log: PageLog = LOG): Command => ({
  usage: 'errors [--clear]',
  flags: { '--clear': 'switch' },
  async run(call, session) {
    if (has(call, '--clear')) {
      log.clearFaults();
      return { ...printed('✓ Page errors cleared'), data: { cleared: true } };
    }
    const tab = await session.tabs.current();
    await tab.watch?.();
    const errors = log.faults(tab);
    return { ...printed(...errors.flatMap(({ text }) => lines(`✗ ${text}`))), data: { errors } };
  },
});
