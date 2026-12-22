// What the driver writes and reads as files, with no browser: a path as the caller gave it (src/driver/files.ts), a
// PNG read, written and compared (png.ts), a WebM of frames the browser drew (webm.ts), and a recording's contact
// sheet (contact-sheet.ts).
import assert from 'node:assert/strict';
import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { deflateSync } from 'node:zlib';
import { ContactSheet, shrunk, timeText } from '../../src/driver/contact-sheet.ts';
import { defaultFile, fileError, load, pathFrom, save, streamed, writeSecret } from '../../src/driver/files.ts';
import { uploadPath } from '../../src/driver/more-input.ts';
import { compared, decodePng, encodePng, NotAPicture, type Picture } from '../../src/driver/png.ts';
import { TRACE_COMMANDS } from '../../src/driver/trace.ts';
import type { Tab } from '../../src/driver/types.ts';
import { vp8Of, Webm } from '../../src/driver/webm.ts';
import { callOf, sessionOf } from './fake-tab.ts';
import { webp } from './webp.ts';

let folder: string;
before(() => {
  folder = mkdtempSync(join(tmpdir(), 'tabrika-files-'));
});
after(() => rmSync(folder, { recursive: true, force: true }));

/** A picture of one colour, or of two halves. */
function picture(width: number, height: number, left: number[], right = left): Picture {
  const pixels = new Uint8Array(width * height * 4);
  for (let at = 0; at < width * height; at++) pixels.set([...(at % width < width / 2 ? left : right), 255], at * 4);
  return { width, height, pixels };
}

describe('a file of the caller', () => {
  it("is named from the caller's folder, and an empty name is no file", async () => {
    assert.equal(pathFrom('/a/b', 'c.pdf'), join('/a/b', 'c.pdf'));
    assert.equal(pathFrom('/a/b', '/c.pdf'), '/c.pdf');
    await assert.rejects(save('', 'x', { cwd: folder }), (error) => fileError(error).startsWith('No such file'));
    await assert.rejects(load('', folder), (error) => fileError(error).startsWith('No such file'));
    assert.equal(uploadPath('note.txt', '/a'), join('/a', 'note.txt'));
    assert.equal(uploadPath('~/note.txt', '/a', '/home/ana'), join('/home/ana', 'note.txt'));
    assert.equal(uploadPath('~ana/note.txt', '/a', '/home/ana'), join('/a', '~ana/note.txt'));
  });

  it('is written over one already there, in no folder of its making; a sign-in is for the person alone', async () => {
    await save('one.txt', 'first', { cwd: folder });
    await save('one.txt', 'second', { cwd: folder });
    assert.equal(readFileSync(join(folder, 'one.txt'), 'utf8'), 'second');
    await assert.rejects(save('none/one.txt', 'x', { cwd: folder }), (error) =>
      fileError(error).startsWith('No such file or directory'),
    );
    const own = defaultFile('traces', 'trace', 'json', 7, folder);
    assert.equal(own, join(folder, '.agent-browser', 'tmp', 'traces', 'trace-7.json'));
    await save(own, '{}', { cwd: folder, own: true });
    await save('state.json', '{}', { cwd: folder, secret: true });
    if (process.platform === 'win32') return;
    assert.equal(statSync(own).mode & 0o777, 0o600);
    assert.equal(statSync(join(folder, 'state.json')).mode & 0o777, 0o600);
  });

  it('that holds a secret is private from its first byte, over any file there, and follows no link', async () => {
    if (process.platform === 'win32') return;
    const at = (name: string) => join(folder, 'secrets', name);
    mkdirSync(join(folder, 'secrets'));
    writeFileSync(at('open.json'), 'old', { mode: 0o644 });
    await writeSecret(at('open.json'), 'new');
    assert.deepEqual([readFileSync(at('open.json'), 'utf8'), statSync(at('open.json')).mode & 0o777], ['new', 0o600]);
    writeFileSync(at('elsewhere'), 'kept');
    symlinkSync(at('elsewhere'), at('link.json'));
    await save('link.json', Buffer.from('secret'), { cwd: join(folder, 'secrets'), secret: true });
    assert.equal(readFileSync(at('elsewhere'), 'utf8'), 'kept');
    assert.deepEqual([lstatSync(at('link.json')).isFile(), readFileSync(at('link.json'), 'utf8')], [true, 'secret']);
    // what cannot be written leaves nothing behind
    mkdirSync(at('folder'));
    await assert.rejects(writeSecret(at('folder'), 'x'), (error) => fileError(error).startsWith('Is a directory'));
    await assert.rejects(writeSecret(at('none/x'), 'x'), (error) => fileError(error).startsWith('No such file'));
    assert.deepEqual(readdirSync(join(folder, 'secrets')).sort(), ['elsewhere', 'folder', 'link.json', 'open.json']);
  });

  it('that holds a secret is written on Windows as its other secrets are, over a file already there', async () => {
    const written: unknown[] = [];
    const windows = (...given: unknown[]) => written.push(given);
    await writeSecret('C:\\a\\s.json', Buffer.from('é'), { system: 'win32', windows });
    assert.deepEqual(written, [['C:\\a\\s.json', 'é', { replace: true }]]);
  });

  it("is never on another computer's shared folder: Windows would send it the person's sign-in", async () => {
    const shares = [
      '\\\\host\\share\\a.txt',
      '//host/share/a.txt',
      '\\\\?\\UNC\\host\\a',
      ' //host/share/a',
      '/\\host\\share',
    ];
    const refused = /is on a shared folder of another computer$/;
    for (const path of shares) {
      assert.throws(() => pathFrom(folder, path), refused);
      assert.throws(() => uploadPath(path, folder), refused);
      await assert.rejects(load(path, folder), refused);
      await assert.rejects(save(path, 'x', { cwd: folder }), refused);
      await assert.rejects(save(path, 'x', { cwd: folder, secret: true }), refused);
      assert.match(fileError(await load(path, folder).catch((error: unknown) => error)), refused);
    }
  });

  it('comes from the browser a piece at a time, and its stream is let go', async () => {
    const pieces = [
      { data: Buffer.from('%PDF').toString('base64'), base64Encoded: true, eof: false },
      { data: ' é', eof: false },
      { data: '', eof: true },
    ];
    const sent: string[] = [];
    const tab = {
      send: async (method: string) => {
        sent.push(method);
        return method === 'IO.read' ? (pieces.shift() ?? {}) : {};
      },
    } as unknown as Tab;
    assert.equal((await streamed(tab, 'h')).toString('utf8'), '%PDF é');
    assert.deepEqual(sent, ['IO.read', 'IO.read', 'IO.read', 'IO.close']);
  });
});

