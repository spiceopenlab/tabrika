// A pairing's files on the person's computer (0.15.0): the uploads its agent sends, saved in the pairing's own folder
// under caps, the rule that its upload names only those files, and the bytes of its downloads. Every file is made for
// the test in a temporary folder; asserts compare bytes as booleans, and print none.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { request, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { Readable } from 'node:stream';
import { after, describe, it } from 'node:test';
import { Downloads, nameRefusal, sentPaths, Uploads, uploadFolder, uploadsRoot } from '../src/relay/files.ts';
import { Relay } from '../src/relay/relay.ts';
import {
  AgentClient,
  AUTH,
  answer,
  ask,
  bearer,
  CRM,
  type Ctx,
  call,
  connected,
  FakeExtension,
  freePort,
  HOUR,
  INSTALL,
  MAIL,
  NO_OS_CHECK,
  opened,
  post,
  scoped,
  type TestRelay,
  TOKEN,
  tabOf,
  taken,
  until,
  withRelay,
} from './helpers.ts';

const UPLOAD = 'tabrika: my-agent uploads only files it sent: run tabrika upload, which sends them';
const folders: string[] = [];
after(() => {
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
});

/** A pairing of `agent` on crm.example.com (Write) and mail.example.com (Read), allowed by the person. */
async function pairAs(ctx: Ctx, agent: string, tabId: number): Promise<{ id: string; token: string }> {
  const link = await ask(ctx.relay, { agent, sites: [CRM, MAIL] });
  await opened(ctx.brave, link, tabId);
  answer(ctx.brave, link, { sites: [CRM, MAIL], forMs: HOUR });
  const body = await taken(ctx.relay, link);
  return { id: link.id, token: String(body.token) };
}

/** `PUT /files/<agent>?name=<name>` with these bytes; `name` goes in the address as it is given, `from` (the file's path
 * on the agent's computer) encoded. */
const put = (
  relay: TestRelay,
  agent: string,
  name: string,
  bytes: Uint8Array,
  headers: Record<string, string>,
  from?: string,
) =>
  call(relay, `/files/${agent}?name=${name}${from === undefined ? '' : `&from=${encodeURIComponent(from)}`}`, {
    method: 'PUT',
    headers,
    body: new Uint8Array(bytes),
  });

/** `PUT /files/<agent>?name=<name>` with these bytes, read as the agent's command does: its status, or `cut` when the
 * relay cut the connection before it answered. */
function putOrCut(relay: TestRelay, agent: string, name: string, bytes: Buffer, token: string) {
  return new Promise<number | 'cut'>((resolve) => {
    const sent = request(
      {
        host: '127.0.0.1',
        port: relay.config.port,
        method: 'PUT',
        path: `/files/${agent}?name=${name}`,
        headers: { ...bearer(token), 'content-length': bytes.length },
      },
      (response) => {
        response.resume();
        resolve(response.statusCode ?? 0);
      },
    );
    sent.on('error', () => resolve('cut'));
    sent.end(bytes);
  });
}

/** The files under a pairing's upload folder, each as `<its own folder>/<name>`. */
function filesIn(folder: string): string[] {
  if (!existsSync(folder)) return [];
  return readdirSync(folder).flatMap((own) => readdirSync(join(folder, own)).map((name) => `${own}/${name}`));
}

/** An upload that sends `bytes` and then nothing more, until the returned function ends it. */
function slowUpload(relay: TestRelay, agent: string, token: string, bytes: Buffer) {
  const sent = request({
    host: '127.0.0.1',
    port: relay.config.port,
    method: 'PUT',
    path: `/files/${agent}?name=slow.bin`,
    headers: { ...bearer(token), 'content-length': bytes.length * 10 },
  });
  const ended = new Promise<number | 'cut'>((resolve) => {
    sent.on('response', (response) => {
      response.resume();
      resolve(response.statusCode ?? 0);
    });
    sent.on('error', () => resolve('cut'));
  });
  sent.write(bytes);
  return { ended, stop: () => sent.destroy() };
}

