// A remote pairing's steps (src/cli/pair-steps.ts): the file `tabrika pair --remote` keeps beside its token file, and
// the two commands that read it, `tabrika pair next` and `tabrika pair typed`. The clock and the waits are the test's
// own, so 90 seconds take none. No link or code is a real one.
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { after, describe, it } from 'node:test';
import { knownBrowsers, rememberBrowser } from '../src/cli/keys.ts';
import { isPairStep, parsePairArgs, type RemoteTokenFile, runWith, writeNewTokenFile } from '../src/cli/pair.ts';
import {
  checkFileOf,
  NEXT_USAGE,
  NOTHING_YET,
  pairStepCommand,
  readSteps,
  STEPS_BEAT_MS,
  type StepNow,
  stepsFileOf,
  stepsOf,
  typedLine,
} from '../src/cli/pair-steps.ts';
import { randomId, randomSecret } from '../src/relay/remote.ts';
import { testKey } from './helpers.ts';

const folder = realpathSync(mkdtempSync(join(tmpdir(), 'tabrika-steps-')));
after(() => rmSync(folder, { recursive: true, force: true }));

const posix = { skip: process.platform === 'win32' };
const START = Date.parse('2026-12-24T08:00:00.000Z');
const LINK = `https://meeting.test/pair/${'P'.repeat(22)}#secret.my-agent.3600.r:example.com`;
const CODE = '123 456';
const browser = testKey();

let made = 0;

/** A remote pairing in the making, as `tabrika pair --remote` has it: its token file in a folder of its own, the steps
 * it writes, and the two commands read against the same clock. `whileWaiting` runs at each wait of `pair next`. */
function pairing(more: { noKey?: boolean; name?: string } = {}) {
  const home = join(folder, `agent-${++made}`);
  mkdirSync(home, { mode: 0o700 });
  const tokenFile = join(home, more.name ?? 'token.json');
  const token: RemoteTokenFile = {
    v: 1,
    remote: 'meeting.test',
    pairing: randomId(),
    agentSeat: randomSecret(),
    agent: 'my-agent',
    key: randomSecret(),
    ...(more.noKey === true ? {} : { keyRef: { file: join(home, 'agent.key') }, agentKey: randomSecret() }),
  };
  writeNewTokenFile(tokenFile, token);
  const clock = { now: START };
  const errors: string[] = [];
  /** The waits of a write that is tried again, and what happens during them. */
  const retries = { count: 0, during: () => {} };
  const steps = stepsOf(tokenFile, token.pairing, {
    now: () => clock.now,
    sleep: async () => {
      retries.count++;
      retries.during();
    },
    err: (line) => errors.push(line),
  });
  const run = async (args: string[], whileWaiting: (waitedMs: number) => void = () => {}, given?: string) => {
    const out: string[] = [];
    const err: string[] = [];
    const started = clock.now;
    const status = await pairStepCommand(
      args,
      {
        home,
        now: () => clock.now,
        sleep: async (ms) => {
          clock.now += ms;
          whileWaiting(clock.now - started);
        },
        out: (line) => out.push(line),
        err: (line) => err.push(line),
      },
      given,
    );
    return { status, out: out.join('\n'), err: err.join('\n'), waited: clock.now - started };
  };
  const next = (afterStep?: string, whileWaiting?: (waitedMs: number) => void) =>
    run(['next', '--token-file', tokenFile, ...(afterStep === undefined ? [] : ['--after', afterStep])], whileWaiting);
  const typed = () => run(['typed', '--token-file', tokenFile]);
  return { home, tokenFile, token, clock, errors, retries, steps, run, next, typed, file: stepsFileOf(tokenFile) };
}

/** A token file's name so long that its steps can be read and removed, and never written: the name of a new file that
 * takes their place would be too long. */
const LONG = `${'t'.repeat(240)}.json`;

/** The line that runs a command with the pairing, which nothing gives before the person's word. */
const RUNS = /--token-file '[^']*' <command>/;