describe('a trace', () => {
  it('names the other tabs of the browser: it is for the person alone, and waits on no tab for good', async () => {
    const { session, sent } = sessionOf((method) => {
      if (method === 'Tracing.tracingComplete') return { stream: 'S1' };
      if (method === 'IO.read') return { data: '{"traceEvents":[{}]}', eof: true };
      return undefined;
    });
    writeFileSync(join(folder, 't.json'), 'old', { mode: 0o644 });
    for (const [kind, kept] of [
      ['trace', '✓ Trace saved to t.json\n'],
      ['profiler', '✓ Profile saved to t.json (1 events)\n'],
    ] as const) {
      await TRACE_COMMANDS[kind]?.run(callOf(['start'], {}, folder), session);
      assert.equal((await TRACE_COMMANDS[kind]?.run(callOf(['stop', 't.json'], {}, folder), session))?.stdout, kept);
      if (process.platform !== 'win32') assert.equal(statSync(join(folder, 't.json')).mode & 0o777, 0o600);
    }
    const waits = sent.filter(({ method }) => /^(Tracing|IO\.read)/.test(method));
    assert.ok(waits.length >= 6 && waits.every(({ timeoutMs }) => timeoutMs !== undefined));
  });

  it('that could not be written is kept until a file holds it, and no other starts over it', async () => {
    const { session, sent } = sessionOf((method) => {
      if (method === 'Tracing.tracingComplete') return { stream: 'S1' };
      if (method === 'IO.read') return { data: '{"traceEvents":[{}]}', eof: true };
      return undefined;
    });
    const trace = (...words: string[]) => TRACE_COMMANDS.trace?.run(callOf(words, {}, folder), session);
    await trace('start');
    await assert.rejects(async () => trace('stop', join('none', 'kept.json')), /^Error: Failed to write trace to /);
    await assert.rejects(async () => trace('start'), /in no file yet: trace stop <path>$/);
    assert.equal((await trace('stop', 'kept.json'))?.stdout, '✓ Trace saved to kept.json\n');
    assert.equal(readFileSync(join(folder, 'kept.json'), 'utf8'), '{"traceEvents":[{}]}');
    assert.equal(sent.filter(({ method }) => method === 'Tracing.end').length, 1);
    await assert.rejects(async () => trace('stop'), /^Error: No tracing in progress$/);
    assert.equal((await trace('start'))?.status, 0);
  });
});

