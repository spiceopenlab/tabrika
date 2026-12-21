// A QR code of a text (0.21.0), as the home page shows the link that adds a phone: ISO/IEC 18004, bytes mode, error
// correction level M, versions 1 to 15, which hold more than the longest link there is. No dependency and nothing of the
// browser's, so the tests run it in Node: the code is made here, and the link it holds goes nowhere to be drawn.

/** A code as rows of modules, true for a dark one, with the light border a camera needs around it. */
export type QrRows = readonly (readonly boolean[])[];

/** The light modules on each side, as the standard asks. */
export const QUIET = 4;
export const VERSION_MAX = 15;

/** Level M of each version from 1 on: the error correction codewords of a block, and how many blocks there are. */
const EC_CODEWORDS = [10, 16, 26, 18, 24, 16, 18, 22, 22, 26, 30, 22, 22, 24, 24] as const;
const BLOCKS = [1, 1, 1, 2, 2, 4, 4, 4, 5, 5, 5, 8, 9, 9, 10] as const;

/** Bytes mode, and the bytes that fill what the text leaves. */
const BYTES_MODE = 0b0100;
const PAD = [0xec, 0x11] as const;

const sizeOf = (version: number): number => version * 4 + 17;

/** Where the centres of the alignment patterns are, on both axes; none in version 1. */
function alignments(version: number): number[] {
  if (version === 1) return [];
  const count = Math.floor(version / 7) + 2;
  const step = Math.ceil((version * 4 + 4) / (count * 2 - 2)) * 2;
  const last = sizeOf(version) - 7;
  return [6, ...Array.from({ length: count - 1 }, (_, at) => last - (count - 2 - at) * step)];
}

/** How a version's codewords are split: `short` blocks of `data` data codewords, then `long` ones of one more, each with
 * `ec` codewords of error correction. */
function blocksOf(version: number): { short: number; long: number; data: number; ec: number } {
  const count = BLOCKS[version - 1] ?? 0;
  const ec = EC_CODEWORDS[version - 1] ?? 0;
  const all = Math.floor(spareModules(version) / 8);
  const long = all % count;
  return { short: count - long, long, data: Math.floor(all / count) - ec, ec };
}

/** The modules left for codewords once the patterns and the format and version bits have theirs. */
function spareModules(version: number): number {
  const side = sizeOf(version);
  const centres = alignments(version).length;
  // three finders with their separators; the two timing lines; the format bits and the one dark module
  const fixed = 3 * 64 + 2 * (side - 16) + 31;
  // 25 modules for each alignment pattern but the three under the finders, less the 5 it shares with a timing line
  const aligned = centres === 0 ? 0 : (centres * centres - 3) * 25 - (centres - 2) * 2 * 5;
  return side * side - fixed - aligned - (version >= 7 ? 36 : 0);
}

const dataCodewords = (version: number): number => {
  const { short, long, data } = blocksOf(version);
  return short * data + long * (data + 1);
};
/** The bits that say how many bytes follow. */
const countBits = (version: number): number => (version < 10 ? 8 : 16);

/** The smallest version that holds `bytes` bytes; undefined past the last one here. */
export function versionFor(bytes: number): number | undefined {
  for (let version = 1; version <= VERSION_MAX; version += 1)
    if (4 + countBits(version) + bytes * 8 <= dataCodewords(version) * 8) return version;
  return undefined;
}

// ---- the codewords -------------------------------------------------------------------------------------------------

/** The product of two bytes in the field of 256 elements the standard uses (x^8 + x^4 + x^3 + x^2 + 1). */
function times(a: number, b: number): number {
  let product = 0;
  for (let bit = 7; bit >= 0; bit -= 1) {
    product = (product << 1) ^ ((product >> 7) * 0x11d);
    product ^= ((b >> bit) & 1) * a;
  }
  return product;
}

/** The `count` Reed-Solomon codewords of a block: the remainder of its data by (x - 1)(x - 2)(x - 4)… */
export function errorCorrection(data: readonly number[], count: number): number[] {
  const divisor = [...Array.from({ length: count - 1 }, () => 0), 1];
  let root = 1;
  for (let turn = 0; turn < count; turn += 1) {
    for (let at = 0; at < count; at += 1) divisor[at] = times(divisor[at] ?? 0, root) ^ (divisor[at + 1] ?? 0);
    root = times(root, 2);
  }
  const rest = Array.from({ length: count }, () => 0);
  for (const byte of data) {
    const factor = byte ^ (rest.shift() ?? 0);
    rest.push(0);
    for (const [at, part] of divisor.entries()) rest[at] = (rest[at] ?? 0) ^ times(part, factor);
  }
  return rest;
}

/** The text's bytes as the version's codewords, in the order they are drawn: a block's data and its error correction,
 * each spread over the symbol by taking one codeword of every block in turn. */
