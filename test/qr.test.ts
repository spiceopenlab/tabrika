// The QR code of an invite's link (extension/src/qr.ts): the parts the standard works out itself, then each version and
// each mask read back by the small decoder below, which shares nothing with the encoder.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import {
  errorCorrection,
  formatBits,
  penalty,
  QUIET,
  qrCode,
  qrPath,
  VERSION_MAX,
  versionBits,
  versionFor,
} from '../extension/src/qr.ts';

type Rows = readonly (readonly boolean[])[];

// ---- a decoder, from the standard's own tables ---------------------------------------------------------------------

/** ISO/IEC 18004, level M: each version's blocks as [how many, codewords, data codewords]. */
const LEVEL_M: readonly (readonly (readonly [number, number, number])[])[] = [
  [[1, 26, 16]],
  [[1, 44, 28]],
  [[1, 70, 44]],
  [[2, 50, 32]],
  [[2, 67, 43]],
  [[4, 43, 27]],
  [[4, 49, 31]],
  [
    [2, 60, 38],
    [2, 61, 39],
  ],
  [
    [3, 58, 36],
    [2, 59, 37],
  ],
  [
    [4, 69, 43],
    [1, 70, 44],
  ],
  [
    [1, 80, 50],
    [4, 81, 51],
  ],
  [
    [6, 58, 36],
    [2, 59, 37],
  ],
  [
    [8, 59, 37],
    [1, 60, 38],
  ],
  [
    [4, 64, 40],
    [5, 65, 41],
  ],
  [
    [5, 65, 41],
    [5, 66, 42],
  ],
];
/** The centres of the alignment patterns, by version, from its table. */
const CENTRES: readonly (readonly number[])[] = [
  [],
  [6, 18],
  [6, 22],
  [6, 26],
  [6, 30],
  [6, 34],
  [6, 22, 38],
  [6, 24, 42],
  [6, 26, 46],
  [6, 28, 50],
  [6, 30, 54],
  [6, 32, 58],
  [6, 34, 62],
  [6, 26, 46, 66],
  [6, 26, 48, 70],
];
/** The eight masks, for a module's row `i` and column `j`. */
const TURNS: readonly ((i: number, j: number) => boolean)[] = [
  (i, j) => (i + j) % 2 === 0,
  (i) => i % 2 === 0,
  (_, j) => j % 3 === 0,
  (i, j) => (i + j) % 3 === 0,
  (i, j) => (Math.trunc(i / 2) + Math.trunc(j / 3)) % 2 === 0,
  (i, j) => ((i * j) % 2) + ((i * j) % 3) === 0,
  (i, j) => (((i * j) % 2) + ((i * j) % 3)) % 2 === 0,
  (i, j) => (((i + j) % 2) + ((i * j) % 3)) % 2 === 0,
];

/** Powers of 2 in the field, and their logarithms. */
const EXP: number[] = [];
for (let at = 0, value = 1; at < 255; at += 1) {
  EXP.push(value);
  value = value >= 128 ? ((value * 2) ^ 0x11d) & 0xff : value * 2;
}
const LOG = new Map(EXP.map((value, at) => [value, at]));

/** Whether a block with its error correction is one the standard could have made: each of its syndromes is 0. */
function isWhole(block: readonly number[], corrections: number): boolean {
  return Array.from({ length: corrections }, (_, power) =>
    block.reduce((sum, codeword) => {
      const by = sum === 0 ? 0 : (EXP[((LOG.get(sum) ?? 0) + power) % 255] ?? 0);
      return by ^ codeword;
    }, 0),
  ).every((syndrome) => syndrome === 0);
}

const at = (rows: Rows, row: number, column: number): boolean => rows[row]?.[column] === true;
const bitsOf = (list: readonly boolean[]): number => list.reduce((all, bit) => all * 2 + (bit ? 1 : 0), 0);

