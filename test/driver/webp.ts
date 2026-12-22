// A picture as the browser gives one for a video (src/driver/record.ts), for the tests with no browser.

/** A WebP file as the browser gives one: a VP8 key frame of this size, after a chunk of an odd length. */
export function webp(width: number, height: number, fill: number): Buffer {
  const frame = Buffer.concat([Buffer.from([0x10, 0, 0, 0x9d, 0x01, 0x2a]), Buffer.alloc(4), Buffer.alloc(20, fill)]);
  frame.writeUInt16LE(width, 6);
  frame.writeUInt16LE(height | 0x4000, 8);
  const chunk = (name: string, body: Buffer) => {
    const head = Buffer.alloc(8, name, 'latin1');
    head.writeUInt32LE(body.length, 4);
    return Buffer.concat([head, body, Buffer.alloc(body.length % 2)]);
  };
  const body = Buffer.concat([Buffer.from('WEBP'), chunk('ICCP', Buffer.alloc(3)), chunk('VP8 ', frame)]);
  const head = Buffer.alloc(8, 'RIFF', 'latin1');
  head.writeUInt32LE(body.length, 4);
  return Buffer.concat([head, body]);
}
