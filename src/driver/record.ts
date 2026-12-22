// `record start|stop|restart`: the tab as a WebM video, in agent-browser 0.45's words (test/driver/golden/b-record.txt).
// agent-browser pipes its frames to ffmpeg, which must be on PATH; this driver runs no other program. The browser draws
// each picture as a lossy WebP, which holds a whole VP8 frame, and webm.ts puts those frames in the file as they are.
// So a recording is a .webm here, and a .mp4 is refused with what it needs. Pictures are asked for as fast as `--fps`
// says while the page changes, ten times a second while it stays the same, and only one that differs from the last is
// kept: a page that stands still takes little room. `--cursor` shows the agent's pointer in the page while it records,
// and `--contact-sheet` saves the moments the page changed as one picture beside the video (contact-sheet.ts). A
// recording ends with `record stop`, or with the session: the host ends it before it goes (host.ts), so its file is whole.
import { dirname, extname } from 'node:path';
import { orDialog } from './apart.ts';
import { flagValue, has, strange } from './args.ts';
import { type BasicSession, pageAt } from './basics.ts';
import { capture } from './capture.ts';
import { ContactSheet } from './contact-sheet.ts';
import { fileError, pathFrom, save } from './files.ts';
import { Failure, printed, refused } from './output.ts';
import { pointerAt } from './pointer.ts';
import type { Call, Command, Output, Tab, Wire } from './types.ts';
import { vp8Of, Webm } from './webm.ts';

const START_ARGS =
  '<output.webm|output.mp4> [url] [--fps <n>] [--cursor] [--contact-sheet] [--contact-sheet-threshold <0-1>]';
const FLAGS = {
  '--fps': 'value',
  '--cursor': 'switch',
  '--contact-sheet': 'switch',
  '--contact-sheet-threshold': 'value',
} as const;

/** How fast it records when nothing says, as agent-browser. */
const FPS = 30;
/** How often a page that stays the same is looked at. */
const STILL_MS = 100;
/** How long one picture may take once the recording runs: a page a dialog holds draws none, and is asked again. */
const PICTURE_MS = 5000;
/** How good each picture is, of 100: text stays sharp. */
const QUALITY = 85;

/** What a recording was asked for: its path as it was given, and the file that is. */
interface Asked {
  path: string;
  file: string;
  fps: number;
  cursor: boolean;
  /** How much of the picture must change for the contact sheet to keep it; undefined for no sheet. */
  sheet?: number;
}

/** The pointer drawn in the page while it is recorded: an arrow no pointer reaches and no snapshot lists. */
const CURSOR_ID = 'tabrika-recording-cursor';
function showCursor(id: string, x: number, y: number): void {
  let arrow = document.getElementById(id);
  if (arrow === null) {
    arrow = document.createElement('div');
    arrow.id = id;
    arrow.setAttribute('aria-hidden', 'true');
    const rules = {
      all: 'initial',
      position: 'fixed',
      left: '0',
      top: '0',
      width: '18px',
      height: '22px',
      'z-index': '2147483647',
      'pointer-events': 'none',
      background: '#111',
      filter: 'drop-shadow(0 0 1px #fff) drop-shadow(0 0 1px #fff)',
      'clip-path': 'polygon(0 0, 0 88%, 24% 68%, 40% 100%, 56% 92%, 41% 61%, 72% 61%)',
    };
    for (const [name, value] of Object.entries(rules)) arrow.style.setProperty(name, value, 'important');
    document.documentElement.append(arrow);
  }
  arrow.style.setProperty('transform', `translate(${x}px, ${y}px)`, 'important');
}

/** Takes the arrow away. */
const ERASE = `document.getElementById(${JSON.stringify(CURSOR_ID)})?.remove()`;

/** A recording under way. */
class Recording {
  readonly asked: Asked;
  readonly tab: Tab;
  private readonly video: Webm;
  private readonly sheet: ContactSheet | undefined;
  private readonly began = performance.now();
  private last: Buffer;
  private stopped: () => void = () => {};
  private readonly stopping = new Promise<void>((resolve) => {
    this.stopped = resolve;
  });
  private over = false;
  /** Once the file is being ended: a picture that comes later is not the video's. */
  private closed = false;
  private failed: unknown;
  private running: Promise<void> = Promise.resolve();
  captured = 1;
  frames = 1;

  private constructor(asked: Asked, tab: Tab, video: Webm, first: Buffer) {
    this.asked = asked;
    this.tab = tab;
    this.video = video;
    this.last = first;
    this.sheet = asked.sheet === undefined ? undefined : new ContactSheet(asked.sheet);
  }