/** Whether a module is one of the patterns, the format or the version. */
function isFixed(version: number, row: number, column: number): boolean {
  const side = version * 4 + 17;
  if (row === 6 || column === 6) return true;
  if ((row < 9 && column < 9) || (row < 9 && column >= side - 8) || (row >= side - 8 && column < 9)) return true;
  if (version >= 7 && ((row < 6 && column >= side - 11) || (column < 6 && row >= side - 11))) return true;
  const centres = CENTRES[version - 1] ?? [];
  return centres.some((i) =>
    centres.some((j) => {
      const corner = (i === 6 && j === 6) || (i === 6 && j === side - 7) || (i === side - 7 && j === 6);
      return !corner && Math.abs(row - i) <= 2 && Math.abs(column - j) <= 2;
    }),
  );
}

/** What a symbol with no border says, in bytes mode at level M; throws at the first thing that is not as it must be. */
function read(rows: Rows): { version: number; mask: number; text: string } {
  const side = rows.length;
  const version = (side - 17) / 4;
  assert.ok(Number.isInteger(version) && version >= 1 && version <= 15, `a side of ${side}`);
  for (const [top, left] of [
    [0, 0],
    [0, side - 7],
    [side - 7, 0],
  ] as const)
    for (let row = 0; row < 7; row += 1)
      for (let column = 0; column < 7; column += 1) {
        const ring = Math.max(Math.abs(row - 3), Math.abs(column - 3));
        assert.equal(at(rows, top + row, left + column), ring !== 2, 'a finder');
      }
  for (let place = 8; place < side - 8; place += 1) {
    assert.equal(at(rows, 6, place), place % 2 === 0, 'a timing line');
    assert.equal(at(rows, place, 6), place % 2 === 0, 'a timing line');
  }
  // the format, most significant bit first: along row 8 then up column 8; and its copy by the two other finders
  const first = [
    ...[0, 1, 2, 3, 4, 5, 7, 8].map((column) => at(rows, 8, column)),
    ...[7, 5, 4, 3, 2, 1, 0].map((row) => at(rows, row, 8)),
  ];
  const copy = [
    ...Array.from({ length: 7 }, (_, n) => at(rows, side - 1 - n, 8)),
    ...Array.from({ length: 8 }, (_, n) => at(rows, 8, side - 8 + n)),
  ];
  assert.deepEqual(copy, first, 'both copies of the format');
  assert.equal(at(rows, side - 8, 8), true, 'the dark module');
  const format = bitsOf(first) ^ 0b101010000010010;
  assert.equal(format >> 13, 0b00, 'level M');
  const mask = (format >> 10) & 7;
  if (version >= 7) {
    const told = Array.from({ length: 18 }, (_, n) => at(rows, side - 9 - (n % 3), 5 - Math.trunc(n / 3)));
    const other = Array.from({ length: 18 }, (_, n) => at(rows, 5 - Math.trunc(n / 3), side - 9 - (n % 3)));
    assert.deepEqual(other, told, 'both copies of the version');
    assert.equal(bitsOf(told) >> 12, version, 'the version it says');
  }

  const stream: boolean[] = [];
  const pairs = Array.from({ length: (side - 1) / 2 }, (_, n) => side - 1 - 2 * n).map((column) =>
    column <= 6 ? column - 1 : column,
  );
  for (const [n, right] of pairs.entries())
    for (let step = 0; step < side; step += 1)
      for (const column of [right, right - 1]) {
        const row = n % 2 === 0 ? side - 1 - step : step;
        if (isFixed(version, row, column)) continue;
        stream.push(at(rows, row, column) !== TURNS[mask]?.(row, column));
      }
  const blocks = (LEVEL_M[version - 1] ?? []).flatMap(([count, all, data]) =>
    Array.from({ length: count }, () => ({ all, data, words: [] as number[] })),
  );
  const total = blocks.reduce((sum, { all }) => sum + all, 0);
  const words = Array.from({ length: total }, (_, n) => bitsOf(stream.slice(n * 8, n * 8 + 8)));
  const longest = Math.max(...blocks.map(({ data }) => data));
  for (let place = 0; place < longest; place += 1)
    for (const block of blocks) if (place < block.data) block.words.push(words.shift() ?? 0);
  while (words.length > 0) for (const block of blocks) block.words.push(words.shift() ?? 0);
  for (const { all, data, words: held } of blocks) {
    assert.equal(held.length, all);
    assert.ok(isWhole(held, all - data), 'a block with its error correction');
  }

  const message = blocks.flatMap(({ data, words: held }) => held.slice(0, data));
  const bits = message.flatMap((byte) => Array.from({ length: 8 }, (_, n) => ((byte >> (7 - n)) & 1) === 1));
  const take = (length: number): number => bitsOf(bits.splice(0, length));
  assert.equal(take(4), 0b0100, 'bytes mode');
  const length = take(version < 10 ? 8 : 16);
  const bytes = Uint8Array.from({ length }, () => take(8));
  assert.equal(take(Math.min(4, bits.length)), 0, 'the end of the message');
  assert.equal(take(bits.length % 8), 0, 'the rest of its last byte');
  for (let n = 0; bits.length > 0; n += 1) assert.equal(take(8), n % 2 === 0 ? 0xec : 0x11, 'what fills the rest');
  return { version, mask, text: new TextDecoder('utf-8', { fatal: true }).decode(bytes) };
}

