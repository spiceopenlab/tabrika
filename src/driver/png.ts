// PNG pictures as rows of pixels, and back, on Node's own zlib: what comparing two screenshots and drawing their
// differences needs. It reads the pictures Chrome draws and the ones other tools save (grey, colours, a palette, with or
// without transparency), each pixel as red, green, blue and opacity; an interlaced one is refused.
import { crc32, deflateSync, inflateSync } from 'node:zlib';

/** A picture: four bytes a pixel, its rows from the top. */
export interface Picture {
  width: number;
  height: number;
  pixels: Uint8Array;
}

/** Bytes that are no PNG, or one this cannot read; the message says which. */
export class NotAPicture extends Error {}

const SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
/** The most pixels a picture may have: a page of 30,000 by 8,000. */
const MOST_PIXELS = 240_000_000;
/** How many values a pixel has, by the PNG's colour type. */
const CHANNELS: Readonly<Record<number, number>> = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

/** The picture a row was saved as a difference from: the pixel on its left, the one above, or both (Paeth). */
function unfiltered(kind: number, row: Uint8Array, above: Uint8Array | undefined, step: number): void {
  for (let at = 0; at < row.length; at++) {
    const left = at >= step ? (row[at - step] ?? 0) : 0;
    const up = above?.[at] ?? 0;
    let add = 0;
    if (kind === 1) add = left;
    else if (kind === 2) add = up;
    else if (kind === 3) add = (left + up) >> 1;
    else if (kind === 4) {
      const corner = at >= step ? (above?.[at - step] ?? 0) : 0;
      const guess = left + up - corner;
      const [toLeft, toUp, toCorner] = [Math.abs(guess - left), Math.abs(guess - up), Math.abs(guess - corner)];
      add = toLeft <= toUp && toLeft <= toCorner ? left : toUp <= toCorner ? up : corner;
    }
    row[at] = ((row[at] ?? 0) + add) & 0xff;
  }
}

/** Reads a PNG. */
export function decodePng(bytes: Buffer): Picture {
  if (bytes.length < 8 || !bytes.subarray(0, 8).equals(SIGNATURE)) {
    throw new NotAPicture('The image format could not be determined');
  }
  let head: { width: number; height: number; depth: number; kind: number } | undefined;
  let palette: Buffer | undefined;
  let opacity: Buffer | undefined;
  const data: Buffer[] = [];
  for (let at = 8; at + 12 <= bytes.length; ) {
    const size = bytes.readUInt32BE(at);
    const name = bytes.toString('latin1', at + 4, at + 8);
    const body = bytes.subarray(at + 8, at + 8 + size);
    if (name === 'IHDR' && body.length >= 13) {
      if (body[12] !== 0) throw new NotAPicture('an interlaced PNG is not read here');
      head = {
        width: body.readUInt32BE(0),
        height: body.readUInt32BE(4),
        depth: body.readUInt8(8),
        kind: body.readUInt8(9),
      };
    } else if (name === 'PLTE') palette = body;
    else if (name === 'tRNS') opacity = body;
    else if (name === 'IDAT') data.push(body);
    else if (name === 'IEND') break;
    at += 12 + size;
  }
  const channels = head === undefined ? undefined : CHANNELS[head.kind];
  if (head === undefined || channels === undefined || ![1, 2, 4, 8, 16].includes(head.depth)) {
    throw new NotAPicture('the PNG has no header this can read');
  }
  const { width, height, depth, kind } = head;
  if (width * height === 0 || width * height > MOST_PIXELS) throw new NotAPicture(`a PNG of ${width}x${height} pixels`);
  const rowBytes = Math.ceil((width * channels * depth) / 8);
  let raw: Buffer;
  try {
    raw = inflateSync(Buffer.concat(data), { maxOutputLength: (rowBytes + 1) * height });
  } catch {
    throw new NotAPicture('the PNG is damaged');
  }
  if (raw.length < (rowBytes + 1) * height) throw new NotAPicture('the PNG ends too soon');
  const step = Math.max(1, (channels * depth) >> 3);
  const pixels = new Uint8Array(width * height * 4);
  let above: Uint8Array | undefined;
  for (let y = 0; y < height; y++) {
    const from = y * (rowBytes + 1);
    const row = raw.subarray(from + 1, from + 1 + rowBytes);
    unfiltered(raw[from] ?? 0, row, above, step);
    above = row;
    /** One value of the row, by its place; a value of fewer than eight bits is read out of its byte. */
    const value = (at: number): number => {
      if (depth === 8) return row[at] ?? 0;
      if (depth === 16) return row[at * 2] ?? 0;
      const bits = ((row[(at * depth) >> 3] ?? 0) >> (8 - depth - ((at * depth) & 7))) & ((1 << depth) - 1);
      return kind === 3 ? bits : Math.round((bits * 255) / ((1 << depth) - 1));
    };
    for (let x = 0; x < width; x++) {
      const to = (y * width + x) * 4;
      const at = x * channels;
      if (kind === 3) {
        const entry = value(x);
        for (let part = 0; part < 3; part++) pixels[to + part] = palette?.[entry * 3 + part] ?? 0;
        pixels[to + 3] = opacity?.[entry] ?? 255;
      } else {
        const colours = kind === 2 || kind === 6;
        for (let part = 0; part < 3; part++) pixels[to + part] = value(at + (colours ? part : 0));
        pixels[to + 3] = kind === 6 ? value(at + 3) : kind === 4 ? value(at + 1) : 255;
      }
    }
  }
  return { width, height, pixels };
}