describe("a pairing's uploads (AT11)", () => {
  it('saves a file in its own folder, mode 600, refuses bad names, each cap and another connection, and ends with the pairing', () =>
    withRelay({ uploads: { fileBytes: 4096, pairingBytes: 6144, pairingFiles: 3 } }, async (ctx) => {
      const p1 = await pairAs(ctx, 'qa-remote', 70);
      const p2 = await pairAs(ctx, 'other-agent', 71);
      const folder = uploadFolder(ctx.relay.config.home, p1.id);
      const bytes = randomBytes(2048);
      const saved = await put(ctx.relay, 'qa-remote', 'report.pdf', bytes, bearer(p1.token));
      assert.equal(saved.status, 201, JSON.stringify(saved.body));
      const path = String(saved.body.path);
      assert.match(relative(folder, path), /^[0-9a-f]{16}\/report\.pdf$/);
      assert.ok(readFileSync(path).equals(bytes), 'the bytes sent');
      assert.equal(statSync(path).mode & 0o777, 0o600);
      for (const each of [join(ctx.relay.config.home, 'uploads'), folder, join(path, '..')]) {
        assert.equal(statSync(each).mode & 0o777, 0o700, each);
      }

      const reserved = ['CON .txt', 'CONIN$', 'conout$.log'].map(encodeURIComponent);
      for (const name of [
        '%2e%2e%2fx',
        encodeURIComponent('a\\b'),
        'CON',
        'name.',
        'nul.txt',
        'a%3Ab',
        '',
        ...reserved,
      ]) {
        const refused = await put(ctx.relay, 'qa-remote', name, bytes, bearer(p1.token));
        assert.equal(refused.status, 400, name);
      }
      assert.equal(nameRefusal('a'.repeat(201))?.includes('200 characters'), true);
      assert.equal(nameRefusal('a'.repeat(200)), undefined);
      assert.equal(nameRefusal('bell\u0007.pdf')?.includes('control character'), true);

      // a file past its cap, then the pairing's bytes, then its files: 413, and no file left
      const tooBig = await put(ctx.relay, 'qa-remote', 'big.bin', randomBytes(5000), bearer(p1.token));
      assert.equal(tooBig.status, 413);
      assert.equal((await put(ctx.relay, 'qa-remote', 'b.bin', randomBytes(3000), bearer(p1.token))).status, 201);
      const overPairing = await put(ctx.relay, 'qa-remote', 'c.bin', randomBytes(2000), bearer(p1.token));
      assert.equal(overPairing.status, 413);
      assert.match(String(overPairing.body.error), /in all/);
      assert.equal((await put(ctx.relay, 'qa-remote', 'd.bin', randomBytes(100), bearer(p1.token))).status, 201);
      const overFiles = await put(ctx.relay, 'qa-remote', 'e.bin', randomBytes(10), bearer(p1.token));
      assert.equal(overFiles.status, 413);
      assert.match(String(overFiles.body.error), /at most 3 files/);
      assert.deepEqual(
        filesIn(folder)
          .map((file) => file.slice(17))
          .sort(),
        ['b.bin', 'd.bin', 'report.pdf'],
      );

      // another pairing's connection, the relay token, and a pairing's upload as the web-only agent's
      assert.equal((await put(ctx.relay, 'qa-remote', 'x.pdf', bytes, bearer(p2.token))).status, 403);
      assert.equal((await put(ctx.relay, 'qa-remote', 'x.pdf', bytes, AUTH)).status, 403);
      assert.equal((await put(ctx.relay, 'local-agent', 'x.pdf', bytes, AUTH)).status, 403);
      const webOnly = await call(ctx.relay, `/files/qa-remote?name=x.pdf&web=only`, {
        method: 'PUT',
        headers: bearer(p1.token),
        body: bytes,
      });
      assert.equal(webOnly.status, 403);
      assert.equal(filesIn(folder).length, 3);

      // the pairing ends: its folder goes; the other pairing's stays
      const other = await put(ctx.relay, 'other-agent', 'mine.pdf', bytes, bearer(p2.token));
      assert.equal(other.status, 201);
      assert.deepEqual((await post(ctx.relay, '/unpair/qa-remote', undefined, AUTH)).body, { ended: 1 });
      await until(() => !existsSync(folder) || undefined, 'its folder removed');
      assert.ok(existsSync(String(other.body.path)), "the other pairing's file stays");
    }));

  it('deletes a partial file when its body stalls, or when its pairing ends first', () =>
    withRelay({ uploads: { stallMs: 300 } }, async (ctx) => {
      const p1 = await pairAs(ctx, 'qa-remote', 70);
      const folder = uploadFolder(ctx.relay.config.home, p1.id);
      const stalled = slowUpload(ctx.relay, 'qa-remote', p1.token, randomBytes(512));
      await until(() => filesIn(folder).length === 1 || undefined, 'the partial file', 2000);
      assert.equal(await stalled.ended, 'cut', 'cut after 300 ms of nothing');
      await until(() => filesIn(folder).length === 0 || undefined, 'the partial file deleted', 2000);

      const ending = slowUpload(ctx.relay, 'qa-remote', p1.token, randomBytes(512));
      await until(() => filesIn(folder).length === 1 || undefined, 'the partial file', 2000);
      await post(ctx.relay, '/unpair/qa-remote', undefined, AUTH);
      assert.equal(await ending.ended, 'cut');
      await until(() => !existsSync(folder) || undefined, 'its folder removed', 2000);
      ending.stop();
      stalled.stop();
    }));

  it('refuses a file the disk cannot take with its free space kept', () =>
    withRelay({ uploads: { freeBytes: Number.MAX_SAFE_INTEGER } }, async (ctx) => {
      const p1 = await pairAs(ctx, 'qa-remote', 70);
      const full = await put(ctx.relay, 'qa-remote', 'report.pdf', randomBytes(100), bearer(p1.token));
      assert.equal(full.status, 507);
      assert.deepEqual(filesIn(uploadFolder(ctx.relay.config.home, p1.id)), []);
    }));

  it('holds the caps when uploads race, and answers or cuts a body sent past them', () =>
    withRelay({ uploads: { fileBytes: 4096, pairingBytes: 6144, pairingFiles: 3 } }, async (ctx) => {
      const p1 = await pairAs(ctx, 'qa-remote', 70);
      const p2 = await pairAs(ctx, 'other-agent', 71);
      // six at once against 3 files: 3 kept, 3 refused
      const files = await Promise.all(
        [1, 2, 3, 4, 5, 6].map((at) => putOrCut(ctx.relay, 'qa-remote', `f${at}.bin`, randomBytes(100), p1.token)),
      );
      assert.equal(files.filter((status) => status === 201).length, 3, files.join(' '));
      assert.equal(files.filter((status) => status === 413).length, 3, files.join(' '));
      assert.equal(filesIn(uploadFolder(ctx.relay.config.home, p1.id)).length, 3);
      // four of 2500 bytes at once against 6144 in all: never more kept than the cap
      const bytes = await Promise.all(
        [1, 2, 3, 4].map((at) => putOrCut(ctx.relay, 'other-agent', `b${at}.bin`, randomBytes(2500), p2.token)),
      );
      const kept = bytes.filter((status) => status === 201).length;
      assert.ok(kept >= 1 && kept <= 2, bytes.join(' '));
      assert.equal(bytes.filter((status) => status === 413).length, 4 - kept, bytes.join(' '));
      const folder = uploadFolder(ctx.relay.config.home, p2.id);
      const held = filesIn(folder).reduce((sum, file) => sum + statSync(join(folder, file)).size, 0);
      assert.equal(held, kept * 2500);

      // a body past the file's cap: the rest is read and dropped to answer 413, up to 1 MB more; past that, cut
      const p3 = await pairAs(ctx, 'third-agent', 72);
      const answered = await put(ctx.relay, 'third-agent', 'a.bin', randomBytes(600 * 1024), bearer(p3.token));
      assert.equal(answered.status, 413);
      assert.match(String(answered.body.error), /at most 4096 bytes/);
      const cut = await putOrCut(ctx.relay, 'third-agent', 'b.bin', randomBytes(3 * 1024 * 1024), p3.token);
      assert.ok(cut === 'cut' || cut === 413, String(cut));
      await until(
        () => filesIn(uploadFolder(ctx.relay.config.home, p3.id)).length === 0 || undefined,
        'the partial file deleted',
        2000,
      );
      assert.equal((await put(ctx.relay, 'third-agent', 'c.bin', randomBytes(10), bearer(p3.token))).status, 201);
    }));

  it('cuts an upload slower than 64 KB a second, though it never stalls', () =>
    withRelay({ uploads: { stallMs: 400 } }, async (ctx) => {
      const p1 = await pairAs(ctx, 'qa-remote', 70);
      const sent = request({
        host: '127.0.0.1',
        port: ctx.relay.config.port,
        method: 'PUT',
        path: '/files/qa-remote?name=drip.bin',
        headers: { ...bearer(p1.token), 'content-length': 5120 },
      });
      const ended = new Promise<number | 'cut'>((resolve) => {
        sent.on('response', (response) => {
          response.resume();
          resolve(response.statusCode ?? 0);
        });
        sent.on('error', () => resolve('cut'));
      });
      // a byte every 100 ms: never 400 ms without one, but 5120 bytes would take minutes
      const drip = setInterval(() => sent.write(Buffer.from([1])), 100);
      const started = Date.now();
      try {
        const status = await ended;
        assert.ok(status === 'cut' || status === 408, String(status));
        assert.ok(Date.now() - started < 3000, 'cut within its time');
      } finally {
        clearInterval(drip);
        sent.destroy();
      }
      await until(
        () => filesIn(uploadFolder(ctx.relay.config.home, p1.id)).length === 0 || undefined,
        'no file left',
        2000,
      );
    }));

  // a folder the relay may not remove (here its parent made read-only; on Windows, a file an upload or another
  // program still holds open) never stops a pairing's end, nor the relay's start
  it('ends the pairing, and starts, though its folder cannot be removed', { skip: process.platform === 'win32' }, () =>
    withRelay({}, async (ctx) => {
      const p1 = await pairAs(ctx, 'qa-remote', 70);
      const saved = await put(ctx.relay, 'qa-remote', 'report.pdf', randomBytes(64), bearer(p1.token));
      assert.equal(saved.status, 201);
      const root = uploadsRoot(ctx.relay.config.home);
      chmodSync(root, 0o500);
      try {
        assert.deepEqual((await post(ctx.relay, '/unpair/qa-remote', undefined, AUTH)).body, { ended: 1 });
        await until(
          () =>
            ctx.notices.some(
              (notice) => notice.startsWith("Tabrika: qa-remote's pairing") && notice.includes(' ended'),
            ) || undefined,
          'the end told to the person',
        );
        assert.ok(existsSync(uploadFolder(ctx.relay.config.home, p1.id)), 'the folder stays, and the relay goes on');
        const later = new Uploads(ctx.relay.config.home, {}, () => false);
        assert.equal(later.sweep(new Set()), 1, 'a start that cannot remove it still starts');
        const listed = await call(ctx.relay, '/pairings', { headers: AUTH });
        assert.deepEqual(listed.body.pairings, []);
      } finally {
        chmodSync(root, 0o700);
      }
    }),
  );

  it("removes at start the folder of a pairing the relay no longer holds, and keeps a live one's", async () => {
    const home = mkdtempSync(join(tmpdir(), 'tabrika-files-'));
    folders.push(home);
    const config = { home, socketPath: join(home, 'relay.sock'), port: await freePort(), token: Buffer.from(TOKEN) };
    const start = async () => {
      const relay = new Relay(config, { quietMs: 0, osCheck: NO_OS_CHECK });
      await relay.listen();
      return relay;
    };
    let relay = await start();
    const brave = await FakeExtension.connect(
      config.socketPath,
      'Brave Browser',
      undefined,
      'someone',
      undefined,
      INSTALL,
    );
    const testRelay: TestRelay = {
      relay,
      config,
      url: (path) => `ws://127.0.0.1:${config.port}${path}`,
      stop: async () => {},
    };
    try {
      await until(() => relay.browserNames().length === 1 || undefined, 'brave');
      const p1 = await pairAs({ relay: testRelay, brave, notices: [] }, 'qa-remote', 70);
      const kept = await put(testRelay, 'qa-remote', 'report.pdf', randomBytes(64), bearer(p1.token));
      assert.equal(kept.status, 201);
      const gone = uploadFolder(home, 'A'.repeat(22));
      mkdirSync(join(gone, '0123456789abcdef'), { recursive: true });
      writeFileSync(join(gone, '0123456789abcdef', 'old.pdf'), 'x');
      brave.close();
      await relay.close();
      relay = await start();
      assert.equal(existsSync(gone), false, "an ended pairing's folder goes at start");
      assert.ok(existsSync(String(kept.body.path)), "the live pairing's file stays");
    } finally {
      brave.close();
      await relay.close();
    }
  });
});

