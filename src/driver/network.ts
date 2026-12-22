// `network requests` and `network request`: every request the pages the agent acted in made, since the session began, in
// agent-browser 0.45's words (test/driver/golden/a-network.txt). A redirect is a request of its own under the same id,
// as the browser counts it. The requests of a frame of another site, which runs in a process of its own, are listed too:
// agent-browser leaves them out. Headers are as the relay gives them: it holds back the sign-in cookies. What a tab of the
// person's own asks for is kept once a command run there asks for it, and told there alone.
import { flagValue, has, strange } from './args.ts';
import { clipped, clippedHeaders, headersLength } from './caps.ts';
import { Failure, oneLine, printed, refused } from './output.ts';
import type { Call, Command, Output, Tab } from './types.ts';

/** A request, as `--json` gives it. */
export interface Asked {
  requestId: string;
  url: string;
  method: string;
  headers: Record<string, unknown>;
  postData?: string;
  resourceType: string;
  /** When it began, in milliseconds since 1970. */
  timestamp: number;
  /** What it was answered with; none while it waits, or when it failed. */
  status?: number;
  mimeType: string;
  responseHeaders: Record<string, unknown>;
}

/** A request with where its body is read. */
interface Kept {
  asked: Asked;
  tab: Tab;
  session: string;
  /** How many characters of the page's it holds. */
  size: number;
}

/** A response, as far as the log reads it. */
interface Answered {
  status?: number;
  headers?: Record<string, unknown>;
  mimeType?: string;
}

/** The most requests the log holds, and characters of theirs: its oldest go first. */
const MOST = 1000;
const MOST_CHARACTERS = 16 * 1024 * 1024;
/** The most of a request's address or body the log holds. */
const LONGEST = 64 * 1024;
/** The most of a word (a method, a kind of file) it holds. */
const WORD = 256;
/** How long the browser may take to give an answer's body: a dialog may hold the page that got it. */
const BODY_MS = 3000;

/** Whether a command run in `current` is told what a tab's page asked for. */
const toldIn = (current: Tab, { tab }: Kept): boolean => tab.own !== false || tab.targetId === current.targetId;

/** The session's requests. One host serves one agent's session, so the host's one `NetworkLog` is the session's. */
export class NetworkLog {
  private kept: Kept[] = [];
  private size = 0;

  /** Keeps what a tab's page asks for from now on. */
  follow(tab: Tab): void {
    tab.on((method, params, from) => {
      if (method === 'Network.requestWillBeSent') this.asks(tab, params, from);
      else if (method === 'Network.responseReceived') {
        const { requestId, response, type } = params as { requestId?: string; response?: Answered; type?: string };
        const kept = this.last(String(requestId), from);
        if (kept === undefined) return;
        if (type !== undefined) kept.asked.resourceType = type;
        this.answered(kept, response);
      }
    });
  }

  clear(): void {
    this.kept = [];
    this.size = 0;
  }

  /** The requests a command in this tab is told of, those `wanted` takes, oldest first. */
  list(current: Tab, wanted: (asked: Asked) => boolean = () => true): Asked[] {
    return this.kept
      .filter((kept) => toldIn(current, kept))
      .map(({ asked }) => asked)
      .filter(wanted);
  }

  /** The last request under an id, and its answer's body when the browser still has it. */
  async one(current: Tab, requestId: string): Promise<{ asked: Asked; body?: string; base64?: boolean } | undefined> {
    const kept = this.kept.findLast((each) => each.asked.requestId === requestId && toldIn(current, each));
    if (kept === undefined) return undefined;
    const { tab, session, asked } = kept;
    try {
      const read = tab.frames ?? { sendTo: (_: string, ...rest: Parameters<Tab['send']>) => tab.send(...rest) };
      const answer = await read.sendTo(session, 'Network.getResponseBody', { requestId }, BODY_MS);
      const { body, base64Encoded } = answer as { body?: string; base64Encoded?: boolean };
      return { asked, body: body ?? '', ...(base64Encoded === true ? { base64: true } : {}) };
    } catch {
      return { asked }; // no body: it failed, it still waits, or the browser let it go with its page
    }
  }

  private last(requestId: string, session: string): Kept | undefined {
    return this.kept.findLast((kept) => kept.asked.requestId === requestId && kept.session === session);
  }

  private asks(tab: Tab, params: Record<string, unknown>, session: string): void {
    const { requestId, request, type, wallTime, redirectResponse } = params as {
      requestId?: string;
      request?: {
        url?: string;
        urlFragment?: string;
        method?: string;
        headers?: Record<string, unknown>;
        postData?: string;
      };
      type?: string;
      wallTime?: number;
      redirectResponse?: Answered;
    };
    const id = String(requestId);
    const before = redirectResponse === undefined ? undefined : this.last(id, session);
    if (before !== undefined) this.answered(before, { ...redirectResponse, mimeType: '' });
    const postData = request?.postData;
    const kept: Kept = {
      tab,
      session,
      size: 0,
      asked: {
        requestId: id,
        url: clipped(`${request?.url ?? ''}${request?.urlFragment ?? ''}`, LONGEST),
        method: clipped(String(request?.method ?? 'GET'), WORD),
        headers: clippedHeaders(request?.headers),
        ...(postData === undefined ? {} : { postData: clipped(postData, LONGEST) }),
        resourceType: type ?? 'Other',
        timestamp: Math.round((wallTime ?? Date.now() / 1000) * 1000),
        mimeType: '',
        responseHeaders: {},
      },
    };
    this.kept.push(kept);
    this.counted(kept);
  }

