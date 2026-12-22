// The contact sheet of a recording: the moments the page changed, side by side in one PNG, each under the time it was
// seen (`00:00:01.183`), for an agent to look at a video it cannot play. A moment is kept when enough of the picture
// changed since the last one kept; the pictures are made smaller, and at most forty are kept, so a long recording stays
// one picture that can be opened.
import { compared, decodePng, encodePng, type Picture } from './png.ts';

/** How wide each picture is on the sheet, how much room is around it, and how high the line of its time. */
const WIDE = 640;
const GAP = 8;
const LINE = 24;
/** How many pictures a row holds, and the sheet. */
const PER_ROW = 4;
const MOST = 40;
/** How long after a look the next one waits, so that an animation does not fill the sheet. */
const APART_MS = 250;
const BACKGROUND = [16, 24, 39] as const;

/** The digits and marks of a time, five dots wide and seven high, a row of dots a number. */
const DOTS: Readonly<Record<string, readonly number[]>> = {
  '0': [14, 17, 19, 21, 25, 17, 14],
  '1': [4, 12, 4, 4, 4, 4, 14],
  '2': [14, 17, 1, 2, 4, 8, 31],
  '3': [31, 2, 4, 2, 1, 17, 14],
  '4': [2, 6, 10, 18, 31, 2, 2],
  '5': [31, 16, 30, 1, 1, 17, 14],
  '6': [6, 8, 16, 30, 17, 17, 14],
  '7': [31, 1, 2, 4, 8, 8, 8],
  '8': [14, 17, 17, 14, 17, 17, 14],
  '9': [14, 17, 17, 15, 1, 2, 12],
  ':': [0, 12, 12, 0, 12, 12, 0],
  '.': [0, 0, 0, 0, 0, 12, 12],
};

/** A time as the sheet writes it. */
export function timeText(ms: number): string {
  const whole = Math.max(0, Math.round(ms));
  const two = (value: number) => String(Math.floor(value)).padStart(2, '0');
  const rest = String(whole % 1000).padStart(3, '0');
  return `${two(whole / 3_600_000)}:${two((whole / 60_000) % 60)}:${two((whole / 1000) % 60)}.${rest}`;
}

/** A picture made as wide as this, each pixel the mean of those it stands for; one narrower stays as it is. */
export function shrunk({ width, height, pixels }: Picture, wide: number): Picture {
  if (width <= wide) return { width, height, pixels };
  const high = Math.max(1, Math.round((height * wide) / width));
  const out = new Uint8Array(wide * high * 4);
  for (let y = 0; y < high; y++) {
    const [top, bottom] = [Math.floor((y * height) / high), Math.ceil(((y + 1) * height) / high)];
    for (let x = 0; x < wide; x++) {
      const [left, right] = [Math.floor((x * width) / wide), Math.ceil(((x + 1) * width) / wide)];
      const sum = [0, 0, 0, 0];
      for (let row = top; row < bottom; row++) {
        for (let at = (row * width + left) * 4; at < (row * width + right) * 4; at++) {
          sum[at & 3] = (sum[at & 3] ?? 0) + (pixels[at] ?? 0);
        }
      }
      const count = (bottom - top) * (right - left);
      for (let part = 0; part < 4; part++) out[(y * wide + x) * 4 + part] = Math.round((sum[part] ?? 0) / count);
    }
  }
  return { width: wide, height: high, pixels: out };
}

export class ContactSheet {
  private readonly threshold: number;
  private readonly kept: { at: number; picture: Picture }[] = [];
  private looked = Number.NEGATIVE_INFINITY;

  constructor(threshold: number) {
    this.threshold = threshold;
  }

  /** Whether it takes another look at this time. */
  wants(at: number): boolean {
    return this.kept.length < MOST && at - this.looked >= APART_MS;
  }

  /** Looks at the page as it was at this time, and keeps it when enough of it changed since the last one kept. */
  saw(png: Buffer, at: number): void {
    this.looked = at;
    const picture = shrunk(decodePng(png), WIDE);
    const last = this.kept.at(-1)?.picture;
    if (last?.width === picture.width && last.height === picture.height) {
      const { different, total } = compared(last, picture, 0.1);
      if (different / total < this.threshold || different === 0) return;
    }
    this.kept.push({ at, picture });
  }

  /** The sheet, and how many pictures are on it; undefined when it saw none. */
  drawn(): { png: Buffer; frames: number } | undefined {
    if (this.kept.length === 0) return undefined;
    const across = Math.min(PER_ROW, this.kept.length);
    const cell = Math.max(...this.kept.map(({ picture }) => picture.width));
    const width = GAP + across * (cell + GAP);
    const rows: { top: number; high: number }[] = [];
    let height = GAP;
    for (let from = 0; from < this.kept.length; from += PER_ROW) {
      const high = Math.max(...this.kept.slice(from, from + PER_ROW).map(({ picture }) => picture.height));
      rows.push({ top: height, high });
      height += LINE + high + GAP;
    }
    const pixels = new Uint8Array(width * height * 4);
    for (let at = 0; at < pixels.length; at += 4) pixels.set([...BACKGROUND, 255], at);
    this.kept.forEach(({ at, picture }, n) => {
      const left = GAP + (n % PER_ROW) * (cell + GAP);
      const top = rows[Math.floor(n / PER_ROW)]?.top ?? 0;
      write(pixels, width, left + 4, top + 2, timeText(at));
      for (let y = 0; y < picture.height; y++) {
        const row = picture.pixels.subarray(y * picture.width * 4, (y + 1) * picture.width * 4);
        pixels.set(row, ((top + LINE + y) * width + left) * 4);
      }
    });
    return { png: encodePng({ width, height, pixels }), frames: this.kept.length };
  }
}

/** Writes a time in white, two pixels to a dot. */
function write(pixels: Uint8Array, width: number, left: number, top: number, text: string): void {
  [...text].forEach((character, n) => {
    (DOTS[character] ?? []).forEach((row, y) => {
      for (let x = 0; x < 5; x++) {
        if ((row & (16 >> x)) === 0) continue;
        for (const [dx, dy] of [
          [0, 0],
          [1, 0],
          [0, 1],
          [1, 1],
        ] as const) {
          pixels.set([255, 255, 255, 255], ((top + y * 2 + dy) * width + left + n * 12 + x * 2 + dx) * 4);
        }
      }
    });
  });
}
