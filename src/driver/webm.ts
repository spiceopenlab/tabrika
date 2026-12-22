// A WebM video written a picture at a time, with no encoder: each picture is a whole VP8 frame, which is what a lossy
// WebP file holds, so what the browser draws goes into the video as it is. The file is written as it grows, and is
// readable at every moment: an unknown length while it is being written, then its real one, how long it lasts and an
// index to seek by, once it ends. Only what WebM asks for is written: a header, one video track, and clusters of
// frames, each with the time it was seen.
import { type FileHandle, open } from 'node:fs/promises';

/** A piece of EBML: its id, then its size, then its bytes. */
function element(id: number, body: Uint8Array): Buffer {
  return Buffer.concat([idOf(id), sizeOf(body.length), body]);
}

/** An element's id, as written: its own bytes say how long it is. */
function idOf(id: number): Buffer {
  const hex = id.toString(16);
  return Buffer.from(hex.length % 2 === 0 ? hex : `0${hex}`, 'hex');
}

/** A size in eight bytes, the first of which says so. */
function sizeOf(size: number): Buffer {
  const bytes = Buffer.alloc(8);
  bytes.writeBigUInt64BE((1n << 56n) | BigInt(size));
  return bytes;
}

/** The size of something still being written. */
const UNKNOWN = Buffer.from([0x01, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff]);

function number(id: number, value: number): Buffer {
  const bytes = Buffer.alloc(8);
  bytes.writeBigUInt64BE(BigInt(Math.round(value)));
  return element(id, bytes);
}

const text = (id: number, value: string): Buffer => element(id, Buffer.from(value, 'utf8'));

function float(id: number, value: number): Buffer {
  const bytes = Buffer.alloc(8);
  bytes.writeDoubleBE(value);
  return element(id, bytes);
}

const HEADER = element(
  0x1a45dfa3,
  Buffer.concat([
    number(0x4286, 1), // EBMLVersion
    number(0x42f7, 1), // EBMLReadVersion
    number(0x42f2, 4), // EBMLMaxIDLength
    number(0x42f3, 8), // EBMLMaxSizeLength
    text(0x4282, 'webm'), // DocType
    number(0x4287, 2), // DocTypeVersion
    number(0x4285, 2), // DocTypeReadVersion
  ]),
);
const SEGMENT = idOf(0x18538067);
const CLUSTER = 0x1f43b675;
/** How much time a cluster holds: a frame's own time in it has sixteen bits of milliseconds, and an index entry each
 * keeps seeking quick. */
const CLUSTER_MS = 2000;

/** How long the video lasts, in milliseconds: written as it starts, and again once it is known. */
const info = (durationMs: number): Buffer =>
  element(
    0x1549a966,
    Buffer.concat([
      number(0x2ad7b1, 1_000_000), // TimecodeScale: milliseconds
      float(0x4489, durationMs), // Duration
      text(0x4d80, 'tabrika'), // MuxingApp
      text(0x5741, 'tabrika'), // WritingApp
    ]),
  );

const tracks = (width: number, height: number): Buffer =>
  element(
    0x1654ae6b,
    element(
      0xae,
      Buffer.concat([
        number(0xd7, 1), // TrackNumber
        number(0x73c5, 1), // TrackUID
        number(0x83, 1), // TrackType: video
        number(0x9c, 0), // FlagLacing
        text(0x86, 'V_VP8'), // CodecID
        element(0xe0, Buffer.concat([number(0xb0, width), number(0xba, height)])),
      ]),
    ),
  );

/** A frame of a cluster: every one is a whole picture, so any may be sought to. */
function block(frame: Uint8Array, sinceMs: number): Buffer {
  const head = Buffer.alloc(4);
  head.writeUInt8(0x81, 0); // track 1
  head.writeInt16BE(sinceMs, 1);
  head.writeUInt8(0x80, 3); // a key frame
  return element(0xa3, Buffer.concat([head, frame]));
}

