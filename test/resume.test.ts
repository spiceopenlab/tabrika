import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { forTerminal } from '../installer/src/checks.ts';
import { type Connection, RECONNECT_WAITS_MS, type Result, runResuming } from '../src/cli/resume.ts';

const ok: Result = { status: 0, stdout: 'done\n', stderr: '' };
const closed: Result = { status: 1, stdout: '', stderr: '✗ CDP connection closed\n' };
const refused: Result = { status: 1, stdout: '', stderr: '✗ server response: 503 Service Unavailable\n' };
/** What agent-browser says of a connection the relay refused: the status alone, never the relay's own words. */
const notYet: Result = {
  status: 1,
  stdout: '',
  stderr: '✗ CDP connection failed: CDP WebSocket connect failed: HTTP error: 503 Service Unavailable\n',
};
const detached: Result = { status: 1, stdout: '', stderr: '✗ Target closed: CDP session tabrika-3 detached\n' };

/** A connection whose runs answer in turn, and that counts its reconnects and waits. */
function connection(answers: Result[], relayUp: boolean[] = []) {
  const log = { runs: 0, reconnects: 0, waits: [] as number[] };
  const fake: Connection = {
    run: () => {
      log.runs++;
      return (answers.length > 1 ? answers.shift() : answers[0]) ?? ok;
    },
    relayUp: async () => relayUp.shift() ?? true,
    reconnect: () => {
      log.reconnects++;
    },
    sleep: async (ms) => {
      log.waits.push(ms);
    },
  };
  return { fake, log };
}