  /** Starts one: the first picture is there before it answers, and so is the file, so what cannot be recorded or
   * written is said at once and not when it stops. */
  static async start(asked: Asked, tab: Tab): Promise<Recording> {
    try {
      return await Recording.starting(asked, tab);
    } catch (error) {
      // no recording is there to take the arrow away as it ends; a page that a dialog holds does it once it can
      if (asked.cursor) tab.send('Runtime.evaluate', { expression: ERASE }).catch(() => {});
      throw error;
    }
  }

  private static async starting(asked: Asked, tab: Tab): Promise<Recording> {
    if (asked.cursor) await Recording.point(tab);
    const first = await orDialog(tab, () => capture(tab, 'webp', QUALITY));
    const drawn = vp8Of(first);
    if (drawn === undefined) throw new Failure('This browser draws no picture a .webm video can hold');
    let video: Webm;
    try {
      video = await Webm.create(asked.file, drawn.width, drawn.height);
    } catch (error) {
      throw new Failure(`Failed to write recording to ${asked.path}: ${fileError(error)}`);
    }
    await video.add(drawn.frame, 0);
    await video.settle(0, 0);
    const recording = new Recording(asked, tab, video, first);
    recording.running = recording.run().catch((error: unknown) => {
      recording.failed = error;
    });
    return recording;
  }

  private static async point(tab: Tab): Promise<void> {
    const { x, y } = pointerAt(tab);
    await tab.evaluate(`(${showCursor.toString()})(${JSON.stringify(CURSOR_ID)}, ${x}, ${y})`, PICTURE_MS);
  }

  /** Takes pictures until it is told to stop, or the connection to the browser goes. */
  private async run(): Promise<void> {
    await this.look();
    while (!this.over) {
      const at = performance.now();
      const before = this.frames;
      await this.picture();
      await this.video.settle(performance.now() - this.began);
      const every = this.frames > before ? 1000 / this.asked.fps : Math.max(STILL_MS, 1000 / this.asked.fps);
      const left = Math.max(0, at + every - performance.now());
      await Promise.race([new Promise((next) => setTimeout(next, left)), this.stopping]);
    }
  }

  /** Takes one picture, and keeps it when it is not the last one again. A page that is between two documents, or held
   * by a dialog, draws none: the last picture stands until it does. */
  private async picture(): Promise<void> {
    let picture: Buffer;
    try {
      if (this.tab.dialog !== undefined) return;
      if (this.asked.cursor) await Recording.point(this.tab);
      const params = { format: 'webp', quality: QUALITY, optimizeForSpeed: true };
      const { data } = await this.tab.send('Page.captureScreenshot', params, PICTURE_MS);
      picture = Buffer.from(String(data ?? ''), 'base64');
    } catch {
      return;
    }
    if (this.closed) return;
    this.captured++;
    if (picture.equals(this.last)) return;
    const drawn = vp8Of(picture);
    if (drawn === undefined) return;
    this.last = picture;
    this.frames++;
    await this.video.add(drawn.frame, performance.now() - this.began);
    await this.look();
  }

  /** Shows the page to the contact sheet, as a picture it can read. */
  private async look(): Promise<void> {
    if (this.sheet === undefined || !this.sheet.wants(performance.now() - this.began)) return;
    try {
      const at = performance.now() - this.began;
      const { data } = await this.tab.send('Page.captureScreenshot', { format: 'png' }, PICTURE_MS);
      this.sheet.saw(Buffer.from(String(data ?? ''), 'base64'), at);
    } catch {
      // the next change is looked at instead
    }
  }

  /** Stops it: the file ends with the page as it is now, when the page draws it within `ms`. */
  async stop(ms: number): Promise<{ sheet?: { png: Buffer; frames: number } }> {
    this.over = true;
    this.stopped();
    const last = this.running.then(() => (this.failed === undefined ? this.picture() : undefined));
    last.catch((error: unknown) => {
      this.failed ??= error;
    });
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, ms);
    });
    await Promise.race([last.catch(() => {}), late]);
    clearTimeout(timer);
    this.closed = true;
    try {
      await this.video.finish(performance.now() - this.began);
      if (this.failed !== undefined) throw this.failed;
    } catch (error) {
      throw new Failure(`Failed to write recording to ${this.asked.path}: ${fileError(error)}`);
    }
    if (this.asked.cursor) {
      await this.tab.evaluate(ERASE, 1000).catch(() => {});
    }
    const sheet = this.sheet?.drawn();
    return sheet === undefined ? {} : { sheet };
  }
}

/** What an ended recording saved, in lines, and what `--json` says of it. */
interface Saved {
  lines: string[];
  data: object;
}

/** What each agent's connection records now, and what it saved once something ends it. */
const recordings = new WeakMap<Wire, { recording: Recording; saved?: Promise<Saved> }>();

