// Native messaging framing: each message is a 32-bit length in the machine's byte order (little-endian on every Mac),
// then that many bytes of UTF-8 JSON. The relay speaks it on its socket, so the host only pipes bytes.

/** Chrome refuses a message from the host to the extension above 1 MB, and then closes the host. */
export const MAX_TO_EXTENSION = 1024 * 1024;
/** Chrome sends at most 64 MiB to the host. */
const MAX_FROM_EXTENSION = 64 * 1024 * 1024;

export function encodeFrame(message: unknown): Buffer {
  const body = Buffer.from(JSON.stringify(message));
  if (body.length > MAX_TO_EXTENSION) throw new Error(`message of ${body.length} bytes is over Chrome's 1 MB limit`);
  const header = Buffer.alloc(4);
  header.writeUInt32LE(body.length);
  return Buffer.concat([header, body]);
}

/** Collects bytes as they arrive and returns each complete message. A large message is copied once, when complete. */
export class FrameReader {
  private chunks: Buffer[] = [];
  private size = 0;

  push(chunk: Buffer): unknown[] {
    this.chunks.push(chunk);
    this.size += chunk.length;
    const messages: unknown[] = [];
    for (let length = this.nextLength(); length !== undefined && this.size >= 4 + length; length = this.nextLength()) {
      const buffered = this.joined();
      messages.push(JSON.parse(buffered.subarray(4, 4 + length).toString()));
      const rest = buffered.subarray(4 + length);
      this.chunks = rest.length > 0 ? [rest] : [];
      this.size = rest.length;
    }
    return messages;
  }

  /** The length of the next message, once its 4-byte header is in. */
  private nextLength(): number | undefined {
    if (this.size < 4) return undefined;
    let [first] = this.chunks;
    if (first === undefined || first.length < 4) {
      first = this.joined();
      this.chunks = [first];
    }
    const length = first.readUInt32LE(0);
    if (length > MAX_FROM_EXTENSION) throw new Error(`frame of ${length} bytes is over the 64 MiB limit`);
    return length;
  }

  private joined(): Buffer {
    const [only] = this.chunks;
    return this.chunks.length === 1 && only ? only : Buffer.concat(this.chunks, this.size);
  }
}