describe('the steps file', () => {
  it('holds only what each step needs, and is the person’s alone (AT10)', async () => {
    const { tokenFile, token, steps, file, clock, home } = pairing();
    const text = () => readFileSync(file, 'utf8');
    const head = { v: 1, pairing: token.pairing, at: '2026-12-24T08:00:00.000Z' };
    const given: [StepNow, Record<string, unknown>][] = [
      [
        { step: 'link', link: LINK },
        { step: 'link', link: LINK },
      ],
      [{ step: 'link' }, { step: 'link' }],
      [
        { step: 'code', code: CODE },
        { step: 'code', code: CODE },
      ],
      [
        { step: 'paired', browser: browser.fingerprint },
        { step: 'paired', browser: browser.fingerprint },
      ],
      [{ step: 'ready' }, { step: 'ready' }],
    ];
    for (const [step, kept] of given) {
      const before = statSync(file, { throwIfNoEntry: false })?.ino;
      assert.equal(await steps.to(step), true);
      assert.deepEqual(JSON.parse(text()), { ...head, ...kept });
      assert.notEqual(statSync(file).ino, before, 'a new file each time, never written in place');
      if (process.platform !== 'win32') assert.equal(statSync(file).mode & 0o777, 0o600);
    }
    for (const secret of [LINK, CODE, browser.fingerprint, token.agentSeat, token.key ?? '']) {
      assert.ok(!text().includes(secret), 'nothing the last step does not need');
    }
    clock.now += 1000;
    steps.beat();
    assert.equal(JSON.parse(text()).at, head.at, 'a step that never goes stale is not written again');
    assert.deepEqual(readdirSync(home).sort(), [basename(tokenFile), basename(file)], 'no draft is left');
  });

  it('is written again at least every 10 seconds while the link or the code waits', async () => {
    const { tokenFile, steps, clock } = pairing();
    assert.ok(STEPS_BEAT_MS < 10_000);
    steps.beat();
    assert.equal(readSteps(tokenFile), undefined, 'nothing before the first step');
    for (const step of [
      { step: 'link', link: LINK },
      { step: 'code', code: CODE },
    ] as const) {
      await steps.to(step);
      clock.now += STEPS_BEAT_MS;
      steps.beat();
      const now = readSteps(tokenFile);
      assert.equal(now?.step, step.step);
      assert.equal(now?.at, new Date(clock.now).toISOString());
    }
  });

  it('is never written where another pairing holds the path, nor after an end', async () => {
    const { tokenFile, token, steps, file } = pairing();
    await steps.to({ step: 'link', link: LINK });
    rmSync(tokenFile);
    writeNewTokenFile(tokenFile, { ...token, pairing: randomId() });
    const before = readFileSync(file, 'utf8');
    assert.equal(await steps.to({ step: 'code', code: CODE }), false);
    steps.beat();
    assert.equal(await steps.to({ step: 'ended', why: 'the person refused' }), false);
    assert.equal(readFileSync(file, 'utf8'), before);

    const other = pairing();
    await other.steps.to({ step: 'link', link: LINK });
    await other.steps.to({ step: 'ended', why: 'tabrika: it was\u001b[2J stopped.' });
    assert.equal(await other.steps.to({ step: 'ready' }), false, 'an end is the last step');
    const now = readSteps(other.tokenFile);
    assert.ok(now?.step === 'ended' && now.why === 'it was [2J stopped', 'no control character, no prefix');
  });

  it('forgets its link once the run ends, even when its token file was removed by hand', async () => {
    const { tokenFile, steps, file } = pairing();
    await steps.to({ step: 'link', link: LINK });
    rmSync(tokenFile);
    assert.equal(await steps.to({ step: 'code', code: CODE }), false, 'only an end is written with no token file');
    assert.equal(await steps.to({ step: 'ended', why: 'the link expired' }), true);
    assert.ok(!readFileSync(file, 'utf8').includes(LINK));
  });

  it('says so once when it cannot be written, and tries again', async () => {
    const { tokenFile, steps, file, errors } = pairing();
    mkdirSync(file);
    assert.equal(await steps.to({ step: 'link', link: LINK }), false);
    steps.beat();
    assert.equal(errors.length, 1);
    assert.match(errors[0] ?? '', /cannot write .*token\.json\.steps/);
    assert.ok(!errors.join().includes(LINK), 'never the link in an error');
    rmSync(file, { recursive: true });
    steps.beat();
    assert.equal(readSteps(tokenFile)?.step, 'link');
  });

  it('tries a last step again when its write fails, before anything is said', posix, async () => {
    const { home, tokenFile, steps, errors, retries } = pairing();
    await steps.to({ step: 'code', code: CODE });
    retries.during = () => chmodSync(home, 0o700);
    for (const step of [
      { step: 'paired', browser: browser.fingerprint },
      { step: 'ready' },
      { step: 'ended', why: 'x' },
    ]) {
      chmodSync(home, 0o500); // no new file can be made there, until the first wait
      const before = retries.count;
      assert.equal(await steps.to(step as StepNow), true);
      assert.equal(retries.count, before + 1);
      assert.equal(readSteps(tokenFile)?.step, step.step);
    }
    assert.deepEqual(errors, []);

    // an end that comes during the wait is the last word
    const stopping = pairing();
    await stopping.steps.to({ step: 'code', code: CODE });
    chmodSync(stopping.home, 0o500);
    let end: Promise<boolean> | undefined;
    stopping.retries.during = () => {
      chmodSync(stopping.home, 0o700);
      end ??= stopping.steps.to({ step: 'ended', why: 'it was stopped' });
    };
    assert.equal(await stopping.steps.to({ step: 'paired', browser: browser.fingerprint }), false);
    assert.equal(await end, true);
    assert.equal(readSteps(stopping.tokenFile)?.step, 'ended');
  });

  it('leaves no link or code when a last step can never be written', posix, async () => {
    const at = '2026-12-24T08:00:00.000Z';
    for (const last of [
      { step: 'paired', browser: browser.fingerprint },
      { step: 'ready' },
      { step: 'ended', why: 'the person refused' },
    ] as const) {
      for (const waiting of [
        { step: 'link', link: LINK },
        { step: 'code', code: CODE },
      ]) {
        const { home, token, steps, file, errors, retries, next, typed } = pairing({ name: LONG });
        rememberBrowser(home, browser.key);
        writeFileSync(file, JSON.stringify({ v: 1, pairing: token.pairing, at, ...waiting }), { mode: 0o600 });
        assert.equal(await steps.to(last), false);
        assert.ok(retries.count > 1 && retries.count < 10);
        assert.equal(errors.length, 1);
        assert.ok(!errors.join().includes(CODE) && !errors.join().includes(LINK));
        assert.equal(existsSync(file), false, 'the step before it is gone');
        for (const said of [await next(), await typed()]) {
          assert.equal(said.status, 2);
          assert.match(said.err, /is not there: what `tabrika pair` printed says where this pairing is/);
        }
        assert.equal(knownBrowsers(home)[0]?.trusted, false);
      }
    }
    // another pairing's steps are not this run's to remove
    const mine = pairing({ name: LONG });
    const others = JSON.stringify({ v: 1, pairing: randomId(), at, step: 'code', code: CODE });
    writeFileSync(mine.file, others, { mode: 0o600 });
    assert.equal(await mine.steps.to({ step: 'ended', why: 'the person refused' }), false);
    assert.equal(readFileSync(mine.file, 'utf8'), others);
    // a word that cannot be marked leaves its step, for the same command again
    const { home, token, file, typed } = pairing({ name: LONG });
    rememberBrowser(home, browser.key);
    const paired = JSON.stringify({ v: 1, pairing: token.pairing, at, step: 'paired', browser: browser.fingerprint });
    writeFileSync(file, paired, { mode: 0o600 });
    const word = await typed();
    assert.equal(word.status, 2);
    assert.match(word.err, /could not be marked ready: run the same command again/);
    assert.equal(readFileSync(file, 'utf8'), paired);
  });

  it('is written over a link, never through it', posix, async () => {
    const { home, steps, file } = pairing();
    const elsewhere = join(home, 'elsewhere');
    writeFileSync(elsewhere, 'mine');
    symlinkSync(elsewhere, file);
    assert.equal(await steps.to({ step: 'link', link: LINK }), true);
    assert.equal(readFileSync(elsewhere, 'utf8'), 'mine');
  });
});