function chunk(name: string, body: Uint8Array): Buffer {
  const named = Buffer.concat([Buffer.from(name, 'latin1'), body]);
  const out = Buffer.alloc(named.length + 8);
  out.writeUInt32BE(body.length, 0);
  named.copy(out, 4);
  out.writeUInt32BE(crc32(named), named.length + 4);
  return out;
}

/** Writes a picture as a PNG. */
export function encodePng({ width, height, pixels }: Picture): Buffer {
  const head = Buffer.alloc(13);
  head.writeUInt32BE(width, 0);
  head.writeUInt32BE(height, 4);
  head.writeUInt8(8, 8);
  head.writeUInt8(6, 9);
  // each row as its difference from the one above, which a page's flat colours make small
  const rows = Buffer.alloc((width * 4 + 1) * height);
  for (let y = 0; y < height; y++) {
    const from = y * width * 4;
    const to = y * (width * 4 + 1);
    rows[to] = 2;
    for (let at = 0; at < width * 4; at++) {
      const up = y === 0 ? 0 : (pixels[from - width * 4 + at] ?? 0);
      rows[to + 1 + at] = ((pixels[from + at] ?? 0) - up) & 0xff;
    }
  }
  return Buffer.concat([
    SIGNATURE,
    chunk('IHDR', head),
    chunk('IDAT', deflateSync(rows)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

/** The farthest two colours can be apart: black from white. */
const FARTHEST = Math.sqrt(3) * 255;

/** How two pictures of one size differ: how many pixels, and a picture of it, the changed ones red on the faded first.
 * A pixel counts as changed when its colour moved by more than `threshold`, a part of the way from black to white; at
 * 0, when it moved at all. */
export function compared(
  before: Picture,
  after: Picture,
  threshold: number,
): { different: number; total: number; drawn: Picture } {
  const total = after.width * after.height;
  const drawn = new Uint8Array(total * 4);
  const most = (threshold * FARTHEST) ** 2;
  let different = 0;
  for (let at = 0; at < total * 4; at += 4) {
    let moved = 0;
    for (let part = 0; part < 3; part++) {
      moved += ((before.pixels[at + part] ?? 0) - (after.pixels[at + part] ?? 0)) ** 2;
    }
    drawn[at + 3] = 255;
    if (moved > most) {
      different++;
      drawn[at] = 255;
    } else {
      const grey = ((before.pixels[at] ?? 0) + (before.pixels[at + 1] ?? 0) + (before.pixels[at + 2] ?? 0)) / 3;
      drawn.fill(Math.round(255 - (255 - grey) * 0.3), at, at + 3);
    }
  }
  return { different, total, drawn: { width: after.width, height: after.height, pixels: drawn } };
}
