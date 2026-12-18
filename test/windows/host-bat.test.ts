// The host.bat setup writes, run by the real cmd.exe of a Windows runner exactly as Chrome starts a batch host:
// `cmd.exe /d /s /c ""<host.bat>" chrome-extension://<id>/ --parent-window=0" < <in pipe> > <out pipe>`, its input and
// output redirected by cmd.exe to two named pipes, which are the test's here. The script runs a stand-in that echoes
// what it reads, from a profile folder with a space and a `%` in its name, and every byte the browser sends must come
// back unchanged: cmd.exe adds and reads nothing of them, and Node reads and writes the pipes cmd.exe opened raw.
// Skipped on any other system.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server, type Socket } from 'node:net';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { spawnOptions } from '../../src/platform/command.ts';
import { system32 } from '../../src/platform/system.ts';
import { encodeFrame } from '../../src/relay/frames.ts';
import { hostBat } from '../../src/setup/windows.ts';

const onWindows = { skip: process.platform !== 'win32' };

/** What a browser sends a host: a native message, every byte value (a NUL, CR and LF, Ctrl-Z, 0xFF), and text that
 * cmd.exe would expand or split if it ever read it, 64 KiB and more in all so the pipe fills more than once. */
function browserBytes(): Buffer {
  const message = encodeFrame({ event: 'hello', text: 'a\r\nb\n%PATH% !OS! ^& | > "quoted"' });
  const everyByte = Buffer.from(Array.from({ length: 256 }, (_, byte) => byte));
  return Buffer.concat([message, ...Array.from({ length: 256 }, () => everyByte), message]);
}

/** A named pipe the test holds, as Chrome holds its own: `onSocket` gets what cmd.exe opens on it. */
async function namedPipe(name: string, onSocket: (socket: Socket) => void): Promise<Server> {
  const server = createServer((socket) => {
    socket.on('error', () => {});
    onSocket(socket);
  });
  await new Promise<void>((done, fail) => {
    server.once('error', fail);
    server.listen(name, () => done());
  });
  return server;
}

/** What `promise` gives, or `'timed out'` after `ms`; the timer never outlives it. */
async function within<T>(promise: Promise<T>, ms: number): Promise<T | 'timed out'> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<'timed out'>((done) => {
        timer = setTimeout(() => done('timed out'), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

describe('host.bat, started as Chrome starts a native host', onWindows, () => {
  it("passes the browser's bytes to Node and back unchanged, from a folder with a space and a %", {
    timeout: 60_000,
  }, async () => {
    const temp = join(homedir(), 'AppData', 'Local', 'Temp');
    mkdirSync(temp, { recursive: true });
    const root = mkdtempSync(join(temp, 'tabrika-host-'));
    const servers: Server[] = [];
    try {
      const folder = join(root, 'Ann Lee%b', 'Tabrika');
      mkdirSync(folder, { recursive: true });
      const echo = join(folder, 'echo.mjs');
      writeFileSync(echo, 'process.stdin.pipe(process.stdout);\n');
      const made = hostBat(process.execPath, echo, process.env);
      assert.ok('text' in made, 'problem' in made ? made.problem : '');
      assert.ok(made.text.includes('Ann Lee%%b'), 'the % is doubled in the script');
      const script = join(folder, 'host.bat');
      writeFileSync(script, made.text);

      const sent = browserBytes();
      const id = randomBytes(8).toString('hex');
      const inPipe = `\\\\.\\pipe\\tabrika-test-in-${id}`;
      const outPipe = `\\\\.\\pipe\\tabrika-test-out-${id}`;
      // The browser's side: it writes its bytes, then closes once the host has read them all.
      servers.push(await namedPipe(inPipe, (socket) => socket.end(sent, () => socket.destroy())));
      const back: Buffer[] = [];
      let answered: () => void = () => {};
      const allBack = new Promise<void>((done) => {
        answered = done;
      });
      servers.push(
        await namedPipe(outPipe, (socket) => {
          socket.on('data', (chunk: Buffer) => back.push(chunk));
          socket.once('close', () => answered());
        }),
      );

      // Chrome's own command line, which Node passes as it is rather than quoting it again: /s takes off the first
      // quote and the last, leaving the quoted script, its arguments and the two redirections.
      const child = spawn(
        system32(process.env, 'cmd.exe'),
        [
          '/d',
          '/s',
          '/c',
          `""${script}" chrome-extension://abcdefghijklmnopabcdefghijklmnop/ --parent-window=0" < ${inPipe} > ${outPipe}`,
        ],
        spawnOptions({ stdio: ['ignore', 'pipe', 'pipe'], windowsVerbatimArguments: true }),
      );
      const said: Buffer[] = [];
      child.stdout?.on('data', (chunk: Buffer) => said.push(chunk));
      child.stderr?.on('data', (chunk: Buffer) => said.push(chunk));
      const code = new Promise<number | null>((done) => child.once('close', done));
      const ended = await within(Promise.all([code, allBack]), 30_000);
      if (ended === 'timed out') child.kill();
      const what = Buffer.concat(said).toString();
      assert.notEqual(ended, 'timed out', `cmd.exe and the host ended: ${what}`);
      assert.equal(await code, 0, what);
      assert.equal(what, '', 'cmd.exe said nothing of its own');
      const received = Buffer.concat(back);
      assert.equal(received.length, sent.length, 'as many bytes back as were sent');
      assert.ok(received.equals(sent), 'the same bytes, in order');
    } finally {
      for (const server of servers) server.close();
      rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    }
  });
});
