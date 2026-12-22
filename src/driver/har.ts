// `network har start` and `network har stop [path]`: a recording of the requests the agent's pages make, with their
// answers, written as a HAR 1.2 file, in agent-browser 0.45's words and shape (test/driver/e2e-events.test.ts). It holds
// the requests of all the agent's own tabs, or of the one tab of the person's it was started in. The file holds what the
// pages were sent, so only the person may read it (files.ts, `writeSecret`). A path is taken from the caller's folder and
// its file replaced, as agent-browser does; with none it goes where agent-browser puts its own, `~/.agent-browser/tmp/har`.
import { mkdir, realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname } from 'node:path';
import { VERSION } from '../version/version.ts';
import { flagValue } from './args.ts';
import { clipped, clippedHeaders, headersLength } from './caps.ts';
import { defaultFile, fileError, pathFrom, writeSecret } from './files.ts';
import { FOLLOWED, type Followed } from './followed.ts';
import { sorted } from './json.ts';
import { refusedFlag } from './network.ts';
import { Failure, printed, refused } from './output.ts';
import type { Command, Tab } from './types.ts';

/** Whose bodies are kept: every answer's, the text ones', or none. */
export type Bodies = 'all' | 'text' | 'none';
const BODIES: readonly string[] = ['all', 'text', 'none'];

/** The browser's own memory of bodies while it records: 10 MB for one, 100 MB in all, as agent-browser sets it. */
const BUFFERS = { maxResourceBufferSize: 10_000_000, maxTotalBufferSize: 100_000_000 };
/** The most requests one recording holds. */
const MOST = 10_000;
/** The most characters one recording holds, addresses, headers and bodies: a body and an answer's headers past it are
 * left out and their request kept, and a request past it is not recorded. As JSON writes some characters as six, the file is still one text. */
const MOST_CHARACTERS = 80_000_000;
/** The most of an address, a body sent, and a word (a method, a status, a kind of file) it holds. */
const ADDRESS = 64 * 1024;
const SENT = 1024 * 1024;
const WORD = 1024;
/** How long `stop` waits for the bodies still on their way. */
const BODIES_MS = 3000;

type Headers = Readonly<Record<string, unknown>>;

/** The browser's times of a request, in milliseconds after `requestTime` (in seconds). */
interface Timing {
  requestTime?: number;
  dnsStart?: number;
  dnsEnd?: number;
  connectStart?: number;
  connectEnd?: number;
  sslStart?: number;
  sslEnd?: number;
  sendStart?: number;
  sendEnd?: number;
  receiveHeadersEnd?: number;
}

interface Response {
  status?: number;
  statusText?: string;
  headers?: Headers;
  mimeType?: string;
  protocol?: string;
  timing?: Timing;
}

/** One request as it is recorded. */
interface Recorded {
  url: string;
  method: string;
  headers: Headers;
  postData: string | undefined;
  type: string;
  /** When it began: in milliseconds since 1970, and on the browser's own clock in seconds. */
  wall: number;
  began: number;
  ended?: number;
  response?: Response;
  /** Why it failed. */
  failed?: string;
  size: number;
  sent: number;
  body?: { text: string; base64: boolean };
}

const pairs = (headers: Headers): { name: string; value: string }[] =>
  Object.entries(headers).map(([name, value]) => ({ name, value: String(value) }));

const headerOf = (headers: Headers, name: string): string | undefined => {
  const found = Object.entries(headers).find(([key]) => key.toLowerCase() === name);
  return found === undefined ? undefined : String(found[1]);
};

const query = (url: string): { name: string; value: string }[] =>
  URL.canParse(url) ? [...new URL(url).searchParams].map(([name, value]) => ({ name, value })) : [];

/** A protocol as a HAR names it. */
const versionOf = (protocol: string | undefined): string => {
  if (protocol === 'h2') return 'HTTP/2';
  if (protocol === 'h3') return 'HTTP/3';
  return protocol === undefined || !/^http\//i.test(protocol) ? 'HTTP/1.1' : protocol.toUpperCase();
};