function codewords(bytes: Uint8Array, version: number): number[] {
  const { short, long, data: dataEach, ec } = blocksOf(version);
  const room = dataCodewords(version);
  const bits: number[] = [];
  const put = (value: number, length: number): void => {
    for (let bit = length - 1; bit >= 0; bit -= 1) bits.push((value >> bit) & 1);
  };
  put(BYTES_MODE, 4);
  put(bytes.length, countBits(version));
  for (const byte of bytes) put(byte, 8);
  put(0, Math.min(4, room * 8 - bits.length));
  put(0, (8 - (bits.length % 8)) % 8);
  const filled = Array.from({ length: bits.length / 8 }, (_, at) =>
    bits.slice(at * 8, at * 8 + 8).reduce((byte, bit) => (byte << 1) | bit, 0),
  );
  for (let turn = 0; filled.length < room; turn += 1) filled.push(PAD[turn % 2] ?? 0);

  let at = 0;
  const blocks = Array.from({ length: short + long }, (_, block) => {
    const size = dataEach + (block < short ? 0 : 1);
    const data = filled.slice(at, at + size);
    at += size;
    return { data, check: errorCorrection(data, ec) };
  });
  const inTurn = (of: 'data' | 'check', length: number): number[] =>
    Array.from({ length }, (_, place) => blocks.flatMap((block) => block[of][place] ?? [])).flat();
  return [...inTurn('data', dataEach + 1), ...inTurn('check', ec)];
}

// ---- the symbol ----------------------------------------------------------------------------------------------------

/** A value with the remainder of its division behind it: the format's 15 bits, and the version's 18. */
function withRemainder(value: number, generator: number, bits: number): number {
  let rest = value << bits;
  for (let bit = 31 - Math.clz32(rest); bit >= bits; bit = 31 - Math.clz32(rest)) rest ^= generator << (bit - bits);
  return (value << bits) | rest;
}

/** The format bits of level M, whose own two bits are 00, with this mask. */
export const formatBits = (mask: number): number => withRemainder(mask, 0b10100110111, 10) ^ 0b101010000010010;
/** The version bits, which versions 7 and up hold. */
export const versionBits = (version: number): number => withRemainder(version, 0b1111100100101, 12);

/** Whether each of the eight masks turns the module at a column `x` and a row `y`. */
const MASKS: readonly ((x: number, y: number) => boolean)[] = [
  (x, y) => (x + y) % 2 === 0,
  (_, y) => y % 2 === 0,
  (x) => x % 3 === 0,
  (x, y) => (x + y) % 3 === 0,
  (x, y) => (Math.floor(x / 3) + Math.floor(y / 2)) % 2 === 0,
  (x, y) => ((x * y) % 2) + ((x * y) % 3) === 0,
  (x, y) => (((x * y) % 2) + ((x * y) % 3)) % 2 === 0,
  (x, y) => (((x + y) % 2) + ((x * y) % 3)) % 2 === 0,
];

/** A symbol being drawn: a module is undefined until something has it. */
class Grid {
  readonly side: number;
  private readonly modules: (boolean | undefined)[];

  constructor(side: number) {
    this.side = side;
    this.modules = Array.from({ length: side * side }, () => undefined);
  }

  set(x: number, y: number, dark: boolean): void {
    if (x >= 0 && y >= 0 && x < this.side && y < this.side) this.modules[y * this.side + x] = dark;
  }

  isFree(x: number, y: number): boolean {
    return this.modules[y * this.side + x] === undefined;
  }

  rows(): boolean[][] {
    return Array.from({ length: this.side }, (_, y) =>
      this.modules.slice(y * this.side, (y + 1) * this.side).map((dark) => dark === true),
    );
  }
}

/** Squares one in the other around a centre, by how far each is from it: which of them are dark. */
function square(grid: Grid, x: number, y: number, rings: readonly boolean[]): void {
  const far = rings.length - 1;
  for (let down = -far; down <= far; down += 1)
    for (let right = -far; right <= far; right += 1)
      grid.set(x + right, y + down, rings[Math.max(Math.abs(right), Math.abs(down))] === true);
}

/** Everything but the codewords: the patterns a camera finds the symbol by, and what it reads first. */
function drawPatterns(grid: Grid, version: number, mask: number): void {
  const { side } = grid;
  for (let at = 0; at < side; at += 1) {
    grid.set(6, at, at % 2 === 0);
    grid.set(at, 6, at % 2 === 0);
  }
  // the three finders, over the ends of the timing lines, each with its light border
  for (const [x, y] of [
    [3, 3],
    [side - 4, 3],
    [3, side - 4],
  ] as const)
    square(grid, x, y, [true, true, false, true, false]);
  const centres = alignments(version);
  const last = side - 7;
  for (const x of centres)
    for (const y of centres) {
      const underFinder = (x === 6 && y === 6) || (x === last && y === 6) || (x === 6 && y === last);
      if (!underFinder) square(grid, x, y, [true, false, true]);
    }
  const format = formatBits(mask);
  for (let bit = 0; bit < 15; bit += 1) {
    const dark = ((format >> bit) & 1) === 1;
    // once around the first finder, past the timing lines
    if (bit < 8) grid.set(8, bit < 6 ? bit : bit + 1, dark);
    else grid.set(bit === 8 ? 7 : 14 - bit, 8, dark);
    // and once shared by the two others
    if (bit < 8) grid.set(side - 1 - bit, 8, dark);
    else grid.set(8, side - 15 + bit, dark);
  }
  grid.set(8, side - 8, true);
  if (version < 7) return;
  const bits = versionBits(version);
  for (let bit = 0; bit < 18; bit += 1) {
    const dark = ((bits >> bit) & 1) === 1;
    const [near, far] = [Math.floor(bit / 3), side - 11 + (bit % 3)];
    grid.set(near, far, dark);
    grid.set(far, near, dark);
  }
}

