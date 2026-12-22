// `diff snapshot|screenshot|url`: what changed on a page, or between two, in agent-browser 0.45's words
// (test/driver/golden/b-diff-*.txt). A snapshot is held to the tab's last one, taken with its options, or to a file; the
// refs are left out of both, as they change with every page. A screenshot is held to a PNG the caller names; the
// picture of what differs is written only where the caller asks (`-o`) and said only when it was, which agent-browser
// says of one it did not write too.
import { flagValue, has, strange } from './args.ts';
import { type BasicSession, pageAt } from './basics.ts';
import { areaOf, capture, pageSize } from './capture.ts';
import { keepLast, lastOf } from './delta.ts';
import { fileError, load, pathFrom, save } from './files.ts';
import { Failure, printed, refused } from './output.ts';
import { compared, decodePng, encodePng, NotAPicture, type Picture } from './png.ts';
import { resolve } from './refs.ts';
import { readPage, type SnapshotOptions } from './snapshot.ts';
import { type Difference, difference } from './text-diff.ts';
import type { Call, Command, Output, Tab } from './types.ts';
import { loadCheck, poll } from './waits.ts';

const SNAPSHOT_FLAGS = {
  '-b': 'value',
  '--baseline': 'value',
  '-s': 'value',
  '--selector': 'value',
  '-i': 'switch',
  '--interactive': 'switch',
  '-c': 'switch',
  '--compact': 'switch',
  '-d': 'value',
  '--depth': 'value',
  '-u': 'switch',
  '--urls': 'switch',
} as const;
const SCREENSHOT_FLAGS = {
  '-b': 'value',
  '--baseline': 'value',
  '-o': 'value',
  '--output': 'value',
  '-t': 'value',
  '--threshold': 'value',
  '-s': 'value',
  '--selector': 'value',
  '--full': 'switch',
  '-f': 'switch',
} as const;
const URL_FLAGS = {
  '--screenshot': 'switch',
  '--full': 'switch',
  '-f': 'switch',
  '--wait-until': 'value',
  '-s': 'value',
  '--selector': 'value',
  '-c': 'switch',
  '--compact': 'switch',
  '-d': 'value',
  '--depth': 'value',
} as const;

const USAGE = {
  snapshot: 'diff snapshot [--baseline <file>] [--selector <sel>] [--interactive] [--compact] [--depth <n>] [--urls]',
  screenshot: 'diff screenshot --baseline <file> [--output <file>] [--threshold <0-1>] [--selector <sel>] [--full/-f]',
  url: 'diff url <url1> <url2> [--screenshot] [--full] [--wait-until <strategy>] [--selector <sel>] [--compact] [--depth <n>]',
} as const;

/** How far apart two colours are before a pixel counts as changed, when nothing says. */
const THRESHOLD = 0.1;
const LOAD_MS = 30_000;