/** How long each part of a request took, in milliseconds; a part that did not happen is left out. */
function timingsOf({ began, ended, response }: Recorded): Record<string, number> {
  const whole = Math.max(0, ((ended ?? began) - began) * 1000);
  const timing = response?.timing;
  if (timing?.requestTime === undefined) return { send: 0, wait: whole, receive: 0 };
  const part = (from: number | undefined, to: number | undefined): number | undefined =>
    from === undefined || to === undefined || from < 0 || to < 0 ? undefined : Math.max(0, to - from);
  const blocked = [timing.dnsStart, timing.connectStart, timing.sendStart].find((at) => at !== undefined && at >= 0);
  const headersAt = timing.requestTime * 1000 + Math.max(0, timing.receiveHeadersEnd ?? 0);
  const parts = {
    blocked,
    dns: part(timing.dnsStart, timing.dnsEnd),
    connect: part(timing.connectStart, timing.connectEnd),
    ssl: part(timing.sslStart, timing.sslEnd),
    send: part(timing.sendStart, timing.sendEnd) ?? 0,
    wait: part(timing.sendEnd, timing.receiveHeadersEnd) ?? 0,
    receive: Math.max(0, (ended ?? began) * 1000 - headersAt),
  };
  return Object.fromEntries(Object.entries(parts).filter((each): each is [string, number] => each[1] !== undefined));
}

/** A request as the file has it. */
function entryOf(recorded: Recorded): Record<string, unknown> {
  const { url, method, headers, postData, type, wall, response, body, size, sent } = recorded;
  const mimeType = response?.mimeType ?? '';
  const timings = timingsOf(recorded);
  return {
    _resourceType: type,
    startedDateTime: new Date(wall).toISOString(),
    // the parts add up to the whole; `ssl` is within `connect`
    time: Object.entries(timings).reduce((sum, [name, ms]) => (name === 'ssl' ? sum : sum + ms), 0),
    timings,
    cache: {},
    request: {
      method,
      url,
      httpVersion: versionOf(response?.protocol),
      cookies: [],
      headers: pairs(headers),
      queryString: query(url),
      headersSize: -1,
      bodySize: postData === undefined ? 0 : Buffer.byteLength(postData),
      ...(postData === undefined
        ? {}
        : { postData: { mimeType: headerOf(headers, 'content-type') ?? 'application/octet-stream', text: postData } }),
    },
    response: {
      status: response?.status ?? 0,
      statusText: response === undefined ? (recorded.failed ?? '') : (response.statusText ?? ''),
      httpVersion: versionOf(response?.protocol),
      cookies: [],
      headers: pairs(response?.headers ?? {}),
      redirectURL: headerOf(response?.headers ?? {}, 'location') ?? '',
      headersSize: -1,
      bodySize: response === undefined ? -1 : sent || size,
      content: {
        size,
        mimeType: mimeType === '' ? 'application/octet-stream' : mimeType,
        ...(body === undefined ? {} : { text: body.text, ...(body.base64 ? { encoding: 'base64' } : {}) }),
      },
    },
  };
}

const isText = (mimeType: string): boolean => /^text\/|json|javascript|xml|svg|urlencoded/i.test(mimeType);

/** What is recorded now. */
interface Recording {
  bodies: Bodies;
  list: Recorded[];
  /** The last request under each key. */
  last: Map<string, Recorded>;
  reading: Set<Promise<void>>;
  /** How many characters it holds. */
  held: number;
  /** The tab of the person's it was started in, and holds alone; none for the agent's own tabs. */
  only: Tab | undefined;
}

/** The tab when it is one of the person's: a recording is of the agent's own tabs, or of such a tab alone. */
const theirs = (tab: Tab): Tab | undefined => (tab.own === false ? tab : undefined);

/** The session's recording. One host serves one agent's session, so the host's one `Recorder` is the session's. */
export class Recorder {
  private recording: Recording | undefined;
  private readonly heardIn = new WeakSet<Tab>();
  private readonly followed: Followed;

