import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import type * as PageCode from '../extension/page/pairing.d.ts';
import {
  askText,
  endedBy,
  endItems,
  forgotBy,
  keepsSending,
  localAgentsIn,
  localAllowed,
  menuItems,
  newInstallId,
  pairingLinkIn,
  whenText,
} from '../extension/src/pairing.ts';
import { type PairIo, pair, parsePairArgs, readTokenFile, tokenFileProblem } from '../src/cli/pair.ts';
import {
  CLAIM_MS,
  CODE_MS,
  MAX_WAITING,
  type Pairing,
  PairingError,
  Pairings,
  parseDuration,
} from '../src/relay/pairing.ts';
import { startRelay } from './helpers.ts';

const INSTALL = 'A'.repeat(22);
const OTHER = 'B'.repeat(22);
const HOUR = 3_600_000;

let folder: string;
beforeEach(() => {
  folder = mkdtempSync(join(tmpdir(), 'tabrika-pairing-'));
});
afterEach(() => rmSync(folder, { recursive: true, force: true }));

/** A store on a clock the test moves. */
function store(file = join(folder, 'pairings.json')) {
  const clock = { now: Date.parse('2026-12-17T12:00:00Z') };
  return { clock, pairings: new Pairings(file, () => clock.now), file };
}

describe('the pairing store', () => {
  it('answers a link once: the first answer wins and later ones show used', () => {
    const { pairings } = store();
    const { pairing, code, claim } = pairings.ask('my-agent');
    assert.equal(pairings.prompt(pairing.id, code).state, 'ask');
    assert.equal(pairings.prompt(pairing.id, 'x'.repeat(43)).state, 'unknown');
    assert.equal(pairings.answer(pairing.id, code, true, INSTALL, 'Chrome').state, 'allowed');
    assert.equal(pairings.answer(pairing.id, code, true, OTHER, 'Edge').state, 'used');
    assert.equal(pairings.answer(pairing.id, code, false, INSTALL, 'Chrome').state, 'used');
    assert.equal(pairings.claimView(pairing.id, claim)?.browser, 'Chrome');
    assert.equal(pairings.allowed(OTHER).length, 0);
  });

  it('gives the token to the claim alone, until its ack', () => {
    const { pairings } = store();
    const { pairing, code, claim } = pairings.ask('my-agent');
    assert.equal(pairings.claimView(pairing.id, claim)?.token, undefined, 'no token before Allow');
    pairings.answer(pairing.id, code, true, INSTALL, 'Chrome');
    assert.equal(pairings.claimView(pairing.id, 'y'.repeat(43)), undefined);
    const token = pairings.claimView(pairing.id, claim)?.token ?? '';
    assert.match(token, /^[A-Za-z0-9_-]{43}$/);
    assert.equal(pairings.claimView(pairing.id, claim)?.token, token, 'a lost reply loses nothing');
    assert.equal(pairings.byToken(token)?.id, pairing.id);
    assert.ok(pairings.ack(pairing.id, claim));
    assert.equal(pairings.claimView(pairing.id, claim)?.token, undefined);
    assert.equal(pairings.byToken(token)?.id, pairing.id, 'the token keeps working');
  });

  it('expires a link nobody answered in 10 minutes, without a token', () => {
    const { pairings, clock } = store();
    const { pairing, code, claim } = pairings.ask('my-agent');
    clock.now += CODE_MS;
    assert.deepEqual(
      pairings.sweep().map(({ id }) => id),
      [pairing.id],
    );
    assert.equal(pairings.prompt(pairing.id, code).state, 'expired');
    assert.equal(pairings.answer(pairing.id, code, true, INSTALL, 'Chrome').state, 'expired');
    assert.equal(pairings.claimView(pairing.id, claim)?.state, 'expired');
    assert.equal(pairings.claimView(pairing.id, claim)?.token, undefined);
  });

  it('ends an allowed pairing whose asker never took its token, 10 minutes after Allow', () => {
    const { pairings, clock } = store();
    const { pairing, code, claim } = pairings.ask('my-agent');
    pairings.answer(pairing.id, code, true, INSTALL, 'Chrome');
    const token = pairings.claimView(pairing.id, claim)?.token ?? '';
    clock.now += CLAIM_MS;
    pairings.sweep();
    assert.equal(pairings.claimView(pairing.id, claim)?.state, 'ended');
    assert.equal(pairings.byToken(token), undefined);
  });

  it('lapses a pairing at its time, and refuses lengths past 7 days', () => {
    const { pairings, clock } = store();
    const { pairing, code, claim } = pairings.ask('my-agent', 2 * HOUR);
    pairings.answer(pairing.id, code, true, INSTALL, 'Chrome');
    const token = pairings.claimView(pairing.id, claim)?.token ?? '';
    pairings.ack(pairing.id, claim);
    clock.now += 2 * HOUR - 1;
    assert.equal(pairings.sweep().length, 0);
    clock.now += 1;
    assert.equal(pairings.sweep()[0]?.why, 'its time ran out');
    assert.equal(pairings.byToken(token), undefined);
    assert.throws(() => pairings.ask('other', 8 * 24 * HOUR), PairingError);
    assert.throws(() => pairings.ask('other', 1000), PairingError);
  });

  it('reports a lapse to the relay whichever read notices it first', () => {
    const clock = { now: Date.parse('2026-12-17T12:00:00Z') };
    const ended: Pairing[] = [];
    const pairings = new Pairings(
      join(folder, 'pairings.json'),
      () => clock.now,
      (pairing) => ended.push(pairing),
    );
    const { pairing, code, claim } = pairings.ask('my-agent', HOUR);
    pairings.answer(pairing.id, code, true, INSTALL, 'Chrome');
    const token = pairings.claimView(pairing.id, claim)?.token ?? '';
    pairings.ack(pairing.id, claim);
    clock.now += HOUR;
    assert.equal(pairings.byToken(token), undefined);
    assert.deepEqual(
      ended.map(({ id, why }) => [id, why]),
      [[pairing.id, 'its time ran out']],
    );
    assert.equal(pairings.sweep().length, 0, 'told once');
    assert.equal(ended.length, 1);
  });

  it('holds one pairing per name and at most 5 waiting', () => {
    const { pairings } = store();
    pairings.ask('my-agent');
    assert.throws(() => pairings.ask('my-agent'), { status: 409 });
    for (let at = 1; at < MAX_WAITING; at++) pairings.ask(`agent${at}`);
    assert.throws(() => pairings.ask('one-more'), { status: 409 });
  });

  it('keeps pairings across a restart with their times, and no code, claim or token in clear', () => {
    const { pairings, file } = store();
    const { pairing, code, claim } = pairings.ask('my-agent');
    pairings.answer(pairing.id, code, true, INSTALL, 'Chrome');
    const token = pairings.claimView(pairing.id, claim)?.token ?? '';
    pairings.ack(pairing.id, claim);
    const kept = readFileSync(file, 'utf8');
    for (const secret of [code, claim, token]) assert.ok(!kept.includes(secret));
    assert.equal(statSync(file).mode & 0o777, 0o600);
    const again = new Pairings(file, () => Date.parse('2026-12-17T12:30:00Z'));
    const live = again.byToken(token);
    assert.equal(live?.install, INSTALL);
    assert.equal(live?.until, pairing.until);
  });

  it('ends at a restart an allowed pairing whose token was never taken: it lived in memory only', () => {
    const { pairings, file } = store();
    const { pairing, code, claim } = pairings.ask('my-agent');
    pairings.answer(pairing.id, code, true, INSTALL, 'Chrome');
    const token = pairings.claimView(pairing.id, claim)?.token ?? '';
    const again = new Pairings(file, () => Date.parse('2026-12-17T12:30:00Z'));
    assert.equal(again.byToken(token), undefined);
    assert.equal(again.claimView(pairing.id, claim)?.state, 'ended');
  });

  it('ends a pairing allowed in another browser than the asker expected', () => {
    const { pairings } = store();
    const { pairing, code, claim } = pairings.ask('my-agent', undefined, 'edge');
    assert.equal(pairings.answer(pairing.id, code, true, INSTALL, 'Google Chrome (someone)').state, 'refused');
    const view = pairings.claimView(pairing.id, claim);
    assert.equal(view?.state, 'ended');
    assert.equal(view?.token, undefined);
    assert.match(view?.why ?? '', /Google Chrome \(someone\), not in the expected edge/);
  });

  it('reads durations', () => {
    assert.equal(parseDuration('8h'), 8 * HOUR);
    assert.equal(parseDuration('90m'), 90 * 60_000);
    assert.equal(parseDuration('2d'), 48 * HOUR);
    assert.equal(parseDuration('8 hours'), undefined);
  });
});

