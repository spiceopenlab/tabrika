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