describe('a command on a lost connection', () => {
  it('runs once when nothing is lost, and leaves other errors alone', async () => {
    const { fake, log } = connection([ok]);
    assert.deepEqual(await runResuming(['click', '@e1'], fake), ok);
    const failed = { status: 1, stdout: '', stderr: '✗ Element not found: #t\n' };
    const other = connection([failed]);
    assert.deepEqual(await runResuming(['click', '#t'], other.fake), failed);
    assert.equal(log.runs + other.log.runs, 2);
    assert.equal(other.log.reconnects, 0);
  });

  it('reconnects with longer waits and runs a reading command again until it works', async () => {
    const { fake, log } = connection([detached, closed, ok]);
    assert.deepEqual(await runResuming(['snapshot', '-i'], fake), ok);
    assert.equal(log.runs, 3);
    assert.equal(log.reconnects, 2);
    assert.deepEqual(log.waits, RECONNECT_WAITS_MS.slice(0, 2));
  });

  it('neither runs again nor reconnects once the last tab of its agent closed, and goes on while one is left', async () => {
    for (const command of [
      ['get', 'url'],
      ['click', '@e1'],
    ]) {
      const { fake, log } = connection([detached, ok], [false, true]);
      const said = 'tabrika: your tab was closed';
      const result = await runResuming(command, { ...fake, tabClosed: async () => said, own: (line) => `${line}!` });
      assert.deepEqual(result, { status: 3, stdout: '', stderr: `${said}!\n` });
      assert.deepEqual([log.runs, log.reconnects, log.waits.length], [1, 0, 2], 'asked once the relay is there');
    }
    const { fake, log } = connection([detached, ok]);
    assert.deepEqual(await runResuming(['get', 'url'], { ...fake, tabClosed: async () => undefined }), ok);
    assert.deepEqual([log.runs, log.reconnects], [2, 1]);
  });

  it('runs a click again only when it never reached the page', async () => {
    const notSent = connection([refused, ok]);
    assert.deepEqual(await runResuming(['click', '@e1'], notSent.fake), ok);
    assert.equal(notSent.log.runs, 2);
    for (const lost of [detached, closed]) {
      const midway = connection([lost, ok]);
      const result = await runResuming(['click', '@e1'], midway.fake);
      assert.equal(midway.log.runs, 1);
      assert.equal(midway.log.reconnects, 1);
      assert.equal(result.status, 1);
      assert.match(result.stderr, /dropped during the command and is back/);
    }
  });

  it('reads "never sent" in the error of the driver itself, its --json too', async () => {
    const away = 'CDP connection failed: CDP WebSocket connect failed: IO error: Connection refused (os error 61)';
    for (const answer of [
      { status: 1, stdout: '', stderr: `✗ ${away}\n` },
      { status: 1, stdout: '', stderr: `⚠ an older daemon was closed\n✗ Auto-launch failed: ${away}\n` },
      { status: 1, stdout: `{"success":false,"data":null,"error":"${away}"}\n`, stderr: '' },
    ]) {
      const { fake, log } = connection([answer, ok]);
      assert.deepEqual(await runResuming(['click', '@e1'], fake), ok);
      assert.equal(log.runs, 2);
    }
  });

  it("never runs a click again on a page's words", async () => {
    for (const words of ['not connected', 'connection refused', 'server response: 503', 'no browser is connected']) {
      for (const answer of [
        { status: 1, stdout: '', stderr: `✗ A JavaScript alert dialog is blocking the page: "${words}"\n` },
        { status: 1, stdout: '', stderr: `✗ Evaluation error: Error: ${words}\n` },
        { status: 1, stdout: '', stderr: `✗ Element is covered by <div>\n✗ ${words}\n` },
        { status: 1, stdout: `${words}\n`, stderr: '✗ Element not found: #t\n' },
        { status: 1, stdout: JSON.stringify({ success: false, error: `covered by "${words}"` }), stderr: '' },
      ]) {
        const { fake, log } = connection([answer, ok]);
        assert.equal((await runResuming(['click', '@e1'], fake)).status, 1);
        assert.equal(log.runs, 1, `${words}: ${JSON.stringify(answer)}`);
      }
    }
  });

  it('never runs a batch again, whatever the error says', async () => {
    for (const argv of [
      ['batch', 'click @e1', 'get text @e2'],
      ['--json', 'batch', 'click @e1'],
    ]) {
      for (const answer of [refused, closed, { status: 1, stdout: 'Status: not connected\n', stderr: '✗ failed\n' }]) {
        const { fake, log } = connection([answer, ok]);
        const result = await runResuming(argv, fake);
        assert.equal(log.runs, 1, argv.join(' '));
        assert.equal(log.reconnects, 1);
        assert.match(result.stderr, /Check the page before trying again/);
      }
    }
  });

  it('waits for a restarting relay before reconnecting', async () => {
    const { fake, log } = connection([closed, ok], [false, false, true]);
    assert.deepEqual(await runResuming(['get', 'url'], fake), ok);
    assert.equal(log.reconnects, 1);
    assert.deepEqual(log.waits, RECONNECT_WAITS_MS.slice(0, 3));
  });

  it('says at once that the name waits for the person, and tries no more', async () => {
    const { fake, log } = connection([notYet]);
    const said: [string, number][] = [];
    fake.notAllowed = async (text, tries) => {
      said.push([text, tries]);
      return tries === 2 ? 'tabrika: allow a in the browser' : undefined;
    };
    const result = await runResuming(['open', 'https://a.example'], fake);
    assert.deepEqual(result, { status: 1, stdout: '', stderr: 'tabrika: allow a in the browser\n' });
    assert.deepEqual(said, [
      [notYet.stderr, 1],
      [notYet.stderr, 2],
    ]);
    assert.equal(log.runs, 2);
  });

  it('ends at once on a page another extension holds, with the words that name it (AT11)', async () => {
    const named =
      'tabrika: another extension (abcdefgh) keeps putting its frame into this page, often a password manager';
    // the page is given up, and the driver connects anew; or a command was dropped there, on either driver
    const away = `CDP connection failed: CDP error (Target.attachToTarget): ${named}`;
    const drop = `Detached while handling command. ${named}`;
    for (const error of [away, `Auto-launch failed: ${away}`, `CDP error (Page.captureScreenshot): ${drop}`, drop]) {
      for (const answer of [
        { status: 1, stdout: '', stderr: `✗ ${error}\n` },
        { status: 1, stdout: `${JSON.stringify({ success: false, data: null, error })}\n`, stderr: '' },
      ]) {
        const { fake, log } = connection([answer]);
        assert.deepEqual(await runResuming(['screenshot', 'a.png'], fake), answer);
        assert.deepEqual([log.runs, log.reconnects, log.waits], [1, 0, []], error);
      }
    }
    const later = connection([detached, { status: 1, stdout: '', stderr: `✗ ${away}\n` }]);
    assert.match((await runResuming(['get', 'url'], later.fake)).stderr, /another extension \(abcdefgh\)/);
    assert.deepEqual(later.log.waits, RECONNECT_WAITS_MS.slice(0, 1));
    // a click never sent ends so too; one that was dropped may have reached the page
    const refusedClick = connection([{ status: 1, stdout: '', stderr: `✗ ${away}\n` }]);
    assert.doesNotMatch((await runResuming(['click', '@e1'], refusedClick.fake)).stderr, /Check the page/);
    assert.deepEqual(refusedClick.log.waits, []);
    const click = connection([{ status: 1, stdout: '', stderr: `✗ CDP error (Input.dispatchMouseEvent): ${drop}\n` }]);
    const { stderr } = await runResuming(['click', '@e1'], click.fake);
    assert.match(stderr, /another extension \(abcdefgh\)/);
    assert.match(stderr, /Check the page before trying again/);
    assert.deepEqual([click.log.runs, click.log.reconnects], [1, 1]);
  });

  it("takes a page's words for no such page: the connection is still tried again", async () => {
    const words = 'tabrika: another extension (abcdefgh) keeps putting its frame into this page';
    for (const stderr of [
      `✗ CDP connection closed while reading "${words}"\n`,
      `✗ CDP connection closed\n✗ ${words}\n`,
    ]) {
      const { fake, log } = connection([{ status: 1, stdout: '', stderr }, ok]);
      assert.deepEqual(await runResuming(['get', 'text', 'body'], fake), ok);
      assert.equal(log.runs, 2);
    }
  });

  it("gives agent-browser's own lines as they are, and Tabrika's as this terminal takes them", async () => {
    // a page's words may name a command, and are never rewritten
    const words = '✗ CDP connection closed while reading "run `npm install x`, then `tabrika open y`"\n';
    const { fake } = connection([{ status: 1, stdout: '', stderr: words }]);
    fake.own = (line) => forTerminal(true, line);
    const gone = await runResuming(['open', 'https://a.example'], fake);
    assert.ok(gone.stderr.startsWith(words), gone.stderr);
    assert.match(gone.stderr.slice(words.length), /^tabrika: .*Run `tabrika\.cmd status`\.\n$/);
    const other = connection([{ status: 1, stdout: '', stderr: '✗ `npm install x` is not on this page\n' }]);
    other.fake.own = () => assert.fail('nothing of its own is said');
    assert.match((await runResuming(['click', '#t'], other.fake)).stderr, /`npm install x`/);
  });

  it('gives up after ten tries, and says what to run', async () => {
    const { fake, log } = connection([closed]);
    const result = await runResuming(['open', 'https://a.example'], fake);
    assert.equal(log.runs, 11);
    assert.equal(log.reconnects, 10);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /did not come back after 10 tries.*tabrika status/);
  });
});