/** A PNG of one row filter, colour type and depth, as other tools save them. */
function png(kind: number, depth: number, width: number, rows: number[][], extra: [string, number[]][] = []): Buffer {
  const blank = encodePng(picture(1, 1, [0, 0, 0]));
  const chunk = (name: string, body: Uint8Array) => {
    const out = Buffer.alloc(body.length + 12);
    out.writeUInt32BE(body.length, 0);
    out.write(name, 4, 'latin1');
    out.set(body, 8);
    return out;
  };
  const head = Buffer.alloc(13);
  head.writeUInt32BE(width, 0);
  head.writeUInt32BE(rows.length, 4);
  head.set([depth, kind], 8);
  return Buffer.concat([
    blank.subarray(0, 8),
    chunk('IHDR', head),
    ...extra.map(([name, body]) => chunk(name, Uint8Array.from(body))),
    chunk('IDAT', deflateSync(Uint8Array.from(rows.flat()))),
    chunk('IEND', new Uint8Array()),
  ]);
}

describe('a PNG', () => {
  it('is read as it was written, whatever its colours and its row filters', () => {
    const drawn = picture(5, 3, [10, 20, 30], [200, 100, 0]);
    assert.deepEqual(decodePng(encodePng(drawn)), drawn);
    const read = (bytes: Buffer) => [...decodePng(bytes).pixels];
    // red green blue, each row told from its left, from above, from both, and by the nearest of them
    const rows = [
      [1, 10, 20, 30, 1, 1, 1],
      [2, 1, 1, 1, 1, 1, 1],
      [3, 5, 5, 5, 5, 5, 5],
      [4, 1, 1, 1, 1, 1, 1],
    ];
    assert.deepEqual(read(png(2, 8, 2, rows)), [
      ...[10, 20, 30, 255, 11, 21, 31, 255],
      ...[11, 21, 31, 255, 12, 22, 32, 255],
      ...[10, 15, 20, 255, 16, 23, 31, 255],
      ...[11, 16, 21, 255, 17, 24, 32, 255],
    ]);
    // a palette of two colours with one see-through, a pixel a bit; and grey of sixteen bits with its opacity
    const palette: [string, number[]][] = [
      ['PLTE', [1, 2, 3, 4, 5, 6]],
      ['tRNS', [9]],
    ];
    assert.deepEqual(read(png(3, 1, 2, [[0, 0b01000000]], palette)), [1, 2, 3, 9, 4, 5, 6, 255]);
    assert.deepEqual(read(png(4, 16, 1, [[0, 7, 0, 128, 0]])), [7, 7, 7, 128]);
  });

  it('says what it cannot read, and never opens one of a size it does not hold', () => {
    assert.throws(() => decodePng(Buffer.from('hello')), /The image format could not be determined/);
    const short = png(2, 8, 2, [[0, 1, 2, 3, 4, 5, 6]]);
    short.writeUInt32BE(100, 8 + 8 + 4);
    assert.throws(() => decodePng(short), NotAPicture);
    short.writeUInt32BE(0x7fffffff, 8 + 8);
    assert.throws(() => decodePng(short), NotAPicture);
  });

  it('is compared pixel by pixel: how many moved more than the threshold lets, drawn in red', () => {
    const before = picture(4, 1, [255, 255, 255]);
    const after = picture(4, 1, [255, 255, 255], [250, 255, 255]);
    assert.deepEqual([compared(before, after, 0).different, compared(before, after, 0.1).different], [2, 0]);
    const red = compared(before, picture(4, 1, [255, 255, 255], [255, 0, 0]), 0.1);
    assert.deepEqual([red.different, red.total], [2, 4]);
    assert.deepEqual([...red.drawn.pixels.slice(8, 12)], [255, 0, 0, 255]);
  });
});

/** The elements of an EBML file in their order, as `id size`, those of the ones that hold others inside them. */
function elements(bytes: Buffer): { id: string; at: number; body: Buffer }[] {
  const holds = new Set([
    '1a45dfa3',
    '18538067',
    '1549a966',
    '1654ae6b',
    'ae',
    'e0',
    '1f43b675',
    '1c53bb6b',
    'bb',
    'b7',
  ]);
  const found: { id: string; at: number; body: Buffer }[] = [];
  for (let at = 0; at < bytes.length; ) {
    const idLength = Math.clz32(bytes[at] ?? 0) - 23;
    const id = bytes.toString('hex', at, at + idLength);
    const size = Number(bytes.readBigUInt64BE(at + idLength) & ((1n << 56n) - 1n));
    const from = at + idLength + 8;
    found.push({ id, at, body: bytes.subarray(from, from + size) });
    at = holds.has(id) ? from : from + size;
  }
  return found;
}