/** The text of a snapshot without its refs. */
export const withoutRefs = (lines: readonly string[]): string =>
  lines
    .join('\n')
    .replace(/ \[ref=e\d+\]/g, '')
    .replace(/, ref=e\d+(?=[,\]])/g, '')
    .replace(/\[ref=e\d+, /g, '[');

/** A snapshot's difference as it is printed: its lines, a blank one, and the count of each kind. */
const snapshotLines = ({ text, additions, removals, unchanged }: Difference): string[] =>
  text === ''
    ? ['✓ No changes detected']
    : [text, `${additions} additions, ${removals} removals, ${unchanged} unchanged`];

const snapshotData = ({ text, additions, removals, unchanged }: Difference) => ({
  additions,
  changed: text !== '',
  diff: text,
  removals,
  unchanged,
});

/** The snapshot options a call names, and no others; or the refusal of a depth that is no number. */
function named(call: Call, usage: string): SnapshotOptions | Output {
  const given = flagValue(call, '-d', '--depth');
  if (given !== undefined && !/^\d+$/.test(given)) {
    return refused(`--depth expects an integer, got '${given}'`, `Usage: agent-browser ${usage}`);
  }
  const selector = flagValue(call, '-s', '--selector');
  return {
    ...(has(call, '-i', '--interactive') ? { interactive: true } : {}),
    ...(has(call, '-c', '--compact') ? { compact: true } : {}),
    ...(has(call, '-u', '--urls') ? { urls: true } : {}),
    ...(given === undefined ? {} : { depth: Number(given) }),
    ...(selector === undefined ? {} : { selector }),
  };
}

/** The options named that the last snapshot was not taken with, as the refusal lists them. */
function mismatches(asked: SnapshotOptions, last: SnapshotOptions): string[] {
  const out: string[] = [];
  for (const name of ['interactive', 'compact', 'urls'] as const) {
    if (asked[name] === true && last[name] !== true) out.push(`--${name} (last snapshot: without)`);
  }
  if (asked.depth !== undefined && asked.depth !== last.depth) {
    out.push(`--depth ${asked.depth} (last snapshot: ${last.depth === undefined ? 'no depth' : last.depth})`);
  }
  if (asked.selector !== undefined && asked.selector !== last.selector) {
    const before = last.selector === undefined ? 'no selector' : JSON.stringify(last.selector);
    out.push(`--selector ${JSON.stringify(asked.selector)} (last snapshot: ${before})`);
  }
  return out;
}

async function diffSnapshot(call: Call, session: BasicSession): Promise<Output> {
  const asked = named(call, USAGE.snapshot);
  if ('status' in asked) return asked;
  const tab = await session.tabs.current();
  const file = flagValue(call, '-b', '--baseline');
  let options = asked;
  let before: string;
  if (file === undefined) {
    const last = lastOf(tab);
    if (last === undefined) {
      throw new Failure('no_baseline: no earlier snapshot on this tab; run `snapshot` first or pass --baseline <file>');
    }
    const other = mismatches(asked, last.options);
    if (other.length > 0) {
      throw new Failure(
        `baseline_mismatch: the last snapshot used different options: ${other.join(', ')}; run \`snapshot\` with the same options or pass --baseline <file>`,
      );
    }
    options = last.options;
    before = withoutRefs(last.lines);
  } else {
    try {
      const kept = (await load(file, call.cwd)).toString('utf8').split('\n');
      while (kept.length > 1 && kept.at(-1) === '') kept.pop();
      before = withoutRefs(kept);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        throw new Failure(`Failed to read baseline ${file}: ${fileError(error)}`);
      }
      throw new Failure(`file_not_found: baseline ${pathFrom(call.cwd, file)} does not exist`);
    }
  }
  const read = await readPage(tab, options);
  read.keep();
  keepLast(tab, read, options);
  const found = difference(before, withoutRefs(read.lines));
  return { ...printed(...snapshotLines(found)), data: snapshotData(found) };
}

/** How two pictures differ: a different size is a different picture, whole. */
function picturesDiffer(before: Picture, after: Picture, threshold: number) {
  const sameSize = before.width === after.width && before.height === after.height;
  const total = after.width * after.height;
  const { different, drawn } = sameSize ? compared(before, after, threshold) : { different: total, drawn: undefined };
  const size = ({ width, height }: Picture) => ({ width, height });
  return {
    drawn,
    match: different === 0,
    data: {
      differentPixels: different,
      dimensionMismatch: sameSize ? null : { expected: size(before), actual: size(after) },
      match: different === 0,
      mismatchPercentage: (different * 100) / total,
      totalPixels: total,
    },
  };
}

type PicturesDiffer = ReturnType<typeof picturesDiffer>;

const pictureLines = ({ match, data }: PicturesDiffer, saved?: string): string[] => [
  match ? '✓ Images match (0% difference)' : `✗ ${data.mismatchPercentage.toFixed(2)}% pixels differ`,
  ...(saved === undefined ? [] : [`  Diff image: ${saved}`]),
  `  ${data.differentPixels} different / ${data.totalPixels} total pixels`,
];

async function pictureOf(tab: Tab, full: boolean, selector?: string): Promise<Picture> {
  const area = selector !== undefined ? await areaOf(tab, selector, resolve) : full ? await pageSize(tab) : undefined;
  return decodePng(await capture(tab, 'png', undefined, area));
}

