// `screenshot [selector] [path]`, in agent-browser 0.45's words (test/driver/golden/r-shot.txt): the tab's view, the
// whole page (`--full`, `-f`) or one element, as PNG (or JPEG with `--screenshot-format jpeg`). A path is taken
// from the caller's folder and said as it was given; with none, the picture goes where agent-browser puts its own,
// `~/.agent-browser/tmp/screenshots` (or `--screenshot-dir`, or AGENT_BROWSER_SCREENSHOT_DIR), named by the time.
// Chrome at times draws no picture of a tab in the background until a second capture asks for one (on a computer with
// no graphics card above all): a capture with no answer in a second gets a plain one beside it, as `capture` says.
import { mkdir, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve as resolvePath } from 'node:path';
import { flagValue, has } from './args.ts';
import { CdpTimeout } from './cdp.ts';
import { onElement, type Resolve } from './element-call.ts';
import { Failure, NotYet, printed } from './output.ts';
import type { Command, Tab } from './types.ts';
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

/** A file error in the words agent-browser's system gives it. */
export function fileError(error: unknown): string {
  const { code, message } = error as NodeJS.ErrnoException;
  const known: Readonly<Record<string, string>> = {
    ENOENT: 'No such file or directory (os error 2)',
    EACCES: 'Permission denied (os error 13)',
    EPERM: 'Operation not permitted (os error 1)',
    EEXIST: 'File exists (os error 17)',
    ENOTDIR: 'Not a directory (os error 20)',
    EISDIR: 'Is a directory (os error 21)',
    ENOSPC: 'No space left on device (os error 28)',
    EROFS: 'Read-only file system (os error 30)',
  };
  return (code !== undefined ? known[code] : undefined) ?? message;
}

/** The part of the page a picture is taken of: an element's box, in the page's own coordinates. */
const BOX = `function () {
  const box = this.getBoundingClientRect();
  return { x: box.left + scrollX, y: box.top + scrollY, width: box.width, height: box.height };
}`;

interface Clip {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** The picture's bytes: the view, the whole page, or a part of it. A capture with no answer after a second gets a
 * plain capture of the view beside it (NUDGE_AT_MS), which makes Chrome draw the tab, and again after five: the
 * picture is always the first capture's, with its own clip and size, and a nudge's answer or error is dropped. After
 * CAPTURE_MS, nudges and all, it fails with NO_PICTURE. */
async function capture(
  tab: Tab,
  format: 'png' | 'jpeg',
  quality: number | undefined,
  clip: Clip | undefined,
  clock: Clock,
): Promise<Buffer> {
  const params = {
    format,
    ...(format === 'jpeg' && quality !== undefined ? { quality } : {}),
    ...(clip === undefined ? {} : { clip: { ...clip, scale: 1 }, captureBeyondViewport: true }),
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

/** The whole page's size. */
async function pageSize(tab: Tab): Promise<Clip> {
  const metrics = (await tab.send('Page.getLayoutMetrics', {})) as {
    cssContentSize?: { width?: number; height?: number };
    contentSize?: { width?: number; height?: number };
  };
  const size = metrics.cssContentSize ?? metrics.contentSize ?? {};
  return { x: 0, y: 0, width: Math.ceil(size.width ?? 0), height: Math.ceil(size.height ?? 0) };
}

/** `screenshot`, with the elements found by `resolve` and time from `clock`. */
export function screenshotCommand(resolve: Resolve, clock: Clock = REAL_CLOCK): Command {
  return {
    flags: { '--full': 'switch', '-f': 'switch', '--if-changed': 'switch', '--threshold': 'value' },
    usage: SCREENSHOT_USAGE,
    async run(call, session) {
      // the caller's settings, never the host's own environment
      const env: Readonly<Record<string, string | undefined>> = call.env ?? {};
      if (has(call, '--annotate')) throw new NotYet('screenshot --annotate', '0.26.0');
      if (has(call, '--if-changed', '--threshold')) throw new NotYet('screenshot --if-changed', '0.26.0');
      const format =
        (flagValue(call, '--screenshot-format') ?? env.AGENT_BROWSER_SCREENSHOT_FORMAT) === 'jpeg' ? 'jpeg' : 'png';
      const quality = Number(flagValue(call, '--screenshot-quality') ?? env.AGENT_BROWSER_SCREENSHOT_QUALITY);
      const { target, path } = shotWords(call.words);
      const tab = await session.tabs.current();

      let clip: Clip | undefined;
      if (target !== undefined) {
        const box = (await onElement(tab, await resolve(tab, target), BOX)) as Clip;
        if (!(box.width > 0 && box.height > 0)) throw new Failure(`Element '${target}' is not visible`);
        clip = box;
      } else if (has(call, '--full', '-f')) {
        clip = await pageSize(tab);
      }
      const picture = await capture(tab, format, Number.isFinite(quality) ? quality : undefined, clip, clock);

      const said = path ?? defaultShot(format, flagValue(call, '--screenshot-dir') ?? env.AGENT_BROWSER_SCREENSHOT_DIR);
      const file = isAbsolute(said) ? said : resolvePath(call.cwd, said);
      try {
        // the folder for screenshots and what goes in it are the person's alone, as Tabrika's other files
        if (path === undefined) await mkdir(dirname(file), { recursive: true, mode: 0o700 });
        await writeFile(file, picture, path === undefined ? { mode: 0o600 } : {});
      } catch (error) {
        throw new Failure(`Failed to save screenshot to ${said}: ${fileError(error)}`);
      }
      return printed(`✓ Screenshot saved to ${said}`);
    },
  };
}
