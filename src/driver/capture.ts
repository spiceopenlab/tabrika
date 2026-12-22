// `screenshot [selector] [path]`, in agent-browser 0.45's words (test/driver/golden/r-shot.txt): the tab's view, the
// whole page (`--full`, `-f`) or one element, as PNG (or JPEG with `--screenshot-format jpeg`). A path is taken
// from the caller's folder and said as it was given; with none, the picture goes where agent-browser puts its own,
// `~/.agent-browser/tmp/screenshots` (or `--screenshot-dir`, or AGENT_BROWSER_SCREENSHOT_DIR), named by the time.
// `--annotate` numbers the elements by their refs (annotate.ts); `--if-changed` saves nothing when the picture is the
// one taken the same way before (`--threshold`: or nearly so), and says so.
// Chrome at times draws no picture of a tab in the background until a second capture asks for one (on a computer with
// no graphics card above all): a capture with no answer in a second gets a plain one beside it, as `capture` says.
import { homedir } from 'node:os';
import { join } from 'node:path';
import { type Annotation, type Area, annotated, legend } from './annotate.ts';
import { flagValue, has } from './args.ts';
import { CdpTimeout } from './cdp.ts';
import { keepLast } from './delta.ts';
import { onElement, type Resolve, type Resolved } from './element-call.ts';
import { fileError, save } from './files.ts';
import { boxInView, FramePlaces, holds, showFrame, shownPart } from './frame-geometry.ts';
import { Failure, printed, refused } from './output.ts';
import { ownView, readApart } from './own-world.ts';
import { drawn, reveal } from './page-scripts.ts';
import { compared, decodePng, encodePng } from './png.ts';
import { callOn, release } from './refs.ts';
import { readPage } from './snapshot.ts';
import type { Call, Command, Tab } from './types.ts';
import { type Clock, REAL_CLOCK } from './waits.ts';

/** How long the browser may take to draw a picture, nudges and all. */
const CAPTURE_MS = 30_000;
/** When a capture still without an answer gets a plain one beside it, from its start: at most two. */
const NUDGE_AT_MS = [1_000, 5_000] as const;
/** The nudge: the view, which Chrome answers at once when it can. */
const NUDGE = { format: 'png' } as const;

/** A capture with no answer in its time, nudged twice, said with what to do. */
export const NO_PICTURE = `Chrome drew no picture of this tab in ${CAPTURE_MS / 1000} s, though asked again twice. Run screenshot again, or read the page with snapshot or read.`;

/** The usage agent-browser gives with a flag it does not know. */
export const SCREENSHOT_USAGE = 'screenshot [selector] [path] [--full|-f] [--if-changed] [--threshold <0-1>]';

/** A word that names a file rather than an element: one with a picture's ending or a folder in it. */
export function isPath(word: string): boolean {
  return /\.(png|jpe?g|webp)$/i.test(word) || /[\\/]/.test(word.replace(/^xpath=.*$/, ''));
}

/** The element and the file a screenshot's words name: two words are both; one is the file when it looks like one,
 * else the element. */
export function shotWords(words: readonly string[]): { target?: string; path?: string } {
  const [first, second] = words;
  if (first === undefined) return {};
  if (second !== undefined) return { target: first, path: second };
  return isPath(first) ? { path: first } : { target: first };
}

/** Where a screenshot with no path goes, and the name it is said by. */
export function defaultShot(
  format: 'png' | 'jpeg',
  dir: string | undefined,
  now = Date.now(),
  home = homedir(),
): string {
  const folder = dir ?? join(home, '.agent-browser', 'tmp', 'screenshots');
  return join(folder, `screenshot-${now}.${format === 'jpeg' ? 'jpg' : 'png'}`);
}

/** The part of the page a picture is taken of: an element's box, in the page's own coordinates. */
const BOX = `function () {
  const box = this.getBoundingClientRect();
  return { x: box.left + scrollX, y: box.top + scrollY, width: box.width, height: box.height };
}`;