/** A code without its border, which is light everywhere. */
function inside(rows: Rows | undefined): Rows {
  assert.ok(rows !== undefined);
  const side = rows.length - 2 * QUIET;
  for (const [y, row] of rows.entries()) {
    assert.equal(row.length, rows.length);
    for (const [x, dark] of row.entries())
      if (y < QUIET || y >= QUIET + side || x < QUIET || x >= QUIET + side) assert.equal(dark, false, 'the border');
  }
  return rows.slice(QUIET, QUIET + side).map((row) => row.slice(QUIET, QUIET + side));
}

// ---- the standard's own parts --------------------------------------------------------------------------------------

describe("the standard's worked parts", () => {
  it('the format bits of level M with mask 5, and of its other masks', () => {
    assert.equal(formatBits(5), 0b100000011001110);
    const all = ['101010000010010', '101000100100101', '101111001111100', '101101101001011'];
    const more = ['100010111111001', '100000011001110', '100111110010111', '100101010100000'];
    assert.deepEqual(
      Array.from({ length: 8 }, (_, mask) => formatBits(mask).toString(2)),
      [...all, ...more],
    );
  });

  it('the version bits of version 7, and of the others that hold them', () => {
    assert.equal(versionBits(7), 0b000111110010010100);
    const hexes = [0x07c94, 0x085bc, 0x09a99, 0x0a4d3, 0x0bbf6, 0x0c762, 0x0d847, 0x0e60d, 0x0f928];
    assert.deepEqual(
      Array.from({ length: 9 }, (_, n) => versionBits(n + 7)),
      hexes,
    );
  });

  it('the error correction of its version 1-M example, "01234567"', () => {
    const data = [0x10, 0x20, 0x0c, 0x56, 0x61, 0x80, 0xec, 0x11, 0xec, 0x11, 0xec, 0x11, 0xec, 0x11, 0xec, 0x11];
    const check = [0xa5, 0x24, 0xd4, 0xc1, 0xed, 0x36, 0xc7, 0x87, 0x2c, 0x55];
    assert.deepEqual(errorCorrection(data, 10), check);
    assert.ok(isWhole([...data, ...check], 10), 'and the decoder takes it');
    assert.ok(!isWhole([...data.slice(0, 15), 0x12, ...check], 10), 'but not with one bit changed');
  });

  it('what each rule counts against a symbol', () => {
    const grid = (...lines: string[]): Rows => lines.map((line) => [...line].map((each) => each === '#'));
    const even = (side: number): string[] =>
      Array.from({ length: side }, (_, y) =>
        Array.from({ length: side }, (_, x) => ((x + y) % 2 ? '.' : '#')).join(''),
      );
    assert.equal(penalty(grid(...even(6))), 0, 'as even as can be');
    // five of one colour in one row: 3 points, and 1 for each more
    const rowOf = (line: string): string[] => [line, ...even(8).slice(1)];
    assert.equal(penalty(grid(...rowOf('.#####.#'))) - penalty(grid(...rowOf('.####.##'))), 3);
    assert.equal(penalty(grid(...rowOf('.######.'))) - penalty(grid(...rowOf('.#####.#'))), 1);
    // a block of 2 by 2: 3 points
    assert.equal(penalty(grid('##', '##')), 3 + 100, 'and all dark is 50% off, 10 points for each 5%');
    assert.equal(penalty(grid('##', '#.')), 50);
    // what looks like a finder, with the light border around the symbol
    assert.equal(penalty(grid('#.###.#', '.......')) - penalty(grid('#.##.##', '.......')), 80);
  });
});