  constructor(followed: Followed = FOLLOWED) {
    this.followed = followed;
  }

  get active(): boolean {
    return this.recording !== undefined;
  }

  /** Keeps what a tab's page asks for while a recording runs. */
  follow(tab: Tab): void {
    if (this.heardIn.has(tab)) return;
    this.heardIn.add(tab);
    tab.on((method, params, from) => {
      if (this.recording?.only !== theirs(tab) || !method.startsWith('Network.')) return;
      this.heard(tab, method, params, from);
    });
  }

  /** Starts a recording; one that runs starts over. */
  async start(tab: Tab, bodies: Bodies): Promise<void> {
    await tab.watch?.();
    this.follow(tab);
    await this.followed.send(tab, () => ['Network.enable', BUFFERS]);
    this.recording = { bodies, list: [], last: new Map(), reading: new Set(), held: 0, only: theirs(tab) };
  }

  /** The recording so far, as the file has it, and how many requests it holds. */
  async har(version: string): Promise<{ text: string; count: number }> {
    const { recording } = this;
    if (recording === undefined) throw new Failure(NOT_RECORDING);
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<void>((done) => {
      timer = setTimeout(done, BODIES_MS);
    });
    await Promise.race([Promise.allSettled([...recording.reading]), late]);
    clearTimeout(timer);
    const log = {
      version: '1.2',
      creator: { name: 'tabrika', version: VERSION },
      browser: { name: 'Chrome', version },
      entries: recording.list.map(entryOf),
    };
    return { text: `${JSON.stringify(sorted({ log }), null, 2)}\n`, count: recording.list.length };
  }

  stop(): void {
    this.recording = undefined;
  }

  private heard(tab: Tab, method: string, params: Record<string, unknown>, session: string): void {
    const { recording } = this;
    if (recording === undefined) return;
    const key = `${session} ${String(params.requestId)}`;
    const now = recording.last.get(key);
    const at = Number(params.timestamp ?? 0);
    switch (method) {
      case 'Network.requestWillBeSent': {
        const {
          request = {},
          type,
          wallTime,
          redirectResponse,
        } = params as {
          request?: { url?: string; method?: string; headers?: Headers; postData?: string };
          type?: string;
          wallTime?: number;
          redirectResponse?: Response;
        };
        if (now !== undefined && redirectResponse !== undefined) {
          this.responded(recording, now, redirectResponse);
          now.ended = at;
        }
        recording.last.delete(key);
        if (recording.list.length >= MOST || recording.held >= MOST_CHARACTERS) return;
        const asked: Recorded = {
          url: clipped(String(request.url ?? ''), ADDRESS),
          method: clipped(String(request.method ?? 'GET'), WORD),
          headers: clippedHeaders(request.headers),
          postData: request.postData === undefined ? undefined : clipped(request.postData, SENT),
          type: type ?? 'Other',
          wall: (wallTime ?? Date.now() / 1000) * 1000,
          began: at,
          size: 0,
          sent: 0,
        };
        recording.held += asked.url.length + headersLength(asked.headers) + (asked.postData?.length ?? 0);
        recording.last.set(key, asked);
        recording.list.push(asked);
        return;
      }
      case 'Network.responseReceived':
        if (now === undefined) return;
        this.responded(recording, now, params.response as Response);
        if (typeof params.type === 'string') now.type = params.type;
        now.ended = at;
        return;
      case 'Network.dataReceived':
        if (now === undefined) return;
        now.size += Number(params.dataLength ?? 0);
        now.sent += Number(params.encodedDataLength ?? 0);
        return;
      case 'Network.loadingFailed':
        if (now === undefined) return;
        now.ended = at;
        now.failed = clipped(String(params.errorText ?? ''), WORD);
        return;
      case 'Network.loadingFinished': {
        if (now === undefined) return;
        now.ended = at;
        const { bodies, reading } = recording;
        if (bodies === 'none' || (bodies === 'text' && !isText(now.response?.mimeType ?? ''))) return;
        const read = this.body(tab, session, String(params.requestId))
          .then((body) => {
            if (recording.held + body.text.length <= MOST_CHARACTERS) {
              now.body = body;
              recording.held += body.text.length;
            }
            if (now.size === 0) now.size = Buffer.byteLength(body.text, body.base64 ? 'base64' : 'utf8');
          })
          .catch(() => {}) // the browser let it go, or it is larger than it keeps
          .finally(() => reading.delete(read));
        reading.add(read);
        return;
      }
      default:
    }
  }