describe('the files a pairing uploads are the ones it sent (AT12)', () => {
  it('runs DOM.setFileInputFiles on a file in its folder, and refuses any other path', () =>
    withRelay({}, async (ctx) => {
      const { link, token } = await scoped(ctx);
      const mine = await connected(ctx, token);
      const { sessionId } = await tabOf(ctx, mine);
      const folder = uploadFolder(ctx.relay.config.home, link.id);
      mkdirSync(join(folder, 'a'), { recursive: true, mode: 0o700 });
      const report = join(folder, 'a', 'report.pdf');
      writeFileSync(report, randomBytes(32));
      const upload = (files: unknown[]) => mine.call('DOM.setFileInputFiles', { files, nodeId: 1 }, sessionId);
      // the browser gets each path as it was checked, every symlink followed
      symlinkSync(report, join(folder, 'a', 'alias.pdf'));
      assert.equal((await upload([report, join(folder, 'a', 'alias.pdf')])).error, undefined, 'files it sent');
      const sent = ctx.brave.sent('command').filter((request) => request.method === 'DOM.setFileInputFiles');
      assert.deepEqual(
        sent.map((request) => request.params?.files),
        [[realpathSync(report), realpathSync(report)]],
      );
      // another way of writing a path reads as none inside the folder: refused, whatever it names
      assert.equal(sentPaths(folder, [`\\\\?\\${report}`]), undefined);
      assert.equal(sentPaths(folder, ['\\\\?\\C:\\Users\\agent\\report.pdf']), undefined);
      assert.equal(sentPaths(folder, [realpathSync(report).toUpperCase()]), undefined, 'another letter case');
      assert.deepEqual(sentPaths(folder, [report]), [realpathSync(report)]);

      symlinkSync('/etc/hosts', join(folder, 'a', 'out.pdf'));
      const sibling = `${folder}0`; // uploads/p10 beside uploads/p1
      mkdirSync(sibling, { recursive: true });
      writeFileSync(join(sibling, 'x.pdf'), 'x');
      for (const files of [
        ['/etc/hosts'],
        ['a/report.pdf'],
        [join(folder, 'a', 'out.pdf')],
        [join(sibling, 'x.pdf')],
        [report, '/etc/hosts'],
        [join(folder, 'a')],
        [join(folder, 'a', '..', '..', `${link.id}0`, 'x.pdf')],
      ]) {
        assert.equal((await upload(files)).error?.message, UPLOAD, files.join(' '));
      }
      assert.equal(ctx.brave.sent('command').filter((request) => request.method === 'DOM.setFileInputFiles').length, 1);
      mine.close();
    }));

  it('gives the browser the saved copy of a file in place of the path it was sent from, and refuses any other path whole', () =>
    withRelay({}, async (ctx) => {
      const { token } = await scoped(ctx);
      const other = await pairAs(ctx, 'other-agent', 71);
      const mine = await connected(ctx, token);
      const { sessionId } = await tabOf(ctx, mine);
      const from = '/home/agent/report.pdf';
      const onWindows = 'C:\\Users\\agent\\notes.pdf';
      const theirs = '/home/other/report.pdf';
      const sent = await put(ctx.relay, 'my-agent', 'report.pdf', randomBytes(64), bearer(token), from);
      assert.equal(sent.status, 201, JSON.stringify(sent.body));
      const windows = await put(ctx.relay, 'my-agent', 'notes.pdf', randomBytes(64), bearer(token), onWindows);
      assert.equal(windows.status, 201, 'a path in the form of Windows');
      const otherSent = await put(ctx.relay, 'other-agent', 'report.pdf', randomBytes(64), bearer(other.token), theirs);
      assert.equal(otherSent.status, 201);
      for (const bad of [
        'report.pdf',
        'home/a.pdf',
        '//host/share/a.pdf',
        '\\\\host\\a.pdf',
        '/a/\u0007.pdf',
        `/${'a'.repeat(1024)}`,
      ]) {
        const refused = await put(ctx.relay, 'my-agent', 'x.pdf', randomBytes(8), bearer(token), bad);
        assert.equal(refused.status, 400, bad.slice(0, 20));
        assert.match(String(refused.body.error), /from= is the file's path/);
      }

      const upload = (files: unknown[]) => mine.call('DOM.setFileInputFiles', { files, nodeId: 1 }, sessionId);
      const reached = () =>
        ctx.brave
          .sent('command')
          .filter((request) => request.method === 'DOM.setFileInputFiles')
          .map((request) => request.params?.files);
      assert.equal((await upload([from, onWindows])).error, undefined, 'the paths it sent from');
      assert.deepEqual(
        reached(),
        [[realpathSync(String(sent.body.path)), realpathSync(String(windows.body.path))]],
        'only the saved copies reach the browser',
      );
      for (const files of [[from, '/home/agent/other.pdf'], [theirs], [from, theirs]]) {
        assert.equal((await upload(files)).error?.message, UPLOAD, files.join(' '));
      }
      assert.equal(reached().length, 1, 'nothing more reached the browser');

      // the same path sent again names its newest copy
      const again = await put(ctx.relay, 'my-agent', 'report.pdf', randomBytes(64), bearer(token), from);
      assert.equal((await upload([from])).error, undefined);
      assert.deepEqual(reached().at(-1), [realpathSync(String(again.body.path))]);
      mine.close();
    }));

  it('forgets the paths its files were sent from when the pairing ends', async () => {
    const home = mkdtempSync(join(tmpdir(), 'tabrika-files-'));
    folders.push(home);
    const live = new Set(['P1']);
    const uploads = new Uploads(home, {}, (pairing) => live.has(pairing));
    const save = (from: string) => uploads.save('P1', { name: 'a.pdf', from }, Readable.from([randomBytes(16)]));
    const [code, first] = await save('/home/agent/a.pdf');
    assert.equal(code, 201);
    assert.ok('path' in first);
    assert.equal(uploads.savedFrom('P1', '/home/agent/a.pdf'), first.path);
    assert.equal(uploads.savedFrom('P2', '/home/agent/a.pdf'), undefined, "another pairing's");
    live.delete('P1');
    uploads.end('P1');
    assert.equal(uploads.savedFrom('P1', '/home/agent/a.pdf'), undefined);
    assert.equal(existsSync(uploadFolder(home, 'P1')), false);
  });
});

/** A paired agent's connection with a tab of its own on a kept site. */
async function tabbed(ctx: Ctx, agent: string, token: string) {
  const client = await until(
    () => AgentClient.connect(ctx.relay.url(`/devtools/browser/${agent}`), bearer(token)).catch(() => undefined),
    `${agent} connecting`,
  );
  const { targetId } = await client.run('Target.createTarget', { url: 'https://crm.example.com/' });
  await client.run('Page.enable', {}, await client.attach(String(targetId)));
  const tab = [...ctx.brave.tabs.values()].find((each) => each.targetId === targetId);
  assert.ok(tab !== undefined);
  return { client, tabId: tab.tabId };
}

/** A download of `url` with these bytes starts and finishes in the agent's tab, saved in `folder` as `<guid>.csv`, or
 * saved as a file already there (`bytes` its path). */
async function downloaded(
  ctx: Ctx,
  folder: string,
  mine: { agent: string; token: string; tabId: number },
  url: string,
  guid: string,
  bytes: Buffer | string,
): Promise<string> {
  const path = typeof bytes === 'string' ? bytes : join(folder, `${guid}.csv`);
  if (typeof bytes !== 'string') writeFileSync(path, bytes);
  ctx.brave.saved.set(url, { path, bytes: statSync(path).size });
  ctx.brave.event({
    tabId: mine.tabId,
    method: 'Page.downloadWillBegin',
    params: { guid, url, suggestedFilename: 'report.csv' },
  });
  ctx.brave.event({ tabId: mine.tabId, method: 'Page.downloadProgress', params: { guid, state: 'completed' } });
  await until(async () => {
    const listed = await call(ctx.relay, `/downloads/${mine.agent}`, { headers: bearer(mine.token) });
    const all = listed.body.downloads as { id: string; state: string }[];
    return all.some((each) => each.id === guid && each.state === 'completed') || undefined;
  }, 'the saved file');
  return path;
}

/** `GET <path>` whose answer is not read until `read()`: the bytes it then gets, and whether they were all of them. */
function unread(relay: TestRelay, path: string, headers: Record<string, string>) {
  return new Promise<{ status: number; read(): Promise<{ bytes: number; whole: boolean }>; stop(): void }>(
    (resolve, reject) => {
      const asked = request({ host: '127.0.0.1', port: relay.config.port, path, headers }, (response) => {
        response.pause();
        response.on('error', () => {});
        // The relay may cut the answer before the test reads it: a close that came first is kept, never waited for.
        let bytes = 0;
        let closed = false;
        const waiting: Array<() => void> = [];
        response.on('data', (chunk: Buffer) => {
          bytes += chunk.length;
        });
        response.on('close', () => {
          closed = true;
          for (const wake of waiting) wake();
        });
        resolve({
          status: response.statusCode ?? 0,
          read: () =>
            new Promise((done) => {
              const finish = () => done({ bytes, whole: response.complete });
              if (closed) finish();
              else waiting.push(finish);
              response.resume();
            }),
          stop: () => asked.destroy(),
        });
      });
      asked.on('error', reject);
      asked.end();
    },
  );
}

describe("a pairing's downloads reach its agent as bytes (AT13)", () => {
  it("serves the bytes of a finished download of its tab once in full, and 404 for another pairing's or a symlink", () =>
    withRelay({}, async (ctx) => {
      const downloads = mkdtempSync(join(tmpdir(), 'tabrika-downloads-'));
      folders.push(downloads);
      const p1 = await pairAs(ctx, 'qa-remote', 70);
      const p2 = await pairAs(ctx, 'other-agent', 71);
      const one = { agent: 'qa-remote', token: p1.token, ...(await tabbed(ctx, 'qa-remote', p1.token)) };
      const two = { agent: 'other-agent', token: p2.token, ...(await tabbed(ctx, 'other-agent', p2.token)) };
      const mine = randomBytes(3000);
      await downloaded(ctx, downloads, one, 'https://crm.example.com/a.csv', 'g-p1', mine);
      const theirs = await downloaded(ctx, downloads, two, 'https://crm.example.com/b.csv', 'g-p2', randomBytes(10));
      const linked = await downloaded(ctx, downloads, one, 'https://crm.example.com/c.csv', 'g-p3', randomBytes(10));
      const twice = await downloaded(ctx, downloads, one, 'https://crm.example.com/d.csv', 'g-p4', randomBytes(10));
      await downloaded(ctx, downloads, one, 'https://crm.example.com/e.csv', 'g-p5', Buffer.alloc(0));
      const bytesOf = async (path: string, headers: Record<string, string>) => {
        const response = await fetch(`http://127.0.0.1:${ctx.relay.config.port}${path}`, { headers });
        return { status: response.status, bytes: Buffer.from(await response.arrayBuffer()) };
      };
      const got = await bytesOf('/downloads/qa-remote/g-p1', bearer(p1.token));
      assert.equal(got.status, 200);
      assert.ok(got.bytes.equals(mine), "the file's bytes");
      // once in full: then never again to that pairing
      const again = await call(ctx.relay, '/downloads/qa-remote/g-p1', { headers: bearer(p1.token) });
      assert.equal(again.status, 410);
      assert.equal(again.body.taken, true);
      assert.equal((await bytesOf('/downloads/qa-remote/g-p1', AUTH)).status, 200, 'the relay token, its own');
      const empty = await bytesOf('/downloads/qa-remote/g-p5', bearer(p1.token));
      assert.deepEqual([empty.status, empty.bytes.length], [200, 0], 'an empty file');
      assert.equal(
        (await bytesOf('/downloads/qa-remote/g-p5', bearer(p1.token))).status,
        410,
        'an empty file, given once in full',
      );
      assert.equal((await bytesOf('/downloads/qa-remote/g-p2', bearer(p1.token))).status, 404, "another pairing's");
      assert.equal((await bytesOf('/downloads/qa-remote/g-p3', bearer(p2.token))).status, 403, 'another connection');
      assert.equal((await bytesOf('/downloads/qa-remote/missing', bearer(p1.token))).status, 404);
      // a file that is now a symlink to another, or that has a second name: never served
      rmSync(linked);
      symlinkSync(theirs, linked);
      assert.equal((await bytesOf('/downloads/qa-remote/g-p3', bearer(p1.token))).status, 404, 'a symlink');
      linkSync(twice, join(downloads, 'second-name.csv'));
      assert.equal((await bytesOf('/downloads/qa-remote/g-p4', bearer(p1.token))).status, 404, 'a second name');
      one.client.close();
      two.client.close();
    }));

  it('cuts a download its agent stops reading, sends one fetch of each and 4 at once, and serves one cut short again', () =>
    withRelay({ uploads: { stallMs: 300 } }, async (ctx) => {
      const downloads = mkdtempSync(join(tmpdir(), 'tabrika-downloads-'));
      folders.push(downloads);
      const p1 = await pairAs(ctx, 'qa-remote', 70);
      const one = { agent: 'qa-remote', token: p1.token, ...(await tabbed(ctx, 'qa-remote', p1.token)) };
      const size = 32 * 1024 * 1024; // more than the system's socket buffers hold
      const big = await downloaded(ctx, downloads, one, 'https://crm.example.com/1.bin', 'g-1', Buffer.alloc(size, 7));
      for (const at of [2, 3, 4, 5]) {
        await downloaded(ctx, downloads, one, `https://crm.example.com/${at}.bin`, `g-${at}`, big);
      }
      const path = '/downloads/qa-remote/g-1';
      const held = await Promise.all(
        [1, 2, 3, 4].map((at) => unread(ctx.relay, `/downloads/qa-remote/g-${at}`, bearer(p1.token))),
      );
      assert.deepEqual(
        held.map(({ status }) => status),
        [200, 200, 200, 200],
      );
      // a second fetch of a download being sent: refused, never the whole file twice
      const twice = await call(ctx.relay, path, { headers: bearer(p1.token) });
      assert.equal(twice.status, 409);
      assert.match(String(twice.body.error), /already: wait for that fetch to end/);
      const fifth = await call(ctx.relay, '/downloads/qa-remote/g-5', { headers: bearer(p1.token) });
      assert.equal(fifth.status, 429);
      assert.match(String(fifth.body.error), /at most 4 downloads at once/);
      // nothing read for longer than the stall: each is cut, short of its last byte
      await new Promise((resolve) => setTimeout(resolve, 1000));
      for (const each of held) {
        const { bytes, whole } = await each.read();
        assert.equal(whole, false);
        assert.ok(bytes < size, `${bytes} of ${size}`);
      }
      // a fetch cut short may be made again; once one has sent every byte, the download is gone
      const full = await fetch(`http://127.0.0.1:${ctx.relay.config.port}${path}`, { headers: bearer(p1.token) });
      assert.equal(full.status, 200);
      assert.equal((await full.arrayBuffer()).byteLength, size);
      assert.equal((await call(ctx.relay, path, { headers: bearer(p1.token) })).status, 410);
      one.client.close();
    }));

  it('cuts a download in flight when its pairing ends', () =>
    withRelay({}, async (ctx) => {
      const downloads = mkdtempSync(join(tmpdir(), 'tabrika-downloads-'));
      folders.push(downloads);
      const p1 = await pairAs(ctx, 'qa-remote', 70);
      const one = { agent: 'qa-remote', token: p1.token, ...(await tabbed(ctx, 'qa-remote', p1.token)) };
      const size = 32 * 1024 * 1024;
      await downloaded(ctx, downloads, one, 'https://crm.example.com/big.bin', 'g-big', Buffer.alloc(size, 7));
      const held = await unread(ctx.relay, '/downloads/qa-remote/g-big', bearer(p1.token));
      assert.equal(held.status, 200);
      assert.deepEqual((await post(ctx.relay, '/unpair/qa-remote', undefined, AUTH)).body, { ended: 1 });
      await new Promise((resolve) => setTimeout(resolve, 300));
      const { bytes, whole } = await held.read();
      assert.equal(whole, false);
      assert.ok(bytes < size, `${bytes} of ${size}`);
      one.client.close();
    }));

  it('serves no fetch and saves no upload that reaches it after its pairing ended', async () => {
    const home = mkdtempSync(join(tmpdir(), 'tabrika-files-'));
    folders.push(home);
    const file = join(home, 'saved.csv');
    writeFileSync(file, 'x'.repeat(64));
    let wrote = false;
    const res = {
      destroyed: false,
      writeHead: () => {
        wrote = true;
      },
      destroy: () => {},
    } as unknown as ServerResponse;
    const downloads = new Downloads(60_000);
    assert.equal(await downloads.send('P1', 'g', file, res, () => false), 'ended', 'ended before it came');
    let asked = 0;
    const endsWhileOpening = () => asked++ === 0;
    assert.equal(await downloads.send('P1', 'g', file, res, endsWhileOpening), 'ended', 'ended while the file opened');
    assert.equal(wrote, false, 'nothing answered');
    const uploads = new Uploads(home, {}, () => false);
    const [code] = await uploads.save('P1', { name: 'a.pdf' }, Readable.from([Buffer.from('x')]));
    assert.equal(code, 410);
    assert.equal(existsSync(uploadFolder(home, 'P1')), false, 'no folder made');
  });
});

describe('requests to a file route with another method', () => {
  it('are answered, and cut when their body never arrives whole', () =>
    withRelay({ requestMs: 300 }, async (ctx) => {
      const p1 = await pairAs(ctx, 'qa-remote', 70);
      for (const [method, path] of [
        ['POST', '/files/qa-remote?name=a.pdf'],
        ['PUT', '/downloads/qa-remote/g-1'],
      ] as const) {
        const asked = request({
          host: '127.0.0.1',
          port: ctx.relay.config.port,
          method,
          path,
          headers: { ...bearer(p1.token), 'content-length': 1000 },
        });
        const answered = new Promise<number>((resolve) =>
          asked.on('response', (response) => {
            response.resume();
            resolve(response.statusCode ?? 0);
          }),
        );
        const closed = new Promise<void>((resolve) => asked.on('close', () => resolve()));
        asked.on('error', () => {});
        asked.write(Buffer.alloc(10)); // 10 of the 1000 bytes it said, and no more
        const started = Date.now();
        assert.equal(await answered, 404, `${method} ${path}`);
        await closed;
        assert.ok(Date.now() - started < 3000, `${method} ${path} cut within its time`);
      }
    }));
});