/** What `record start` was asked for, or the refusal of it. */
function askedOf(call: Call, word: 'start' | 'restart'): Asked | Output {
  const usage = `Usage: agent-browser record ${word} ${START_ARGS}`;
  const unknown = strange(call, FLAGS);
  if (unknown !== undefined) return refused(`unknown flag '${unknown}' for record ${word}`, usage);
  const path = call.words[1];
  if (path === undefined) return refused(`Missing arguments for: record ${word}`, usage);
  const kind = extname(path).toLowerCase();
  if (kind === '') return refused(`Invalid output path: '${path}' has no extension (use .webm or .mp4)`, usage);
  if (kind !== '.webm') {
    throw new Failure(
      `record ${word} writes .webm files: agent-browser makes ${kind} ones with ffmpeg, which Tabrika's own driver does not run`,
    );
  }
  let fps = FPS;
  if (has(call, '--fps')) {
    const given = flagValue(call, '--fps') ?? '';
    if (!/^\d+$/.test(given)) return refused(`Invalid fps: '${given}' is not a valid integer`, usage);
    fps = Number(given);
    if (fps < 1 || fps > 60) return refused(`Invalid fps: ${given} is out of range (valid range: 1-60)`, usage);
  }
  const part = Number(flagValue(call, '--contact-sheet-threshold') ?? 0.05);
  if (!(part >= 0 && part <= 1)) {
    return refused(
      `--contact-sheet-threshold expects a number from 0 to 1, got '${flagValue(call, '--contact-sheet-threshold')}'`,
      usage,
    );
  }
  const sheet = has(call, '--contact-sheet', '--contact-sheet-threshold');
  const file = pathFrom(call.cwd, path);
  return { path, file, fps, cursor: has(call, '--cursor'), ...(sheet ? { sheet: part } : {}) };
}

/** Whether a connection records now: a tab of its own, or `tab` alone. */
export function isRecording(wire: Wire, tab?: Tab): boolean {
  const now = recordings.get(wire);
  return now !== undefined && (tab === undefined || now.recording.tab === tab);
}

/** Ends the recording under way, if any: the page has `ms` to draw the last picture. Whoever ends it while another does
 * hears what came of it too. */
export function endRecording(wire: Wire, ms = 2 * PICTURE_MS): Promise<Saved> | undefined {
  const now = recordings.get(wire);
  if (now === undefined) return undefined;
  now.saved ??= saved(now.recording, ms).finally(() => recordings.delete(wire));
  return now.saved;
}

async function saved(now: Recording, ms: number): Promise<Saved> {
  const { sheet } = await now.stop(ms);
  const { path, file, fps } = now.asked;
  const lines = [`✓ Recording saved to ${path} (${fps} fps)`];
  const data = { path, fps, frames: now.frames, capturedFrames: now.captured };
  if (sheet === undefined) return { lines, data };
  const sheetOf = (video: string) => video.replace(/\.[^.]+$/, '.contact-sheet.png');
  const beside = sheetOf(path);
  try {
    // beside the video, wherever the command that ends it is run
    await save(sheetOf(file), sheet.png, { cwd: dirname(file) });
  } catch (error) {
    throw new Failure(`Failed to save contact sheet to ${beside}: ${fileError(error)}`);
  }
  lines.push(`✓ Contact sheet saved to ${beside} (${sheet.frames} frames)`);
  return { lines, data: { ...data, contactSheet: { path: beside, frames: sheet.frames } } };
}

async function begin(call: Call, session: BasicSession, asked: Asked): Promise<void> {
  const url = call.words[2];
  const tab = url === undefined ? await session.tabs.current() : await pageAt(session, url);
  recordings.set(session.wire, { recording: await Recording.start(asked, tab) });
}

export const RECORD: Command = {
  flags: FLAGS,
  async run(call, given) {
    const session = given as BasicSession;
    const [word] = call.words;
    switch (word) {
      case undefined:
        return refused(
          'Missing arguments for: record',
          'Usage: agent-browser record <start|stop|restart> [path] [url] [--fps <n>]',
        );
      case 'stop': {
        const ended = await endRecording(session.wire);
        if (ended === undefined) throw new Failure('No recording in progress');
        return { ...printed(...ended.lines), data: ended.data };
      }
      case 'start':
      case 'restart': {
        const asked = askedOf(call, word);
        if ('status' in asked) return asked;
        if (word === 'start' && recordings.has(session.wire)) throw new Failure('Recording already active');
        const before = recordings.get(session.wire)?.recording.asked.path;
        await endRecording(session.wire);
        await begin(call, session, asked);
        const { path, fps, cursor, sheet } = asked;
        return {
          ...printed(
            before === undefined
              ? `✓ Recording started: ${path} (${fps} fps)`
              : `✓ Recording restarted: ${path} (${fps} fps) (previous saved to ${before})`,
          ),
          data: { started: true, path, fps, cursor, contactSheet: sheet !== undefined },
        };
      }
      default:
        return refused(`Unknown subcommand: ${word}`, 'Valid options: start, stop, restart');
    }
  },
};