describe("the extension's link check and menu", () => {
  const id = 'I'.repeat(22);
  const code = 'c'.repeat(43);
  const link = `http://127.0.0.1:9340/pair/${id}#${code}`;
  const check = { url: link, port: 9340, agentTab: false, attached: false };

  it('raises a pairing link only in a tab of the person that no debugger drives', () => {
    assert.deepEqual(pairingLinkIn(check), { id, code });
    assert.deepEqual(pairingLinkIn({ ...check, url: `http://localhost:9340/pair/${id}#${code}` }), { id, code });
    assert.equal(pairingLinkIn({ ...check, agentTab: true }), undefined);
    assert.equal(pairingLinkIn({ ...check, attached: true }), undefined);
    assert.equal(pairingLinkIn({ ...check, port: 9339 }), undefined, 'another relay');
    assert.equal(pairingLinkIn({ ...check, port: undefined }), undefined, 'before the relay said its port');
    assert.equal(pairingLinkIn({ ...check, url: `http://127.0.0.1:9340/pair/${id}` }), undefined, 'no code');
    assert.equal(pairingLinkIn({ ...check, url: `https://evil.example/pair/${id}#${code}` }), undefined);
    assert.equal(pairingLinkIn({ ...check, url: `http://127.0.0.1:9340/pair/${id}?x=1#${code}` }), undefined);
  });

  it('gives one End item per pairing, soonest first, with the day when it is not today', () => {
    const now = new Date(2026, 11, 17, 9, 0);
    const today = new Date(2026, 11, 17, 18, 30).toISOString();
    const friday = new Date(2026, 11, 18, 8, 0).toISOString();
    const items = endItems(
      [
        { id: 'F'.repeat(22), agent: 'my-agent', until: friday },
        { id: 'T'.repeat(22), agent: 'helper', until: today },
      ],
      now,
    );
    assert.deepEqual(
      items.map(({ title }) => title),
      [
        `End helper's access and close its tabs (until ${whenText(today, now)})`,
        `End my-agent's access and close its tabs (until ${whenText(friday, now)})`,
      ],
    );
    assert.equal(whenText(today, now), '18:30');
    assert.match(whenText(friday, now), /^\S+ 08:00$/);
    assert.equal(endedBy(items[1]?.id ?? ''), 'F'.repeat(22));
    assert.equal(endedBy('something-else'), undefined);
    assert.deepEqual(endItems([], now), []);
  });

  it("puts End items under one parent past Chrome's limit of 6", () => {
    const list = Array.from({ length: 7 }, (_, at) => ({
      id: String(at).repeat(22),
      agent: `a${at}`,
      until: new Date().toISOString(),
    }));
    const items = endItems(list);
    assert.equal(items.length, 8);
    assert.equal(items.filter((item) => item.parentId === undefined).length, 1);
    assert.equal(endedBy(items[0]?.id ?? ''), undefined, 'the parent ends nothing');
  });

  it('makes 128-bit install ids', () => {
    const made = newInstallId((bytes) => bytes.fill(255));
    assert.match(made, /^[A-Za-z0-9_-]{22}$/);
  });

  it('writes the ask with no product name, whatever the agent and the length', () => {
    const now = new Date(2026, 11, 19, 9, 0);
    const ends = [undefined, new Date(2026, 11, 19, 17, 0).toISOString(), new Date(2026, 11, 26, 8, 0).toISOString()];
    for (const agent of ['my-agent', 'claude-1', 'A']) {
      for (const until of ends) {
        const text = askText(agent, until, now);
        const end = until === undefined ? 'its end' : whenText(until, now);
        assert.ok(text.startsWith(`If you allow it, ${agent} can do in this profile what you can`));
        assert.ok(text.includes(`until ${end}`));
        // a name would be a capitalised word: past the agent's name and the time, only the sentences' first words
        const names =
          text
            .split(agent)
            .join('')
            .split(end)
            .join('')
            .match(/\b[A-Z][A-Za-z]*\b/g) ?? [];
        assert.deepEqual([...new Set(names)].sort(), ['If', 'It', 'What'], 'it names nothing but the agent');
      }
    }
  });

  it('lists a Forget item per local agent the person allowed, after the End items, and reads a click on one', () => {
    const now = new Date(2026, 11, 19, 9, 0);
    const until = new Date(2026, 11, 19, 17, 0).toISOString();
    const items = menuItems(
      [{ id: 'P'.repeat(22), agent: 'helper', until }],
      { 'claude-1': { all: true }, 'b-agent': { all: false } },
      now,
    );
    assert.deepEqual(
      items.map(({ title }) => title),
      [
        `End helper's access and close its tabs (until ${whenText(until, now)})`,
        'Forget b-agent: it asks again before it uses this browser',
        'Forget claude-1 (all tabs): it asks again before it uses this browser',
      ],
    );
    assert.equal(forgotBy(items[1]?.id ?? ''), 'b-agent');
    assert.equal(forgotBy(items[0]?.id ?? ''), undefined, 'an End item forgets nothing');
    assert.equal(endedBy(items[1]?.id ?? ''), undefined, 'a Forget item ends nothing');
    assert.deepEqual(menuItems([], {}, now), []);
  });

  it("keeps the menu within Chrome's limit of 6 at the top, each kind under a parent of its own when it must", () => {
    const pairings = (count: number) =>
      Array.from({ length: count }, (_, at) => ({ id: String(at).repeat(22), agent: `a${at}`, until: '' }));
    const local = (count: number) =>
      Object.fromEntries(Array.from({ length: count }, (_, at) => [`l${at}`, { all: false }]));
    for (const [ends, forgets] of [
      [3, 3],
      [5, 4],
      [2, 8],
      [7, 0],
      [8, 9],
    ] as const) {
      const items = menuItems(pairings(ends), local(forgets));
      const top = items.filter((item) => item.parentId === undefined);
      assert.ok(top.length <= 6, `${ends} End and ${forgets} Forget items`);
      assert.equal(items.filter((item) => endedBy(item.id) !== undefined).length, ends);
      assert.equal(items.filter((item) => forgotBy(item.id) !== undefined).length, forgets);
      for (const parent of top.filter((item) => items.some((each) => each.parentId === item.id))) {
        assert.equal(endedBy(parent.id) ?? forgotBy(parent.id), undefined, 'a parent ends and forgets nothing');
      }
    }
  });

  it('shows the next step after a click on the consent page, and ignores only the state the click was sent from', () => {
    // The page loads pairing.ts's own code by the declaration it holds: each function declared there is this one.
    const page: typeof PageCode = { keepsSending };
    // Allow on a remote link's ask: the page shows the wait for the agent, then the number, as they come.
    assert.equal(page.keepsSending('ask', 'ask'), true, 'the ask again: the Allow is still on its way');
    assert.equal(page.keepsSending('ask', 'connecting'), false, 'connecting shows');
    assert.equal(page.keepsSending('ask', 'check'), false, 'the number shows');
    assert.equal(page.keepsSending('ask', 'meeting-point-down'), false);
    // Cancel while it waits for the agent: the same state again is the Cancel on its way; how it ended shows.
    assert.equal(page.keepsSending('connecting', 'connecting'), true, 'connecting again is ignored');
    assert.equal(page.keepsSending('connecting', 'refused'), false);
    // Same number, and a local agent's Allow.
    assert.equal(page.keepsSending('check', 'check'), true);
    assert.equal(page.keepsSending('check', 'allowed'), false);
    assert.equal(page.keepsSending('local', 'allowed'), false);
    assert.equal(page.keepsSending(undefined, 'ask'), false, 'nothing was sent');
  });

  it('reads the local agents kept in storage, and whether a name is allowed, with every tab or not', () => {
    const kept = localAgentsIn({
      'claude-1': { all: true },
      helper: { all: 'yes' },
      'not a name': { all: true },
      constructor: { all: true },
      other: 3,
    });
    assert.deepEqual(kept, { 'claude-1': { all: true }, helper: { all: false } });
    assert.deepEqual(localAgentsIn(undefined), {});
    assert.equal(localAllowed(kept, 'claude-1', true), true);
    assert.equal(localAllowed(kept, 'helper', false), true);
    assert.equal(localAllowed(kept, 'helper', true), false, 'all tabs asks once more');
    assert.equal(localAllowed(kept, 'toString', false), false);
    assert.equal(localAllowed(kept, 'new-one', false), false);
  });
});