describe('a WebM', () => {
  it('holds the frames of the pictures it was given, their times, its length and an index', async () => {
    const drawn = vp8Of(webp(64, 48, 1));
    assert.deepEqual([drawn?.width, drawn?.height, drawn?.frame.length], [64, 48, 30]);
    assert.equal(vp8Of(Buffer.from('RIFF0000WEBPVP8L')), undefined);
    assert.equal(vp8Of(encodePng(picture(1, 1, [0, 0, 0]))), undefined);
    const path = join(folder, 'a.webm');
    const video = await Webm.create(path, 64, 48);
    await video.add(drawn?.frame ?? Buffer.alloc(0), 0);
    await video.add(drawn?.frame ?? Buffer.alloc(0), 1500);
    await video.add(drawn?.frame ?? Buffer.alloc(0), 2500);
    await video.finish(3000);
    const bytes = readFileSync(path);
    const all = elements(bytes);
    const of = (id: string) => all.filter((each) => each.id === id).map(({ body }) => body);
    assert.equal(of('4282')[0]?.toString(), 'webm');
    assert.equal(of('86')[0]?.toString(), 'V_VP8');
    assert.equal(of('4489')[0]?.readDoubleBE(), 3000);
    assert.deepEqual(
      [of('b0')[0], of('ba')[0]].map((size) => size?.readBigUInt64BE()),
      [64n, 48n],
    );
    // two clusters, at 0 and 2.5 s, and the frames' times in them
    assert.deepEqual(
      of('e7').map((time) => time.readBigUInt64BE()),
      [0n, 2500n],
    );
    assert.deepEqual(
      of('a3').map((block) => [block.readInt16BE(1), block.length]),
      [
        [0, 34],
        [1500, 34],
        [0, 34],
      ],
    );
    // the segment ends with the file, and the index points at the clusters
    const segment = all.find(({ id }) => id === '18538067');
    const body = (segment?.at ?? 0) + 12;
    assert.equal(segment?.body.length, bytes.length - body);
    assert.deepEqual(
      of('f1').map((at) =>
        bytes.toString('hex', body + Number(at.readBigUInt64BE()), body + Number(at.readBigUInt64BE()) + 4),
      ),
      ['1f43b675', '1f43b675'],
    );
  });
});

describe('a WebM that is still written', () => {
  it('has its first frames in the file after a while, though no other comes', async () => {
    const path = join(folder, 'still.webm');
    const frame = vp8Of(webp(64, 48, 1))?.frame ?? Buffer.alloc(0);
    const frames = () =>
      elements(readFileSync(path))
        .filter(({ id }) => id === 'a3')
        .map(({ body }) => body.length);
    const video = await Webm.create(path, 64, 48);
    await video.add(frame, 0);
    await video.settle(1999);
    assert.deepEqual(frames(), []);
    await video.settle(2000);
    assert.deepEqual(frames(), [34]);
    await video.add(frame, 5000);
    // two that write at once keep their places
    await Promise.all([video.settle(7000), video.finish(8000)]);
    assert.deepEqual(frames(), [34, 34]);
  });
});

describe('a contact sheet', () => {
  it('keeps the moments enough of the page changed, each under its time', () => {
    assert.equal(timeText(3_723_045), '01:02:03.045');
    const small = shrunk(picture(1280, 4, [10, 10, 10], [30, 30, 30]), 640);
    assert.deepEqual([small.width, small.height, small.pixels[0], small.pixels.at(-2)], [640, 2, 10, 30]);
    const white = encodePng(picture(20, 10, [255, 255, 255]));
    const half = encodePng(picture(20, 10, [255, 255, 255], [0, 0, 0]));
    const sheet = new ContactSheet(0.05);
    assert.equal(sheet.drawn(), undefined);
    assert.equal(sheet.wants(0), true);
    sheet.saw(white, 0);
    assert.deepEqual([sheet.wants(100), sheet.wants(300)], [false, true]);
    sheet.saw(white, 300);
    sheet.saw(half, 600);
    const drawn = sheet.drawn();
    assert.equal(drawn?.frames, 2);
    const { width, height } = decodePng(drawn?.png ?? Buffer.alloc(0));
    assert.deepEqual([width, height], [8 + 2 * 28, 8 + 24 + 10 + 8]);
  });
});