async function diffScreenshot(call: Call, session: BasicSession): Promise<Output> {
  const file = flagValue(call, '-b', '--baseline');
  if (!file) {
    return refused('Missing arguments for: diff screenshot', 'Usage: agent-browser diff screenshot --baseline <file>');
  }
  const given = flagValue(call, '-t', '--threshold');
  const threshold = given === undefined ? THRESHOLD : given.trim() === '' ? Number.NaN : Number(given);
  if (!(threshold >= 0 && threshold <= 1)) {
    return refused(`Invalid threshold value: ${given}`, 'Usage: agent-browser diff screenshot --threshold <0-1>');
  }
  let bytes: Buffer;
  try {
    bytes = await load(file, call.cwd);
  } catch (error) {
    throw new Failure(`Failed to read baseline: ${fileError(error)}`);
  }
  let before: Picture;
  try {
    before = decodePng(bytes);
  } catch (error) {
    if (!(error instanceof NotAPicture)) throw error;
    throw new Failure(`Failed to decode baseline image: ${error.message}`);
  }
  const tab = await session.tabs.current();
  const after = await pictureOf(tab, has(call, '--full', '-f'), flagValue(call, '-s', '--selector'));
  const found = picturesDiffer(before, after, threshold);
  const output = flagValue(call, '-o', '--output');
  const saved = output !== undefined && found.drawn !== undefined && !found.match ? output : undefined;
  if (saved !== undefined && found.drawn !== undefined) {
    try {
      await save(saved, encodePng(found.drawn), { cwd: call.cwd });
    } catch (error) {
      throw new Failure(`Failed to save diff image to ${saved}: ${fileError(error)}`);
    }
  }
  return {
    ...printed(...pictureLines(found, saved)),
    data: { ...found.data, ...(saved === undefined ? {} : { diffPath: saved }) },
  };
}

async function diffUrl(call: Call, session: BasicSession): Promise<Output> {
  const [, first, second] = call.words;
  if (!first || !second) {
    return refused('Missing arguments for: diff url', 'Usage: agent-browser diff url <url1> <url2>');
  }
  const pictures = has(call, '--screenshot');
  const full = has(call, '--full', '-f');
  if (full && !pictures) {
    return refused(
      '--full only applies to the screenshot diff; add --screenshot',
      'Usage: agent-browser diff url <url1> <url2> --screenshot --full',
    );
  }
  const options = named(call, USAGE.url);
  if ('status' in options) return options;
  const until = flagValue(call, '--wait-until') ?? 'load';
  /** Each page in turn, in the current tab: its snapshot, and its picture when asked. */
  const seen = async (url: string) => {
    const tab = await pageAt(session, url);
    if (until !== 'load') {
      const check = loadCheck(until);
      await poll(async () => ((await tab.evaluate(check)) === true ? true : undefined), LOAD_MS);
    }
    const read = await readPage(tab, options);
    read.keep();
    keepLast(tab, read, options);
    return { text: withoutRefs(read.lines), ...(pictures ? { picture: await pictureOf(tab, full) } : {}) };
  };
  const before = await seen(first);
  const after = await seen(second);
  const found = difference(before.text, after.text);
  const drawn =
    before.picture === undefined || after.picture === undefined
      ? undefined
      : picturesDiffer(before.picture, after.picture, THRESHOLD);
  return {
    ...printed(
      'Snapshot diff:',
      ...snapshotLines(found),
      ...(drawn === undefined ? [] : ['', 'Screenshot diff:', ...pictureLines(drawn)]),
    ),
    data: { snapshot: snapshotData(found), ...(drawn === undefined ? {} : { screenshot: drawn.data }) },
  };
}

const KINDS = {
  snapshot: { flags: SNAPSHOT_FLAGS, usage: USAGE.snapshot, run: diffSnapshot },
  screenshot: { flags: SCREENSHOT_FLAGS, usage: USAGE.screenshot, run: diffScreenshot },
  url: { flags: URL_FLAGS, usage: USAGE.url, run: diffUrl },
} as const;

export const DIFF: Command = {
  flags: { ...SNAPSHOT_FLAGS, ...SCREENSHOT_FLAGS, ...URL_FLAGS },
  async run(call, session) {
    const [word] = call.words;
    if (word === undefined) {
      return refused('Missing arguments for: diff', 'Usage: agent-browser diff <snapshot|screenshot|url>');
    }
    if (!Object.hasOwn(KINDS, word)) {
      return refused(`Unknown subcommand: ${word}`, `Valid options: ${Object.keys(KINDS).join(', ')}`);
    }
    const kind = KINDS[word as keyof typeof KINDS];
    const unknown = strange(call, kind.flags);
    if (unknown !== undefined) return refused(`Unknown flag: ${unknown}`, `Usage: agent-browser ${kind.usage}`);
    return kind.run(call, session as BasicSession);
  },
};