/** The codewords, in columns of two from the right, up then down in turn; the modules left over are light. */
function drawCodewords(grid: Grid, words: readonly number[], mask: number): void {
  const { side } = grid;
  const turned = MASKS[mask];
  let bit = 0;
  let up = true;
  for (let right = side - 1; right > 0; right -= 2) {
    if (right === 6) right = 5; // the timing line has a column of its own
    for (let step = 0; step < side; step += 1) {
      const y = up ? side - 1 - step : step;
      for (const x of [right, right - 1]) {
        if (!grid.isFree(x, y)) continue;
        const dark = (((words[bit >> 3] ?? 0) >> (7 - (bit & 7))) & 1) === 1;
        grid.set(x, y, dark !== (turned?.(x, y) === true));
        bit += 1;
      }
    }
    up = !up;
  }
}

/** How hard a symbol is to read, by the four rules of the standard: runs of one colour, blocks of one, what looks like a
 * finder, and more dark than light or less. */
export function penalty(rows: readonly (readonly boolean[])[]): number {
  const side = rows.length;
  const columns = rows.map((_, x) => rows.map((row) => row[x] === true));
  let points = 0;
  for (const line of [...rows, ...columns]) {
    let run = 0;
    for (const [at, dark] of line.entries()) {
      run = at > 0 && dark === line[at - 1] ? run + 1 : 1;
      if (run === 5) points += 3;
      else if (run > 5) points += 1;
    }
    // 1:1:3:1:1 of dark and light, with 4 light modules on one side; the border around the symbol is light too
    const text = `0000${line.map((dark) => (dark ? '1' : '0')).join('')}0000`;
    for (let at = 0; at + 11 <= text.length; at += 1) {
      const part = text.slice(at, at + 11);
      if (part === '10111010000' || part === '00001011101') points += 40;
    }
  }
  for (let y = 0; y + 1 < side; y += 1)
    for (let x = 0; x + 1 < side; x += 1) {
      const dark = rows[y]?.[x];
      if (dark === rows[y]?.[x + 1] && dark === rows[y + 1]?.[x] && dark === rows[y + 1]?.[x + 1]) points += 3;
    }
  const dark = rows.flat().filter(Boolean).length;
  return points + Math.floor(Math.abs(dark * 20 - side * side * 10) / (side * side)) * 10;
}

function symbol(words: readonly number[], version: number, mask: number): boolean[][] {
  const grid = new Grid(sizeOf(version));
  drawPatterns(grid, version, mask);
  drawCodewords(grid, words, mask);
  return grid.rows();
}

/** The QR code of a text: in the smallest version that holds it, with the mask that reads best (`mask`: that one alone,
 * for the tests). Undefined for a text no version here holds. */
export function qrCode(text: string, mask?: number): QrRows | undefined {
  const bytes = new TextEncoder().encode(text);
  const version = versionFor(bytes.length);
  if (version === undefined) return undefined;
  const words = codewords(bytes, version);
  let best: { rows: boolean[][]; points: number } | undefined;
  for (const each of mask === undefined ? MASKS.keys() : [mask]) {
    const rows = symbol(words, version, each);
    const points = penalty(rows);
    if (best === undefined || points < best.points) best = { rows, points };
  }
  return best === undefined ? undefined : bordered(best.rows);
}

function bordered(rows: readonly (readonly boolean[])[]): QrRows {
  const light = (length: number): boolean[] => Array.from({ length }, () => false);
  const across = rows.length + 2 * QUIET;
  const edge = Array.from({ length: QUIET }, () => light(across));
  return [...edge, ...rows.map((row) => [...light(QUIET), ...row, ...light(QUIET)]), ...edge];
}

/** The dark modules as the path of a drawing whose unit is one module: a bar for each run of them in a row. */
export function qrPath(rows: QrRows): string {
  return rows
    .flatMap((row, y) =>
      row.flatMap((dark, x) => {
        if (!dark || row[x - 1] === true) return [];
        const end = row.indexOf(false, x);
        const length = (end === -1 ? row.length : end) - x;
        return [`M${x} ${y}h${length}v1h-${length}z`];
      }),
    )
    .join('');
}