/** The VP8 frame in a WebP picture, and its size; undefined for a picture with none (a lossless one). */
export function vp8Of(webp: Buffer): { frame: Buffer; width: number; height: number } | undefined {
  if (webp.toString('latin1', 0, 4) !== 'RIFF' || webp.toString('latin1', 8, 12) !== 'WEBP') return undefined;
  for (let at = 12; at + 8 <= webp.length; ) {
    const size = webp.readUInt32LE(at + 4);
    if (webp.toString('latin1', at, at + 4) === 'VP8 ') {
      const frame = webp.subarray(at + 8, at + 8 + size);
      // a key frame: three bytes of its own, the start code, then its width and height in fourteen bits each
      if (frame.length < 10 || frame.readUIntBE(3, 3) !== 0x9d012a) return undefined;
      return { frame, width: frame.readUInt16LE(6) & 0x3fff, height: frame.readUInt16LE(8) & 0x3fff };
    }
    at += 8 + size + (size % 2);
  }
  return undefined;
}

/** A video being written. */
export class Webm {
  private readonly file: FileHandle;
  private readonly infoAt: number;
  private readonly bodyAt: number;
  private end: number;
  private cluster: { start: number; blocks: Buffer[] } | undefined;
  private readonly index: { ms: number; at: number }[] = [];
  /** The last write asked for: each waits for the one before it, as its place in the file follows that one's. */
  private written: Promise<void> = Promise.resolve();

  private constructor(file: FileHandle, infoAt: number, bodyAt: number, end: number) {
    this.file = file;
    this.infoAt = infoAt;
    this.bodyAt = bodyAt;
    this.end = end;
  }

  /** Starts a video in a file, over one already there. */
  static async create(path: string, width: number, height: number): Promise<Webm> {
    const file = await open(path, 'w');
    try {
      const bodyAt = HEADER.length + SEGMENT.length + UNKNOWN.length;
      const start = Buffer.concat([HEADER, SEGMENT, UNKNOWN, info(0), tracks(width, height)]);
      await file.write(start, 0, start.length, 0);
      return new Webm(file, bodyAt, bodyAt, start.length);
    } catch (error) {
      await file.close();
      throw error;
    }
  }

  /** Adds a picture seen this long after the video began. */
  async add(frame: Uint8Array, ms: number): Promise<void> {
    const at = Math.round(ms);
    if (this.cluster !== undefined && at - this.cluster.start >= CLUSTER_MS) await this.flush();
    this.cluster ??= { start: at, blocks: [] };
    this.cluster.blocks.push(block(frame, at - this.cluster.start));
  }

  /** Writes the pictures added so far once the first of them is this old, whatever comes after: a page that stands still
   * adds none, and what is not in the file goes with the program. */
  async settle(ms: number, after = CLUSTER_MS): Promise<void> {
    if (this.cluster !== undefined && ms - this.cluster.start >= after) await this.flush();
  }

  /** Ends the video, which lasted this long. */
  async finish(durationMs: number): Promise<void> {
    try {
      await this.flush();
      const cues = element(
        0x1c53bb6b,
        Buffer.concat(
          this.index.map(({ ms, at }) =>
            element(
              0xbb,
              Buffer.concat([
                number(0xb3, ms), // CueTime
                element(0xb7, Buffer.concat([number(0xf7, 1), number(0xf1, at)])), // the track, and where
              ]),
            ),
          ),
        ),
      );
      if (this.index.length > 0) await this.append(cues);
      const lasting = info(durationMs);
      await this.file.write(lasting, 0, lasting.length, this.infoAt);
      const size = sizeOf(this.end - this.bodyAt);
      await this.file.write(size, 0, size.length, this.bodyAt - size.length);
    } finally {
      await this.file.close();
    }
  }

  private flush(): Promise<void> {
    const cluster = this.cluster;
    this.cluster = undefined;
    const turn = this.written.then(async () => {
      if (cluster === undefined) return;
      this.index.push({ ms: cluster.start, at: this.end - this.bodyAt });
      await this.append(element(CLUSTER, Buffer.concat([number(0xe7, cluster.start), ...cluster.blocks])));
    });
    this.written = turn.catch(() => {});
    return turn;
  }

  private async append(bytes: Buffer): Promise<void> {
    await this.file.write(bytes, 0, bytes.length, this.end);
    this.end += bytes.length;
  }
}