describe("an invite's QR code", () => {
  /** The most bytes each version holds in bytes mode at level M, from the standard's table. */
  const HOLDS = [14, 26, 42, 62, 84, 106, 122, 152, 180, 213, 251, 287, 331, 362, 412];
  const text = (length: number): string =>
    Array.from({ length }, (_, n) => String.fromCharCode(33 + ((n * 7 + length) % 94))).join('');

  it('is in the smallest version that holds it, and none is made past the last', () => {
    assert.equal(HOLDS.length, VERSION_MAX);
    for (const [n, most] of HOLDS.entries()) {
      assert.equal(versionFor(most), n + 1);
      assert.equal(versionFor(most + 1), n + 2 > VERSION_MAX ? undefined : n + 2);
    }
    assert.equal(qrCode('x'.repeat(413)), undefined);
    assert.ok(300 <= (HOLDS.at(-1) ?? 0), 'the longest link there is');
  });

  for (const [n, most] of HOLDS.entries())
    it(`reads back in version ${n + 1}, with each mask, full or a byte over the version before`, () => {
      for (const length of [most, (HOLDS[n - 1] ?? 0) + 1])
        for (let mask = 0; mask < 8; mask += 1)
          assert.deepEqual(read(inside(qrCode(text(length), mask))), { version: n + 1, mask, text: text(length) });
    });

  it('has the mask with the fewest points against it', () => {
    for (const length of [1, 60, 130, 299]) {
      const points = Array.from({ length: 8 }, (_, mask) => penalty(inside(qrCode(text(length), mask))));
      const { mask } = read(inside(qrCode(text(length))));
      assert.equal(points[mask], Math.min(...points), `${length} bytes: ${points.join(' ')}`);
    }
  });

  it('holds letters of more than one byte as they are', () => {
    assert.equal(
      read(inside(qrCode('https://pair.example.com/add#été · 端末'))).text,
      'https://pair.example.com/add#été · 端末',
    );
  });

  it('is the very symbol another encoder made of the same text', () => {
    // the QR code of the wireframe came from a program of its own, long before this one
    const page = readFileSync(new URL('../docs/wireframes/tabrika.html', import.meta.url), 'utf8');
    const drawn = /<svg role="img" aria-label="QR code[^>]*viewBox="-3 -3 35 35".*?<path fill="black" d="([^"]*)"/.exec(
      page,
    );
    const dark = new Set([...(drawn?.[1] ?? '').matchAll(/M(\d+) (\d+)h1v1h-1z/g)].map(([, x, y]) => `${x} ${y}`));
    const theirs = Array.from({ length: 29 }, (_, y) => Array.from({ length: 29 }, (_, x) => dark.has(`${x} ${y}`)));
    const { mask, text: said } = read(theirs);
    assert.deepEqual(inside(qrCode(said, mask)), theirs);
  });

  it('is drawn as one path, a bar for each run of dark modules', () => {
    const rows = qrCode('https://pair.example.com/add#x') ?? [];
    const drawn = rows.map((row) => row.map(() => false));
    for (const [, x = '', y = '', length = ''] of qrPath(rows).matchAll(/M(\d+) (\d+)h(\d+)v1h-\3z/g))
      for (let n = 0; n < Number(length); n += 1) (drawn[Number(y)] ?? [])[Number(x) + n] = true;
    assert.deepEqual(drawn, rows);
    assert.match(qrPath(rows), /^(M\d+ \d+h\d+v1h-\d+z)+$/);
  });
});