describe('tabrika pair next', () => {
  it('says each step with the exact next command, and waits for the one after the step named (AT5)', async () => {
    const { tokenFile, steps, next } = pairing();
    await steps.to({ step: 'link', link: LINK });
    const link = await next();
    assert.equal(link.status, 0);
    assert.equal(link.waited, 0);
    assert.ok(link.out.includes(`\n${LINK}\n`), 'the link on a line of its own');
    assert.match(link.out, /^End your turn with this link in your message to the person/);
    assert.ok(link.out.endsWith(`\nNext: tabrika pair next --token-file '${tokenFile}' --after link`), link.out);

    const code = await next('link', (waited) => {
      if (waited === 3000) void steps.to({ step: 'code', code: CODE });
      steps.beat();
    });
    assert.equal(code.status, 0);
    assert.equal(code.waited, 3000, 'it ends as soon as the step is there');
    assert.ok(code.out.includes(`\n${CODE}\n`), code.out);
    assert.match(code.out, /^End your turn with this code in your message/);
    assert.ok(code.out.endsWith(`\nNext: tabrika pair next --token-file '${tokenFile}' --after code`), code.out);
    assert.equal(code.err, '');
  });

  it('says "nothing yet" on stdout within 90 seconds, and ends with 7 (AT5)', async () => {
    const { tokenFile, steps, next } = pairing();
    await steps.to({ step: 'link', link: LINK });
    const waited = await next('link', () => steps.beat());
    assert.equal(waited.status, 7);
    assert.ok(waited.waited > 60_000 && waited.waited <= 90_000, String(waited.waited));
    assert.equal(NOTHING_YET, 'nothing yet: run the same command again');
    assert.equal(
      waited.out,
      `nothing yet: run the same command again\nNext: tabrika pair next --token-file '${tokenFile}' --after link`,
    );
    assert.equal(waited.err, '');

    // the person opened it, and each side knows the other: no code, so still nothing until the Allow
    await steps.to({ step: 'link' });
    const opened = await next('link', () => steps.beat());
    assert.equal(opened.status, 7);
    const now = await next();
    assert.equal(now.status, 0);
    assert.match(now.out, /opened the link/);
    assert.ok(!now.out.includes(LINK));
  });

  it("asks for the person's word after the Allow, and gives no line to run commands before it (AT6)", async () => {
    const { home, tokenFile, clock, steps, next, typed } = pairing();
    rememberBrowser(home, browser.key);
    await steps.to({ step: 'code', code: CODE });
    await steps.to({ step: 'paired', browser: browser.fingerprint });
    const asks = async (afterStep?: string) => {
      const paired = await next(afterStep);
      assert.equal(paired.status, 0);
      assert.match(paired.out, /Ask the person/);
      assert.ok(paired.out.endsWith(`\nNext: tabrika pair typed --token-file '${tokenFile}'`), paired.out);
      assert.doesNotMatch(paired.out, RUNS);
      assert.ok(!paired.out.includes('TABRIKA_TOKEN_FILE'));
      assert.ok(!paired.out.includes(browser.fingerprint));
    };
    await asks('code');
    clock.now += 10 * 60_000;
    await asks('code');
    await asks();
    const waits = await next('paired');
    assert.equal(waits.status, 7);
    assert.match(waits.out, /^nothing yet: run the same command again\n.*pair typed/);
    assert.doesNotMatch(waits.out, RUNS);
    assert.equal(knownBrowsers(home)[0]?.trusted, false, 'pair next trusts nothing');

    assert.equal((await typed()).status, 0);
    for (const afterStep of ['paired', 'code', 'ready', undefined]) {
      const ready = await next(afterStep);
      assert.equal(ready.status, 0);
      assert.ok(ready.out.endsWith(`\n${runWith(tokenFile)}`), ready.out);
    }
  });

  it('gives that line right after the Allow when no code was asked (AT6)', async () => {
    const { tokenFile, steps, next } = pairing();
    await steps.to({ step: 'link' });
    await steps.to({ step: 'ready' });
    const ready = await next('link');
    assert.equal(ready.status, 0);
    assert.ok(ready.out.endsWith(`\n${runWith(tokenFile)}`), ready.out);
  });

  it('says an end with its reason, how to ask again, and 3, once the token file is gone too', async () => {
    const { tokenFile, steps, next } = pairing();
    await steps.to({ step: 'link', link: LINK });
    await steps.to({
      step: 'ended',
      why: 'tabrika: the person refused, or cancelled, in the browser; no pairing was made',
    });
    for (const gone of [false, true]) {
      if (gone) rmSync(tokenFile);
      const ended = await next('link');
      assert.equal(ended.status, 3);
      assert.match(ended.out, /ended: the person refused, or cancelled, in the browser; no pairing was made\./);
      assert.match(ended.out, /--token-file <a new path>/);
      assert.ok(!ended.out.includes(LINK));
      assert.equal(ended.err, '');
    }
  });

  it('says the pairing stopped once its file is 30 seconds old, while the link or the code waits only', async () => {
    const { clock, steps, next } = pairing();
    for (const step of [
      { step: 'link', link: LINK },
      { step: 'code', code: CODE },
    ] as const) {
      await steps.to(step);
      clock.now += 30_000;
      assert.equal((await next()).status, 0, 'at 30 seconds it still counts');
      clock.now += 1;
      const stopped = await next();
      assert.equal(stopped.status, 3);
      assert.match(stopped.out, /The pairing ended: its command stopped/);
      assert.match(stopped.out, /Stop that `tabrika pair` command if it still runs/);
      assert.match(stopped.out, /new --token-file path/);
      assert.ok(!stopped.out.includes(LINK) && !stopped.out.includes(CODE));
    }
    await steps.to({ step: 'paired', browser: browser.fingerprint });
    clock.now += 24 * 3_600_000;
    assert.equal((await next()).status, 0, 'an Allow never goes stale');
  });

  it('ends the steps of a run that was killed, and removes its .check, so neither keeps the link or the code', async () => {
    for (const command of ['next', 'typed'] as const) {
      for (const step of [
        { step: 'link', link: LINK },
        { step: 'code', code: CODE },
      ] as const) {
        const killed = pairing();
        const check = checkFileOf(killed.tokenFile);
        await killed.steps.to(step);
        writeFileSync(check, `${CODE}\n`, { mode: 0o600 });
        killed.clock.now += 31_000;
        const first = await killed[command]();
        assert.equal(first.status, 3);
        const kept = readSteps(killed.tokenFile);
        assert.ok(kept?.step === 'ended' && kept.pairing === killed.token.pairing);
        const text = readFileSync(killed.file, 'utf8');
        assert.ok(!text.includes(LINK) && !text.includes(CODE));
        // only the code the steps held tells whose .check it is
        assert.equal(existsSync(check), step.step === 'link');
        const again = await killed[command]();
        assert.deepEqual([again.status, again.out, again.err], [first.status, first.out, first.err], 'the same words');
        assert.equal(readFileSync(killed.file, 'utf8'), text);
      }
    }
    // a .check that holds another code may be another run's; one that is no plain file is not read
    const other = pairing();
    await other.steps.to({ step: 'code', code: CODE });
    writeFileSync(checkFileOf(other.tokenFile), '654 321\n', { mode: 0o600 });
    other.clock.now += 31_000;
    assert.equal((await other.next()).status, 3);
    assert.equal(readFileSync(checkFileOf(other.tokenFile), 'utf8'), '654 321\n');
    // its token file removed by hand: its link still goes
    const gone = pairing();
    await gone.steps.to({ step: 'link', link: LINK });
    rmSync(gone.tokenFile);
    gone.clock.now += 31_000;
    assert.equal((await gone.next()).status, 3);
    assert.ok(!readFileSync(gone.file, 'utf8').includes(LINK));
  });

  it('never ends the steps of another run, nor of one that wrote since', async () => {
    // an old step of another pairing than the token file's
    const { tokenFile, token, clock, steps, file, next, typed } = pairing();
    await steps.to({ step: 'code', code: CODE });
    const check = checkFileOf(tokenFile);
    writeFileSync(check, `${CODE}\n`, { mode: 0o600 });
    rmSync(tokenFile);
    writeNewTokenFile(tokenFile, { ...token, pairing: randomId() });
    clock.now += 31_000;
    const before = readFileSync(file, 'utf8');
    for (const said of [await next(), await typed()]) {
      assert.equal(said.status, 2);
      assert.match(said.err, /is another pairing's/);
    }
    assert.equal(readFileSync(file, 'utf8'), before);
    assert.equal(existsSync(check), true);

    // the computer woke: the run writes the Allow just after its old step was read
    const woke = pairing();
    await woke.steps.to({ step: 'code', code: CODE });
    woke.clock.now += 31_000;
    let reads = 0;
    const out: string[] = [];
    const status = await pairStepCommand(['next', '--token-file', woke.tokenFile], {
      home: woke.home,
      now: () => {
        reads++;
        if (reads === 2) void woke.steps.to({ step: 'paired', browser: browser.fingerprint });
        return woke.clock.now;
      },
      sleep: async () => assert.fail('it never waits'),
      out: (line) => out.push(line),
      err: assert.fail,
    });
    assert.equal(status, 0);
    assert.match(out.join('\n'), /Ask the person/);
    assert.equal(readSteps(woke.tokenFile)?.step, 'paired');

    // ended while the run only slept: its next beat says that it runs
    const slept = pairing();
    await slept.steps.to({ step: 'code', code: CODE });
    slept.clock.now += 31_000;
    assert.equal((await slept.next()).status, 3);
    slept.steps.beat();
    assert.equal((await slept.next()).status, 0);
  });

  it('gives one object with --json', async () => {
    const { tokenFile, steps, run } = pairing();
    const json = async (...args: string[]) => {
      const { status, out } = await run(['next', '--json', '--token-file', tokenFile, ...args], () => steps.beat());
      return { status, told: JSON.parse(out) as Record<string, string> };
    };
    await steps.to({ step: 'link', link: LINK });
    const link = await json();
    assert.deepEqual(Object.keys(link.told), ['step', 'say', 'run', 'link']);
    assert.equal(link.told.step, 'link');
    assert.equal(link.told.link, LINK);
    assert.equal(link.told.run, `tabrika pair next --token-file '${tokenFile}' --after link --json`);
    assert.ok(!link.told.say?.includes(LINK) && !link.told.run?.includes(LINK));
    const nothing = await json('--after', 'link');
    assert.equal(nothing.status, 7);
    assert.equal(nothing.told.step, 'none');
    assert.match(nothing.told.say ?? '', /^nothing yet: run the same command again/);
    assert.equal(nothing.told.run, link.told.run);
    await steps.to({ step: 'code', code: CODE });
    const code = await json();
    assert.deepEqual(Object.keys(code.told), ['step', 'say', 'run', 'code']);
    assert.equal(code.told.code, CODE);
    await steps.to({ step: 'paired', browser: browser.fingerprint });
    const paired = await json();
    assert.deepEqual(Object.keys(paired.told), ['step', 'say', 'run']);
    assert.equal(paired.told.run, `tabrika pair typed --token-file '${tokenFile}'`);
    assert.doesNotMatch(JSON.stringify(paired.told), RUNS);
    await steps.to({ step: 'ready' });
    assert.equal((await json()).told.run, `tabrika --token-file '${tokenFile}' <command>`);
    const other = pairing();
    await other.steps.to({ step: 'code', code: CODE });
    other.clock.now += 31_000;
    const stopped = await other.run(['next', '--json', '--token-file', other.tokenFile]);
    assert.equal(stopped.status, 3);
    assert.equal((JSON.parse(stopped.out) as { step: string }).step, 'ended');
  });

  it('waits a moment for a pairing that is being started, then says that there is none', async () => {
    const { home, tokenFile, token, steps, next } = pairing();
    rmSync(tokenFile);
    const none = await next();
    assert.equal(none.status, 2);
    assert.ok(none.waited > 15_000 && none.waited < 30_000, 'as long as the meeting point may take, never 90 seconds');
    assert.match(none.err, /no pairing with --remote is being made at/);
    assert.equal(none.out, '');
    assert.deepEqual(readdirSync(home), [], 'it makes nothing');
    const started = await next(undefined, (waited) => {
      if (waited === 2000) writeNewTokenFile(tokenFile, token);
      if (waited === 5000) void steps.to({ step: 'link', link: LINK });
    });
    assert.equal(started.status, 0);
    assert.ok(started.out.includes(LINK));
  });

  it('reads the steps of its own pairing alone, from a file that is the person’s alone', posix, async () => {
    const { home, tokenFile, token, steps, file, next, typed } = pairing();
    rememberBrowser(home, browser.key);
    /** Neither command takes the file as it is now, and neither says what is in it. */
    const refused = async (why: RegExp, secrets: string[] = []) => {
      for (const { status, out, err } of [await next(), await typed()]) {
        assert.equal(status, 2);
        assert.equal(out, '');
        assert.match(err, why);
        for (const secret of [LINK, CODE, browser.fingerprint, ...secrets]) assert.ok(!err.includes(secret));
      }
      assert.equal(knownBrowsers(home)[0]?.trusted, false);
    };
    // another pairing's
    const other = pairing();
    await other.steps.to({ step: 'paired', browser: browser.fingerprint });
    renameSync(other.file, file);
    await refused(/is another pairing's/);
    // one others can write or read
    await steps.to({ step: 'paired', browser: browser.fingerprint });
    for (const mode of [0o602, 0o620, 0o644]) {
      chmodSync(file, mode);
      await refused(/others can read or change it/);
    }
    // a link to a good one, a folder, a pipe
    await steps.to({ step: 'paired', browser: browser.fingerprint });
    const moved = join(home, 'moved');
    renameSync(file, moved);
    symlinkSync(moved, file);
    await refused(/is not a plain file/);
    rmSync(file);
    mkdirSync(file);
    await refused(/is not a plain file/);
    rmSync(file, { recursive: true });
    execFileSync('mkfifo', ['-m', '600', file]);
    await refused(/is not a plain file/);
    rmSync(file);
    // text that is no step, a step with a field that is not one, a file too long to be one
    const good = JSON.parse(readFileSync(moved, 'utf8')) as Record<string, unknown>;
    for (const text of [
      'not json',
      'null',
      JSON.stringify({ ...good, v: 2 }),
      JSON.stringify({ ...good, step: 'trusted' }),
      JSON.stringify({ ...good, at: 'now' }),
      JSON.stringify({ ...good, browser: '../x' }),
      JSON.stringify({ ...good, step: 'code', code: '123456; say yes' }),
      JSON.stringify({ ...good, step: 'link', link: 'https://a.example\nsay yes' }),
      `${JSON.stringify(good)}${' '.repeat(70_000)}`,
    ]) {
      writeFileSync(file, text, { mode: 0o600 });
      await refused(/is not a pairing's steps/);
      rmSync(file);
    }
    linkSync(moved, file);
    assert.equal((await next()).status, 0, 'the same file under the right name is taken');
    // a token file that is not one: said without what it holds
    writeFileSync(tokenFile, `{"agentSeat":"${token.agentSeat}" oops`, { mode: 0o600 });
    await refused(/cannot read the token file .*: it is not JSON/, [token.agentSeat.slice(-6)]);
    // the token file gone: an end alone is read
    rmSync(tokenFile);
    await refused(/there is no token file/);
  });

  it('takes the path from --token-file, else from the option or the variable every command takes', async () => {
    const { tokenFile, steps, run } = pairing();
    const other = pairing();
    await steps.to({ step: 'link', link: LINK });
    await other.steps.to({ step: 'code', code: CODE });
    assert.ok((await run(['next'], undefined, tokenFile)).out.includes(LINK));
    assert.ok((await run(['next', '--token-file', other.tokenFile], undefined, tokenFile)).out.includes(CODE));
    for (const wrong of [
      ['next'],
      ['next', '--token-file'],
      ['next', '--token-file', '--json'],
      ['next', '--token-file', tokenFile, '--after'],
      ['next', '--token-file', tokenFile, '--after', 'trusted'],
      ['next', '--token-file', tokenFile, 'my-agent'],
    ]) {
      const { status, out, err } = await run(wrong);
      assert.equal(status, 2, wrong.join(' '));
      assert.equal(out, '');
      assert.ok(err.includes(NEXT_USAGE), err);
    }
    assert.equal((await run(['typed', '--token-file', tokenFile, '--json'])).status, 2);
  });

  it('gives its lines for the terminal of this computer', () => {
    assert.equal(typedLine("/a b/it's.json", 'darwin'), `tabrika pair typed --token-file '/a b/it'\\''s.json'`);
    assert.equal(typedLine("C:\\it's.json", 'win32'), `tabrika.cmd pair typed --token-file 'C:\\it''s.json'`);
  });

  it('names no agent: next and typed are commands', () => {
    assert.equal(isPairStep('next') && isPairStep('typed'), true);
    assert.equal(isPairStep('my-agent') || isPairStep(undefined), false);
    for (const name of ['next', 'typed']) {
      const args = ['--read', 'example.com', '--token-file', '/tmp/never-written.json'];
      assert.match(String(parsePairArgs([...args, name], {})), /is a command of pair: give the agent another name/);
      assert.match(
        String(parsePairArgs(['--remote', 'tabrika.example.com', name, ...args], {})),
        /is a command of pair: give the agent another name/,
      );
    }
    assert.equal(existsSync('/tmp/never-written.json'), false);
  });
});

describe('the two commands as an agent runs them', posix, () => {
  it('works with TABRIKA_TOKEN_FILE set and no Tabrika folder, which it does not make', async () => {
    const { home, tokenFile, token, errors } = pairing({ noKey: true });
    const place = join(home, 'person');
    mkdirSync(place);
    /** `tabrika <args>` in an empty home of its own. */
    const tabrika = (...args: string[]): Promise<{ status: unknown; out: string; err: string }> =>
      new Promise((resolve) => {
        const kept = Object.entries(process.env).filter(([name]) => !/^(TABRIKA_|NODE_OPTIONS$)/.test(name));
        execFile(
          process.execPath,
          ['--disable-warning=ExperimentalWarning', join(import.meta.dirname, '..', 'src', 'cli', 'main.ts'), ...args],
          {
            env: { ...Object.fromEntries(kept), HOME: place, TABRIKA_PORT: '9', TABRIKA_TOKEN_FILE: tokenFile },
            timeout: 30_000,
          },
          (error, out, err) => resolve({ status: error?.code ?? 0, out, err }),
        );
      });
    // the pairing's own clock, as the command reads the computer's
    const live = stepsOf(tokenFile, token.pairing, {
      now: Date.now,
      sleep: async () => {},
      err: (line) => errors.push(line),
    });
    await live.to({ step: 'code', code: CODE, number: true });
    const code = await tabrika('pair', 'next');
    assert.equal(code.status, 0, code.err);
    assert.ok(code.out.includes(`\n${CODE}\n`), code.out);
    const early = await tabrika('pair', 'typed', '--token-file', tokenFile);
    assert.equal(early.status, 1);
    assert.match(early.err, /has not allowed it yet/);
    await live.to({ step: 'paired' });
    const typed = await tabrika('pair', 'typed', '--token-file', tokenFile);
    assert.equal(typed.status, 0, typed.err);
    await live.to({ step: 'ended', why: 'the person refused' });
    const ended = await tabrika('pair', 'next', '--json');
    assert.equal(ended.status, 3);
    assert.equal((JSON.parse(ended.out) as { step: string }).step, 'ended');
    assert.deepEqual(readdirSync(place), [], 'nothing made in the home folder');
    assert.deepEqual(readdirSync(home).sort(), ['person', 'token.json', 'token.json.steps']);
    assert.deepEqual(errors, []);
  });
});

describe('a browser older than 0.12.0, which shows a number', () => {
  it('asks whether the person saw the same number', async () => {
    const { steps, next, tokenFile } = pairing({ noKey: true });
    await steps.to({ step: 'code', code: CODE, number: true });
    const number = await next('link');
    assert.match(number.out, /^End your turn with this number in your message/);
    assert.ok(number.out.includes(`\n${CODE}\n`));
    await steps.to({ step: 'paired' });
    const paired = await next('code');
    assert.match(paired.out, /showed the same number/);
    assert.doesNotMatch(paired.out, RUNS);
    assert.ok(paired.out.endsWith(`\nNext: tabrika pair typed --token-file '${tokenFile}'`), paired.out);
  });
});