/** The picture's bytes: the view, the whole page, or a part of it. A capture with no answer after a second gets a
 * plain capture of the view beside it (NUDGE_AT_MS), which makes Chrome draw the tab, and again after five: the
 * picture is always the first capture's, with its own clip and size, and a nudge's answer or error is dropped. After
 * CAPTURE_MS, nudges and all, it fails with NO_PICTURE. */
export async function capture(
  tab: Tab,
  format: 'png' | 'jpeg' | 'webp',
  quality?: number,
  clip?: Area,
  clock: Clock = REAL_CLOCK,
): Promise<Buffer> {
  // Chrome makes the view as large as a part it does not show, and a frame of another site may not have drawn itself anew
  // by then: its place in the picture is white. A part the view shows is taken from it as it stands.
  const beyond = clip !== undefined && !holds(await shownPart(tab), clip);
  // it also makes the page as small as a part it does show, for a moment, which the page may see and lay itself out by:
  // a PNG of one is cut out of a picture of the view
  const cut = clip === undefined || beyond || format !== 'png' ? undefined : await cutOf(tab, clip);
  if (cut !== undefined) return cut(await capture(tab, format, quality, undefined, clock));
  const params = {
    format,
    ...(format !== 'png' && quality !== undefined ? { quality } : {}),
    ...(clip === undefined ? {} : { clip: { ...clip, scale: 1 }, captureBeyondViewport: beyond }),
  };
  const begun = clock.now();
  const first = tab.send('Page.captureScreenshot', params, CAPTURE_MS).then(
    (answer) => ({ answer }),
    (error: unknown) => ({ error }),
  );
  const ended = new AbortController();
  try {
    for (const at of [...NUDGE_AT_MS, CAPTURE_MS]) {
      const waited = clock.sleep(Math.max(0, begun + at - clock.now()), ended.signal).then(() => undefined);
      const settled = await Promise.race([first, waited]);
      if (settled !== undefined) {
        if ('error' in settled) throw settled.error instanceof CdpTimeout ? new Failure(NO_PICTURE) : settled.error;
        return Buffer.from(String(settled.answer.data ?? ''), 'base64');
      }
      if (at === CAPTURE_MS) break;
      // its answer, its error and its end of time go nowhere: within CAPTURE_MS of the first, as the first's
      tab.send('Page.captureScreenshot', NUDGE, CAPTURE_MS - at).catch(() => {});
    }
  } finally {
    ended.abort();
  }
  throw new Failure(NO_PICTURE);
}

/** What cuts a part of the page out of a picture of the view; undefined where the view is not the page's at its own
 * size (a phone's page, zoomed out to fit). */
async function cutOf(tab: Tab, clip: Area): Promise<((view: Buffer) => Buffer) | undefined> {
  const { cssVisualViewport: view } = (await tab.send('Page.getLayoutMetrics', {})) as {
    cssVisualViewport?: { pageX?: number; pageY?: number; scale?: number };
  };
  if (view?.scale !== 1) return undefined;
  const { pageX = 0, pageY = 0 } = view;
  const scale = Number(await readApart(tab, 'devicePixelRatio'));
  if (!(scale > 0)) return undefined;
  return (png) => {
    const { width, height, pixels } = decodePng(png);
    const [left, top] = [clip.x - pageX, clip.y - pageY].map((at) => Math.max(0, Math.round(at * scale))) as [
      number,
      number,
    ];
    const wide = Math.min(width - left, Math.max(1, Math.round(clip.width * scale)));
    const high = Math.min(height - top, Math.max(1, Math.round(clip.height * scale)));
    const part = new Uint8Array(wide * high * 4);
    for (let y = 0; y < high; y++) {
      const from = ((top + y) * width + left) * 4;
      part.set(pixels.subarray(from, from + wide * 4), y * wide * 4);
    }
    return encodePng({ width: wide, height: high, pixels: part });
  };
}