  /** Keeps what a request was answered with. */
  private responded(recording: Recording, asked: Recorded, response: Response = {}): void {
    const { status, statusText, mimeType, protocol, timing } = response;
    const headers = recording.held >= MOST_CHARACTERS ? {} : clippedHeaders(response.headers);
    recording.held += headersLength(headers);
    asked.response = {
      headers,
      ...(status === undefined ? {} : { status }),
      ...(statusText === undefined ? {} : { statusText: clipped(statusText, WORD) }),
      ...(mimeType === undefined ? {} : { mimeType: clipped(mimeType, WORD) }),
      ...(protocol === undefined ? {} : { protocol: clipped(protocol, WORD) }),
      ...(timing === undefined ? {} : { timing }),
    };
  }

  private async body(tab: Tab, session: string, requestId: string): Promise<{ text: string; base64: boolean }> {
    const answer = await (tab.frames === undefined
      ? tab.send('Network.getResponseBody', { requestId })
      : tab.frames.sendTo(session, 'Network.getResponseBody', { requestId }));
    return { text: String(answer.body ?? ''), base64: answer.base64Encoded === true };
  }
}

/** The recording of this host's session. */
export const RECORDER = new Recorder();

const NOT_RECORDING =
  'no_har_recording: no HAR recording is active; run `network har start` first. A daemon restart (close or idle shutdown) discards an active recording';

const START_USAGE = 'network har start [--content <all|text|none>]';

/** `network har start [--content <all|text|none>]` and `network har stop [path]`. */
export const harCommand = (recorder: Recorder = RECORDER, home: () => string = homedir): Command => ({
  flags: { '--content': 'value' },
  async run(call, session) {
    const [, word, path] = call.words;
    if (word === undefined) {
      return refused('Missing arguments for: network har', 'Usage: agent-browser network har <start|stop> [path]');
    }
    if (word === 'start') {
      const wrong = refusedFlag(call, { '--content': 'value' }, 'network har start', START_USAGE);
      if (wrong !== undefined) return wrong;
      const bodies = flagValue(call, '--content') ?? 'all';
      if (!BODIES.includes(bodies)) {
        return refused(`Invalid --content mode '${bodies}'`, `Usage: agent-browser ${START_USAGE}`);
      }
      await recorder.start(await session.tabs.current(), bodies as Bodies);
      return { ...printed('✓ HAR recording started'), data: { started: true } };
    }
    if (word !== 'stop') return refused(`Unknown subcommand: ${word}`, 'Valid options: start, stop');
    const wrong = refusedFlag(call, {}, 'network har stop', 'network har stop [path]');
    if (wrong !== undefined) return wrong;
    if (!recorder.active) throw new Failure(NOT_RECORDING);
    const { product } = await session.wire.send('Browser.getVersion', {});
    const { text, count } = await recorder.har(String(product ?? '').replace(/^.*\//, ''));
    const file = path === undefined ? defaultFile('har', 'har', 'har', Date.now(), home()) : pathFrom(call.cwd, path);
    let saved: string;
    try {
      if (path === undefined) await mkdir(dirname(file), { recursive: true, mode: 0o700 });
      await writeSecret(file, text);
      saved = await realpath(file);
    } catch (error) {
      // the recording goes on, for a path that can be written
      throw new Failure(`Failed to write HAR: ${fileError(error)}`);
    }
    recorder.stop();
    return { ...printed(`✓ HAR saved to ${saved} (${count} requests)`), data: { path: saved, requestCount: count } };
  },
});