  private answered(kept: Kept, response: Answered | undefined): void {
    const { asked } = kept;
    if (response?.status !== undefined) asked.status = response.status;
    asked.mimeType = clipped(response?.mimeType ?? '', WORD);
    asked.responseHeaders = clippedHeaders(response?.headers);
    this.counted(kept);
  }

  /** Counts what a request holds now, and lets the oldest go while there is too much. */
  private counted(kept: Kept): void {
    const { url, postData, headers, responseHeaders } = kept.asked;
    const size = url.length + (postData?.length ?? 0) + headersLength(headers) + headersLength(responseHeaders);
    this.size += size - kept.size;
    kept.size = size;
    while (this.kept.length > MOST || (this.size > MOST_CHARACTERS && this.kept.length > 1)) {
      this.size -= this.kept.shift()?.size ?? 0;
    }
  }
}

/** The requests of this host's session. */
export const NETWORK = new NetworkLog();

/** The words `network` takes. */
const WORDS = ['route', 'unroute', 'requests', 'request', 'har'];
const REQUESTS_USAGE =
  'network requests [--clear] [--filter <pattern>] [--type <types>] [--method <method>] [--status <code>]';

/** What a command says of a flag it does not take, or of one that lacks its value; undefined when neither is so. */
export function refusedFlag(
  call: Call,
  flags: Readonly<Record<string, 'switch' | 'value'>>,
  name: string,
  usage: string,
): Output | undefined {
  const unknown = strange(call, flags);
  if (unknown !== undefined) return refused(`unknown flag '${unknown}' for ${name}`, `Usage: agent-browser ${usage}`);
  const empty = Object.keys(flags).find((flag) => flags[flag] === 'value' && call.flags.get(flag) === '');
  if (empty === undefined) return undefined;
  return refused(`Missing arguments for: ${name} ${empty}`, `Usage: agent-browser ${usage}`);
}

/** Whether a status is the one asked for: `200`, `5xx`, or `400-499`. */
export function statusIs(status: number | undefined, wanted: string): boolean {
  if (status === undefined) return false;
  const range = /^(\d{3})-(\d{3})$/.exec(wanted);
  if (range !== null) return status >= Number(range[1]) && status <= Number(range[2]);
  if (/^\dxx$/i.test(wanted)) return Math.floor(status / 100) === Number(wanted[0]);
  return String(status) === wanted;
}

const REQUESTS_FLAGS = {
  '--clear': 'switch',
  '--filter': 'value',
  '--type': 'value',
  '--method': 'value',
  '--status': 'value',
} as const;

/** `network requests`: a line each, `[id] METHOD address (type) status`. */
export const requestsCommand = (log: NetworkLog = NETWORK): Command => ({
  flags: REQUESTS_FLAGS,
  async run(call, session) {
    const wrong = refusedFlag(call, REQUESTS_FLAGS, 'network requests', REQUESTS_USAGE);
    if (wrong !== undefined) return wrong;
    if (has(call, '--clear')) {
      log.clear();
      return { ...printed('✓ Request log cleared'), data: { cleared: true } };
    }
    const tab = await session.tabs.current();
    await tab.watch?.();
    const [filter, type, method, status] = ['--filter', '--type', '--method', '--status'].map((flag) =>
      flagValue(call, flag),
    );
    const types = type?.split(',').map((each) => each.trim().toLowerCase());
    const requests = log.list(
      tab,
      (asked) =>
        (filter === undefined || asked.url.includes(filter)) &&
        (types === undefined || types.includes(asked.resourceType.toLowerCase())) &&
        (method === undefined || asked.method.toLowerCase() === method.toLowerCase()) &&
        (status === undefined || statusIs(asked.status, status)),
    );
    const lines = requests.map(
      ({ requestId, url, method: how, resourceType, status: code }) =>
        `[${requestId}] ${oneLine(how)} ${oneLine(url)} (${resourceType})${code === undefined ? '' : ` ${code}`}`,
    );
    return { ...printed(...(lines.length === 0 ? ['No requests captured'] : lines)), data: { requests } };
  },
});

/** `network request <id>`: its address; with `--json`, all that is kept of it and its answer's body. */
export const requestCommand = (log: NetworkLog = NETWORK): Command => ({
  async run(call, session) {
    const usage = 'network request <requestId>';
    const wrong = refusedFlag(call, {}, 'network request', usage);
    if (wrong !== undefined) return wrong;
    const [, requestId] = call.words;
    if (requestId === undefined)
      return refused('Missing arguments for: network request', `Usage: agent-browser ${usage}`);
    const tab = await session.tabs.current();
    await tab.watch?.();
    const found = await log.one(tab, requestId);
    if (found === undefined) throw new Failure('Request not found');
    const { asked, body, base64 } = found;
    return {
      ...printed(oneLine(asked.url)),
      data: {
        ...asked,
        ...(body === undefined ? {} : { responseBody: body }),
        ...(base64 ? { base64Encoded: true } : {}),
      },
    };
  },
});

/** `network` with none of its words, or one it does not know. */
export const NETWORK_WORDS: Command = {
  async run(call) {
    const [word] = call.words;
    if (word === undefined) {
      return refused('Missing arguments for: network', `Usage: agent-browser network <${WORDS.join('|')}> [args...]`);
    }
    return refused(`Unknown subcommand: ${word}`, `Valid options: ${WORDS.join(', ')}`);
  },
};