describe('tabrika pair', () => {
  it('reads its options', () => {
    assert.deepEqual(parsePairArgs(['my-agent', '--token-file', '/x/t.json', '--for', '2h', '--expect', 'chrome']), {
      agent: 'my-agent',
      tokenFile: '/x/t.json',
      forMs: 2 * HOUR,
      expect: 'chrome',
    });
    assert.match(String(parsePairArgs(['my-agent'])), /--token-file/);
    assert.match(String(parsePairArgs(['bad name', '--token-file', 'x'])), /name the agent/);
    assert.match(String(parsePairArgs(['my-agent', '--token-file', 'x', '--for', 'soon'])), /duration/);
  });

  it('refuses a token file others can read', () => {
    const loose = join(folder, 'loose.json');
    const file = {
      v: 1,
      relay: 'http://127.0.0.1:9340',
      pairing: 'I'.repeat(22),
      token: 't'.repeat(43),
      agent: 'my-agent',
    };
    writeFileSync(loose, JSON.stringify(file), { mode: 0o644 });
    assert.throws(() => readTokenFile(loose), /readable by others/);
  });

  it('refuses a token file that exists or is a link, before asking the relay', async () => {
    const existing = join(folder, 'there.json');
    writeFileSync(existing, '{}');
    const link = join(folder, 'link.json');
    symlinkSync(join(folder, 'nowhere.json'), link);
    assert.match(tokenFileProblem(existing) ?? '', /already exists/);
    assert.match(tokenFileProblem(link) ?? '', /already exists/);
    assert.match(tokenFileProblem(join(folder, 'no-folder', 't.json')) ?? '', /does not exist/);
    assert.equal(tokenFileProblem(join(folder, 'new.json')), undefined);
    let asked = 0;
    const io = fakeIo(async () => {
      asked++;
      return new Response('{}', { status: 500 });
    });
    assert.equal(await pair({ agent: 'my-agent', tokenFile: link }, 9340, io), 2);
    assert.equal(asked, 0);
  });

  it('writes the token file once allowed, mode 600, then acks', async () => {
    const tokenFile = join(folder, 'my-agent.json');
    const token = 't'.repeat(43);
    const id = 'I'.repeat(22);
    const reads = [{ state: 'waiting' }, { state: 'allowed', browser: 'Chrome', until: 'later', token }];
    const calls: string[] = [];
    const io = fakeIo(async (url, init) => {
      calls.push(`${init?.method ?? 'GET'} ${new URL(String(url)).pathname}`);
      if (String(url).endsWith('/pair')) {
        return Response.json(
          {
            id,
            link: `http://127.0.0.1:9340/pair/${id}#code`,
            claim: 'k'.repeat(43),
            codeUntil: new Date(Date.now() + CODE_MS).toISOString(),
          },
          { status: 201 },
        );
      }
      if (String(url).endsWith('/ack')) return Response.json({ acked: true });
      return Response.json(reads.shift());
    });
    assert.equal(await pair({ agent: 'my-agent', tokenFile }, 9340, io), 0);
    assert.deepEqual(calls, ['POST /pair', `GET /pair/${id}/state`, `GET /pair/${id}/state`, `POST /pair/${id}/ack`]);
    assert.equal(statSync(tokenFile).mode & 0o777, 0o600);
    assert.deepEqual(readTokenFile(tokenFile), {
      v: 1,
      relay: 'http://127.0.0.1:9340',
      pairing: id,
      token,
      agent: 'my-agent',
      port: 9340,
    });
    assert.ok(!io.lines.join('\n').includes(token), 'the token is never printed');
  });

  it('fails naming why when the person refuses or the link expires', async () => {
    for (const [answer, words] of [
      [{ state: 'refused' }, /refused/],
      [{ state: 'expired' }, /10 minutes/],
      [{ state: 'ended', why: 'allowed in Brave, not in the expected edge' }, /expected edge/],
    ] as const) {
      const io = fakeIo(async (url) =>
        String(url).endsWith('/pair')
          ? Response.json(
              { id: 'I'.repeat(22), link: 'l', claim: 'c', codeUntil: new Date(Date.now() + CODE_MS).toISOString() },
              { status: 201 },
            )
          : Response.json(answer),
      );
      assert.equal(await pair({ agent: 'my-agent', tokenFile: join(folder, `${answer.state}.json`) }, 9340, io), 3);
      assert.match(io.errors.join('\n'), words);
    }
  });
});