/** The whole page's size. */
export async function pageSize(tab: Tab): Promise<Area> {
  const metrics = (await tab.send('Page.getLayoutMetrics', {})) as {
    cssContentSize?: { width?: number; height?: number };
    contentSize?: { width?: number; height?: number };
  };
  const size = metrics.cssContentSize ?? metrics.contentSize ?? {};
  return { x: 0, y: 0, width: Math.ceil(size.width ?? 0), height: Math.ceil(size.height ?? 0) };
}

/** How long a frame that was scrolled to may take to draw itself: one out of the view has drawn nothing yet. */
const DRAWN_MS = 2000;

/** The part of the page an element takes; an element with none is refused. */
export async function areaOf(tab: Tab, target: string, resolve: Resolve): Promise<Area> {
  const element = await resolve(tab, target);
  const box =
    element.frame === undefined ? ((await onElement(tab, element, BOX)) as Area) : await inFrame(tab, element);
  if (box === undefined || !(box.width > 0 && box.height > 0)) {
    throw new Failure(`Element '${target}' is not visible`);
  }
  return box;
}

/** The part of the page an element of a frame takes: as much of it as the frames around it show, once they and the page
 * are scrolled to it when they do not show all of it. */
async function inFrame(tab: Tab, element: Resolved): Promise<Area | undefined> {
  const { objectId, frame = '' } = element;
  /** That part now, and whether it is all of the element and in the tab's view; undefined for an element with no box. */
  const now = async (): Promise<{ area?: Area; all: boolean } | undefined> => {
    const places = await FramePlaces.of(tab);
    const whole = await boxInView(tab, { objectId, frame }, places);
    if (whole === undefined) return undefined;
    const part = await places.inside(frame, whole);
    if (part === undefined) return { all: false };
    const view = await shownPart(tab);
    const area = { ...part, x: part.x + view.x, y: part.y + view.y };
    return { area, all: part.width >= whole.width && part.height >= whole.height && holds(view, area) };
  };
  try {
    let found = await now();
    const before = found;
    for (const bring of [() => callOn(tab, objectId, reveal), () => showFrame(tab, frame)]) {
      if (found === undefined || found.all) break;
      await bring();
      found = await now();
    }
    if (found !== before && found?.area !== undefined) {
      const own = await ownView(tab, element);
      await callOn(tab, own, drawn, DRAWN_MS);
      release(tab, own);
    }
    return found?.area;
  } finally {
    release(tab, objectId);
  }
}

/** The last picture of each tab taken with `--if-changed`: how it was taken, and how many were since. */
const pictures = new WeakMap<Tab, { shape: string; png: Buffer; revision: number }>();

/** How much of the picture changed since the last one taken the same way (all of it, when there is none), and which
 * one this is; a picture that changed by no more than `threshold` leaves the last one as what the next is held to.
 * `keep` counts it, once it is saved: a picture that reached no file is not one the agent has. */
function sinceLast(tab: Tab, shape: string, png: Buffer, threshold: number) {
  const last = pictures.get(tab);
  let ratio = 1;
  if (last?.shape === shape) {
    if (last.png.equals(png)) ratio = 0;
    else {
      const [before, after] = [decodePng(last.png), decodePng(png)];
      if (before.width === after.width && before.height === after.height) {
        const { different, total } = compared(before, after, 0);
        ratio = different / total;
      }
    }
  }
  const same = last !== undefined && last.shape === shape && ratio <= threshold;
  const revision = last?.shape === shape ? last.revision + 1 : 1;
  const keep = () => void pictures.set(tab, { shape, png: same ? last.png : png, revision });
  return { changed: !same, ratio, revision, keep };
}