describe('a paired agent whose pairing ended', () => {
  it('is told so, not that another program took the port', async () => {
    const relay = await startRelay();
    try {
      const tokenFile = join(folder, 'ended.json');
      const file = {
        v: 1,
        relay: `http://127.0.0.1:${relay.config.port}`,
        pairing: 'E'.repeat(22),
        token: 't'.repeat(43),
        agent: 'my-agent',
      };
      writeFileSync(tokenFile, JSON.stringify(file), { mode: 0o600 });
      const cli = join(import.meta.dirname, '..', 'src', 'cli', 'main.ts');
      // async: the relay answers from this process, so a blocking spawn would starve it
      const run = await new Promise<{ status: number | null; stderr: string }>((resolve) => {
        execFile(
          process.execPath,
          [cli, 'status'],
          {
            encoding: 'utf8',
            env: { ...process.env, TABRIKA_TOKEN_FILE: tokenFile, TABRIKA_HOME: join(folder, 'unused') },
            timeout: 20_000,
          },
          (error, _stdout, stderr) => resolve({ status: error === null ? 0 : (error.code as number | null), stderr }),
        );
      });
      assert.equal(run.status, 3, run.stderr);
      assert.match(run.stderr, /your pairing has ended/);
      assert.ok(!run.stderr.includes(file.token));
    } finally {
      await relay.stop();
    }
  });
});

function fakeIo(answer: (url: RequestInfo | URL, init?: RequestInit) => Promise<Response>): PairIo & {
  lines: string[];
  errors: string[];
} {
  const lines: string[] = [];
  const errors: string[] = [];
  return {
    fetch: answer as typeof fetch,
    sleep: async () => {},
    now: Date.now,
    out: (line) => lines.push(line),
    err: (line) => errors.push(line),
    lines,
    errors,
  };
}