/** `--threshold`: a part of the picture from 0 to 1, 0 unless it says; undefined for what is none. */
function thresholdOf(call: Call): number | undefined {
  const given = flagValue(call, '--threshold');
  if (given === undefined) return 0;
  const value = given.trim() === '' ? Number.NaN : Number(given);
  return value >= 0 && value <= 1 ? value : undefined;
}

/** `screenshot`, with the elements found by `resolve` and time from `clock`. */
export function screenshotCommand(resolve: Resolve, clock: Clock = REAL_CLOCK): Command {
  return {
    flags: { '--full': 'switch', '-f': 'switch', '--if-changed': 'switch', '--threshold': 'value' },
    usage: SCREENSHOT_USAGE,
    async run(call, session) {
      const threshold = thresholdOf(call);
      if (threshold === undefined) {
        return refused(
          `--threshold expects a number from 0 to 1, got '${flagValue(call, '--threshold')}'`,
          `Usage: agent-browser ${SCREENSHOT_USAGE}`,
        );
      }
      // the caller's settings, never the host's own environment
      const env: Readonly<Record<string, string | undefined>> = call.env ?? {};
      const format =
        (flagValue(call, '--screenshot-format') ?? env.AGENT_BROWSER_SCREENSHOT_FORMAT) === 'jpeg' ? 'jpeg' : 'png';
      const given = Number(flagValue(call, '--screenshot-quality') ?? env.AGENT_BROWSER_SCREENSHOT_QUALITY);
      const quality = Number.isFinite(given) ? given : undefined;
      const { target, path } = shotWords(call.words);
      const full = has(call, '--full', '-f');
      const numbered = has(call, '--annotate');
      const tab = await session.tabs.current();

      const clip = target !== undefined ? await areaOf(tab, target, resolve) : full ? await pageSize(tab) : undefined;
      const ifChanged = has(call, '--if-changed', '--threshold');
      /** The picture, and the same as a PNG when it is compared with the last. */
      const take = async () => {
        const picture = await capture(tab, format, quality, clip, clock);
        const png = !ifChanged || format === 'png' ? picture : await capture(tab, 'png', undefined, clip, clock);
        return { picture, png };
      };
      let taken: Awaited<ReturnType<typeof take>>;
      let annotations: Annotation[] | undefined;
      if (numbered) {
        const read = await readPage(tab);
        ({ taken, annotations } = await annotated(tab, read.entries, clip, take));
        // the numbers are a new snapshot's refs, which stand from here on: a picture that failed leaves the last ones
        read.keep();
        keepLast(tab, read, {});
      } else taken = await take();

      const said = path ?? defaultShot(format, flagValue(call, '--screenshot-dir') ?? env.AGENT_BROWSER_SCREENSHOT_DIR);
      let since: ReturnType<typeof sinceLast> | undefined;
      if (ifChanged) {
        const shape = JSON.stringify([target ?? null, full, numbered, format]);
        since = sinceLast(tab, shape, taken.png, threshold);
        if (!since.changed) {
          since.keep();
          return {
            ...printed(
              `✓ Screenshot unchanged (revision ${since.revision}, ${(since.ratio * 100).toFixed(4)}% pixels changed)`,
            ),
            data: { changed: false, pixelChangeRatio: since.ratio, revision: since.revision, threshold },
          };
        }
      }
      try {
        // the folder for screenshots and what goes in it are the person's alone, as Tabrika's other files
        await save(said, taken.picture, { cwd: call.cwd, own: path === undefined });
      } catch (error) {
        throw new Failure(`Failed to save screenshot to ${said}: ${fileError(error)}`);
      }
      since?.keep();
      return {
        ...printed(`✓ Screenshot saved to ${said}`, ...(annotations ?? []).map(legend)),
        data: {
          path: said,
          ...(annotations === undefined ? {} : { annotations }),
          ...(since === undefined
            ? {}
            : { changed: true, pixelChangeRatio: since.ratio, revision: since.revision, threshold }),
        },
      };
    },
  };
}
