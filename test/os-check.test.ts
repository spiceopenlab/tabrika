// The optional check at Allow (0.13.1): the computer's own helpers, run with a fake `run` (test/helpers.ts) in every case
// but Linux, which runs none; and the relay asking it before it records an Allow, and before the check is turned off.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import {
  ARM_MS,
  choose,
  menuItems,
  OS_CHECK_ITEM,
  OS_CHECK_TITLE,
  onAllow,
  onCode,
  PAGE_FINAL,
  PAGE_START,
  type PageModel,
  pageState,
  pageView,
  whenText,
} from '../extension/src/pairing.ts';
import type { PairPrompt } from '../extension/src/protocol.ts';
import { OS_OFF_TEXT, OS_ON_TEXT, osStaysOffText } from '../src/relay/allow-check.ts';
import { meetingPointPath, osCheckPath, savedOsCheck, saveOsCheck } from '../src/relay/config.ts';
import { AGENT_ALPN, agentProof, spacedCode } from '../src/relay/key-proof.ts';
import {
  askOs,
  OS_CHECK_MS,
  OSASCRIPT,
  OsCheckFailed,
  type OsRun,
  osCheckAvailable,
  type Ran,
  runHelper,
  TEXT_VARIABLE,
} from '../src/relay/os-check.ts';
import {
  AUTH,
  FakeExtension,
  FakeVerifier,
  openLink,
  startRelay,
  type TestRelay,
  testSigner,
  until,
} from './helpers.ts';
import { MemoryMeetingPoint } from './meeting-point.ts';

/** A name the person saved with a quote and a line end in it: it reaches the computer's prompt as it is. */
const ODD_NAME = 'my"agent\nx';

/** A fake `run` that answers each call with `ran`, recording the calls. */
function answering(ran: Ran): OsRun & { calls: { file: string; args: readonly string[]; env: object; ms: number }[] } {
  const calls: { file: string; args: readonly string[]; env: object; ms: number }[] = [];
  const run = async (file: string, args: readonly string[], options: { env: object; timeoutMs: number }) => {
    calls.push({ file, args, env: options.env, ms: options.timeoutMs });
    return ran;
  };
  return Object.assign(run, { calls });
}

describe("the computer's own check (AT13)", () => {
  it('asks Touch ID by osascript at its full path, the words after `--` as an argument, never in the script', async () => {
    const text = `Allow ${ODD_NAME} in Google Chrome (someone@example.com) until 10:45?`;
    const yes = answering({ code: 0, stdout: 'yes\n' });
    assert.equal(await askOs(text, yes, { platform: 'darwin', env: {} }), true);
    const [call] = yes.calls;
    assert.equal(call?.file, OSASCRIPT);
    assert.equal(call?.args.at(-1), text, 'the words arrive unchanged');
    assert.equal(call?.args.at(-2), '--', 'a word that starts with - is no option');
    assert.ok(!call?.args.slice(0, -1).some((arg) => arg.includes(ODD_NAME)), 'never inside the script');
    assert.equal(call?.ms, OS_CHECK_MS);
    assert.equal(OS_CHECK_MS, 60_000);
    // anything but yes is no: a no, a cancel, a helper that failed or that its time limit stopped, a yes it did not exit on
    for (const ran of [
      { code: 0, stdout: 'no\n' },
      { code: 0, stdout: 'error' },
      { code: 1, stdout: '' },
      { code: null, stdout: '' },
      { code: 1, stdout: 'yes' },
    ]) {
      assert.equal(await askOs(text, answering(ran), { platform: 'darwin', env: {} }), false, JSON.stringify(ran));
    }
    const thrown: OsRun = async () => {
      throw new Error('no such program');
    };
    assert.equal(await askOs(text, thrown, { platform: 'darwin', env: {} }), false);
  });

  it("asks Windows Hello by the system's own PowerShell, the words in its environment, never in its arguments", async () => {
    const text = `Allow ${ODD_NAME} in Microsoft Edge (someone) until 10:45?`;
    const env = { SystemRoot: 'D:\\Windows', PATH: 'C:\\evil' };
    const verified = answering({ code: 0, stdout: 'Verified' });
    assert.equal(await askOs(text, verified, { platform: 'win32', env }), true);
    const [call] = verified.calls;
    assert.equal(call?.file, 'D:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe');
    assert.ok(!call?.args.some((arg) => arg.includes('my"agent')), "PowerShell's -Command would read it as code");
    assert.equal(
      (call?.env as Record<string, string> | undefined)?.[TEXT_VARIABLE],
      text,
      'the words arrive unchanged',
    );
    assert.equal(await askOs(text, answering({ code: 0, stdout: 'Canceled' }), { platform: 'win32', env }), false);
    assert.equal(
      await askOs(text, answering({ code: 0, stdout: 'RetriesExhausted' }), { platform: 'win32', env }),
      false,
    );
    // %SystemRoot% counts only as a drive's own Windows folder, in any case; anything else runs C:\Windows's PowerShell
    const powershell = async (SystemRoot: string) => {
      const ran = answering({ code: 0, stdout: 'Verified' });
      await askOs(text, ran, { platform: 'win32', env: { SystemRoot } });
      return ran.calls[0]?.file;
    };
    assert.equal(await powershell('e:\\WINDOWS'), 'e:\\WINDOWS\\System32\\WindowsPowerShell\\v1.0\\powershell.exe');
    for (const SystemRoot of [
      'D:\\Win',
      'D:\\Windows\\',
      'D:\\Windows\\..\\evil',
      '\\\\server\\Windows',
      'D:/Windows',
      '',
    ])
      assert.equal(
        await powershell(SystemRoot),
        'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
        SystemRoot,
      );
  });

  it("takes only the system's own answer as can or cannot, and a helper that fails as neither; Linux never can", async () => {
    const ask = (platform: NodeJS.Platform, ran: Ran) => osCheckAvailable(platform, answering(ran), { env: {} });
    assert.equal(await ask('darwin', { code: 0, stdout: 'available\n' }), true);
    assert.equal(await ask('darwin', { code: 0, stdout: 'unavailable\n' }), false);
    await assert.rejects(ask('darwin', { code: 1, stdout: '' }), OsCheckFailed);
    await assert.rejects(ask('darwin', { code: null, stdout: '' }), OsCheckFailed, 'its time limit');
    await assert.rejects(ask('darwin', { code: 0, stdout: 'maybe' }), OsCheckFailed);
    assert.equal(await ask('win32', { code: 0, stdout: 'Available' }), true);
    for (const cannot of ['DeviceNotPresent', 'NotConfiguredForUser', 'DisabledByPolicy'])
      assert.equal(await ask('win32', { code: 0, stdout: cannot }), false, cannot);
    // a busy device is a check that failed, never "cannot ask", so it never turns the check off with no prompt
    await assert.rejects(ask('win32', { code: 0, stdout: 'DeviceBusy' }), OsCheckFailed);
    await assert.rejects(ask('win32', { code: 0, stdout: 'Unknown' }), OsCheckFailed);
    // the real function on Linux: no helper to run, so it cannot ask, and asking is no
    assert.equal(await osCheckAvailable('linux'), false);
    assert.equal(await askOs('Allow my-agent?', undefined, { platform: 'linux' }), false);
  });

  it('runs a program with no shell, its words intact, and stops it at its time limit', async () => {
    const text = 'a "quote"\nand $(echo a shell) ; & | %PATH%';
    const echoed = await runHelper(process.execPath, ['-e', 'process.stdout.write(process.argv[1])', text], {
      env: process.env,
      timeoutMs: 10_000,
    });
    assert.deepEqual(echoed, { code: 0, stdout: text });
    const slow = await runHelper(process.execPath, ['-e', 'setTimeout(() => {}, 10_000)'], {
      env: process.env,
      timeoutMs: 200,
    });
    assert.equal(slow.code, null, 'stopped at its limit: no answer');
    const failed = await runHelper(process.execPath, ['-e', 'process.exit(3)'], {
      env: process.env,
      timeoutMs: 10_000,
    });
    assert.equal(failed.code, 3);
  });

  it('reads the switch as off only for a missing file or one that does not say on; a read that fails is on', () => {
    const home = mkdtempSync(join(tmpdir(), 'tabrika-os-check-'));
    try {
      assert.equal(savedOsCheck(home), false, 'no file: off');
      writeFileSync(osCheckPath(home), 'off\n');
      assert.equal(savedOsCheck(home), false, 'a file that says anything but on: off');
      saveOsCheck(home, true);
      assert.equal(savedOsCheck(home), true);
      saveOsCheck(home, false);
      assert.equal(savedOsCheck(home), false);
      // a folder in its place cannot be read: on, so each Allow still asks, and the menu shows it on
      mkdirSync(osCheckPath(home));
      assert.equal(savedOsCheck(home), true);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('shows the switch in the menu while the check is on or the computer can ask, never when off and it cannot', () => {
    const now = new Date();
    const item = (on: boolean, available: boolean) =>
      menuItems([], {}, now, { osCheck: { on, available } }).find(({ id }) => id === OS_CHECK_ITEM);
    assert.deepEqual(item(false, true), { id: OS_CHECK_ITEM, title: OS_CHECK_TITLE, type: 'checkbox', checked: false });
    assert.deepEqual(item(true, true), { id: OS_CHECK_ITEM, title: OS_CHECK_TITLE, type: 'checkbox', checked: true });
    assert.equal(item(true, false)?.checked, true, 'on: shown, so it can be turned off');
    assert.equal(item(false, false), undefined, 'off and the computer cannot ask: none');
    assert.equal(
      menuItems([], {}, now).some(({ id }) => id === OS_CHECK_ITEM),
      false,
      'an older relay says nothing',
    );
    // it keeps its place within Chrome's 6 items at the top
    const list = Array.from({ length: 7 }, (_, at) => ({
      id: String(at).repeat(22),
      agent: `agent-${at}`,
      until: new Date(now.getTime() + (at + 1) * 60_000).toISOString(),
    }));
    const many = menuItems(list, {}, now, { osCheck: { on: true, available: true } });
    assert.ok(many.filter((each) => each.parentId === undefined).length <= 6);
    assert.equal(many.at(-1)?.id, OS_CHECK_ITEM);
  });
});

describe('the page while the computer asks (AT13)', () => {
  const until = new Date(Date.now() + 3_600_000).toISOString();
  const link: PairPrompt = {
    tabId: 7,
    link: 'L'.repeat(22),
    state: 'new',
    agent: 'printer-bot',
    browser: 'Brave (someone)',
    until,
    host: 'meeting.test',
    sites: [{ host: 'example.com', write: false }],
    askedForMs: 3_600_000,
    card: { calls: 'printer-bot' },
  };
  const matched = { ...link, card: { calls: 'printer-bot', matched: true } };
  const shown = (state: PairPrompt['state']): PairPrompt => ({ ...matched, state });

  it('keeps the typed code and the name under confirming and unavailable, and Allow turns on 1.5 s after the card is back', () => {
    const t0 = 1_000_000;
    let model: PageModel = pageState(link, PAGE_START, t0);
    model = onCode(model, '123 456').model;
    model = pageState(matched, model, t0 + 100);
    model = choose(model, { kind: 'name', name: 'Printer' });
    model = pageState(matched, model, t0 + 100 + ARM_MS);
    const first = onAllow(model);
    assert.deepEqual(first.send, {
      kind: 'pairAnswer',
      allow: true,
      grant: { sites: [{ host: 'example.com', write: false }], forMs: 3_600_000 },
      typed: '123456',
      name: 'Printer',
    });
    // the computer asks: no button, and no second answer
    model = pageState(shown('confirming'), first.model, t0 + 2000);
    const confirming = pageView(model, new Date(t0 + 2000));
    assert.equal(confirming.title, 'Confirm on your computer with Touch ID or Windows Hello…');
    assert.equal(confirming.detail, 'Nothing is shared until you do.');
    assert.equal(confirming.allow, undefined);
    assert.equal(onAllow(model).send, undefined);
    // it cannot ask: the page says how to pair without it
    model = pageState(shown('unavailable'), model, t0 + 2100);
    const unavailable = pageView(model, new Date(t0 + 2100));
    assert.equal(unavailable.title, "Your computer can't confirm right now.");
    assert.equal(unavailable.detail, `To pair without it: right-click the Tabrika icon and untick ${OS_CHECK_TITLE}.`);
    assert.equal(unavailable.allow, undefined);
    assert.ok(!PAGE_FINAL.includes('unavailable'), 'the page reads on: the card may come back');
    // the person turned the check off: the card is back with what they typed, and Allow waits 1.5 s again
    const back = t0 + 5000;
    model = pageState(matched, model, back);
    assert.equal(pageView(model, new Date(back)).allowOff, true);
    assert.equal(pageView(model, new Date(back + ARM_MS)).allowOff, false);
    assert.deepEqual(onAllow(model).send, first.send);
  });

  it('ends a link the computer did not confirm with failed: no button, and the page reads no more', () => {
    const model = pageState(shown('failed'), PAGE_START, 1_000);
    const view = pageView(model);
    assert.equal(view.title, 'Not confirmed. Nothing was paired.');
    assert.equal(view.detail, 'Ask the agent for a new link.');
    assert.equal(view.allow, undefined);
    assert.equal(view.refuse, undefined);
    assert.ok(PAGE_FINAL.includes('failed'));
  });

  it("words a first change's card while the computer asks, cannot ask, or did not confirm", () => {
    const write: PairPrompt = {
      tabId: 9,
      link: '',
      state: 'first-write',
      agent: 'my-agent',
      until,
      site: 'crm.example.com',
    };
    const view = (state: PairPrompt['state']) => pageView(pageState({ ...write, state }, PAGE_START, 1_000));
    assert.equal(view('confirming').title, 'Confirm on your computer with Touch ID or Windows Hello…');
    assert.equal(view('confirming').allow, undefined);
    assert.equal(view('failed').title, 'Not confirmed, so my-agent can still only look at crm.example.com.');
    assert.match(view('unavailable').detail, new RegExp(`untick ${OS_CHECK_TITLE}`));
    assert.equal(view('unavailable').allow, undefined);
    // its Allow waits for the relay's answer: no button, and the page reads on
    assert.equal(view('holding').title, 'Waiting for Tabrika to answer…');
    assert.match(view('holding').detail, /nothing changes until then/);
    assert.equal(view('holding').allow, undefined);
    assert.equal(view('holding').refuse, undefined);
    assert.ok(!PAGE_FINAL.includes('holding'));
  });
});

describe('the relay asks the computer before it records an Allow (AT13)', () => {
  const GRANT = { sites: [{ host: 'example.com', write: false }], forMs: 8 * 3_600_000 };
  let meetingPoint: MemoryMeetingPoint;
  let verifier: FakeVerifier;
  let relay: TestRelay;
  let extension: FakeExtension;
  let now = Date.now();

  beforeEach(async () => {
    now = Date.now();
    meetingPoint = new MemoryMeetingPoint();
    verifier = new FakeVerifier();
    relay = await startRelay({ meetingPoint, clock: () => now, keyAskMs: 200, osCheck: verifier.options });
    writeFileSync(meetingPointPath(relay.config.home), `${meetingPoint.host}\n`);
    extension = await FakeExtension.connect(
      relay.config.socketPath,
      'Brave',
      undefined,
      'someone',
      undefined,
      'O'.repeat(22),
    );
    await until(() => extension.sent('pairings')[0], 'the relay taking the browser');
  });

  afterEach(async () => {
    extension.close();
    await relay.stop();
  });

  const base = () => `http://127.0.0.1:${relay.config.port}`;
  const allowedIds = async (): Promise<string[]> => {
    const answer = await fetch(`${base()}/pairings`, { headers: AUTH });
    const { pairings } = (await answer.json()) as { pairings: { id: string; state: string }[] };
    return pairings.filter(({ state }) => state === 'allowed').map(({ id }) => id);
  };

  /** A remote link of `agent` whose agent proved a key saved under `name` and trusts the browser: a known card, two
   * clicks. */
  async function known(name: string, tabId = 7, agent = 'my-agent') {
    const signer = testSigner();
    extension.savedAgents.set(signer.fingerprint, { name, since: '2026-12-19T09:00:00.000Z' });
    const link = await openLink(meetingPoint, extension, { agent, tabId });
    await link.page('waiting-agent');
    const socket = await link.connect(AGENT_ALPN);
    const proof = await agentProof(socket, signer, () => true);
    socket.end();
    await link.page('known');
    return { ...link, typed: spacedCode(proof.code) };
  }

  const allow = (link: { id: string; code: string }) =>
    extension.send({ event: 'pairAnswer', id: link.id, code: link.code, allow: true, grant: GRANT });

  /** A link on this computer that names a Write site, opened in tab `tabId`. */
  async function localLink(agent: string, tabId: number) {
    const answer = await fetch(`${base()}/pair`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ agent, sites: [{ host: 'crm.example.com', write: true }] }),
    });
    const body = (await answer.json()) as { link: string; claim: string };
    const [, id = '', code = ''] = /\/pair\/([^#]+)#(.+)$/.exec(body.link) ?? [];
    extension.send({ event: 'pairOpened', tabId, id, code });
    const pages = () => extension.sent('pairPrompt').filter((request) => request.link === id);
    await until(() => pages().find(({ state }) => state === 'ask'), 'the ask');
    return { id, code, claim: body.claim, pages };
  }

  const SITE = 'crm.example.com';
  const settle = () => new Promise((resolve) => setTimeout(resolve, 100));

  /** A live pairing on this computer with Write site crm.example.com, allowed while the check is off, and what its
   * agent reads of the Write sites the relay recorded as allowed. */
  async function liveWrite(agent: string, tabId: number) {
    const link = await localLink(agent, tabId);
    extension.send({
      event: 'pairAnswer',
      id: link.id,
      code: link.code,
      allow: true,
      grant: { sites: [{ host: SITE, write: true }], forMs: 3_600_000 },
    });
    await until(() => link.pages().find(({ state }) => state === 'allowed'), 'the Allow');
    const claim = { authorization: `Claim ${link.claim}` };
    const claimed = await fetch(`${base()}/pair/${link.id}/state`, { headers: claim });
    const { token } = (await claimed.json()) as { token: string };
    await fetch(`${base()}/pair/${link.id}/ack`, { method: 'POST', headers: claim });
    const writeAllowed = async () => {
      const status = await fetch(`${base()}/status`, { headers: { authorization: `Bearer ${token}` } });
      return ((await status.json()) as { grant?: { writeAllowed?: string[] } }).grant?.writeAllowed;
    };
    return { id: link.id, writeAllowed };
  }

  /** The relay's `n`th answer to a first change's ask that the computer confirm it. */
  const confirmed = (n: number) => until(() => extension.sent('firstWriteConfirmed')[n], `answer ${n}`);

  it("asks with the agent's name, the profile and the end before the Allow is recorded, the name unchanged", async () => {
    saveOsCheck(relay.config.home, true);
    const link = await known(ODD_NAME);
    const release = verifier.hold();
    allow(link);
    const [asked] = await until(() => (verifier.asks().length > 0 ? verifier.asks() : undefined), 'the prompt');
    assert.equal(
      asked,
      `Allow ${ODD_NAME} in Brave (someone) until ${whenText(new Date(now + GRANT.forMs).toISOString())}?`,
    );
    assert.equal(verifier.prompts()[0]?.args.at(-2), '--', 'an argument of its own');
    await link.page('confirming');
    // the check comes first: nothing recorded, and the record's own lookup not asked yet
    assert.deepEqual(await allowedIds(), []);
    assert.deepEqual(extension.sent('lookupAgain'), []);
    release();
    await link.page('allowed');
    assert.deepEqual(await allowedIds(), [link.id]);
    assert.equal(verifier.prompts().length, 1, 'one prompt per Allow');
  });

  it('refuses the pairing with the state failed after a no, no answer in 60 s, or a helper that fails', async () => {
    saveOsCheck(relay.config.home, true);
    for (const [answer, tabId] of [
      ['no', 1],
      ['silent', 2],
      ['fail', 3],
    ] as const) {
      verifier.answer = answer;
      const link = await known(`Printer ${tabId}`, tabId);
      allow(link);
      await link.page('failed');
      await until(link.roomGone, 'its room ending', 3000);
      assert.deepEqual(await allowedIds(), [], answer);
    }
    // the computer's check of whether it can ask fails: a failed check too, never a pass
    verifier.answer = 'yes';
    verifier.available = 'fail';
    const link = await known('Printer 4', 4);
    allow(link);
    await link.page('failed');
    assert.deepEqual(await allowedIds(), []);
  });

  it('asks before an Allow of a link on this computer, and before the Allow of a first change', async () => {
    saveOsCheck(relay.config.home, true);
    const link = await localLink('crm-agent', 20);
    extension.send({
      event: 'pairAnswer',
      id: link.id,
      code: link.code,
      allow: true,
      grant: { sites: [{ host: 'crm.example.com', write: true }], forMs: 3_600_000 },
    });
    await until(() => link.pages().find(({ state }) => state === 'allowed'), 'the Allow');
    assert.match(verifier.asks()[0] ?? '', /^Allow crm-agent in Brave \(someone\) until /);
    const claimed = await fetch(`${base()}/pair/${link.id}/state`, {
      headers: { authorization: `Claim ${link.claim}` },
    });
    const { token } = (await claimed.json()) as { token: string };
    await fetch(`${base()}/pair/${link.id}/ack`, { method: 'POST', headers: { authorization: `Claim ${link.claim}` } });
    const writeAllowed = async () => {
      const status = await fetch(`${base()}/status`, { headers: { authorization: `Bearer ${token}` } });
      return ((await status.json()) as { grant?: { writeAllowed?: string[] } }).grant?.writeAllowed;
    };
    // the first change: a no, and an Allow the extension sends anyway is not recorded
    verifier.answer = 'no';
    extension.send({ event: 'firstWriteConfirm', pairing: link.id, site: 'crm.example.com' });
    const refused = await until(() => extension.sent('firstWriteConfirmed')[0], 'the answer');
    assert.deepEqual(
      { pairing: refused.pairing, site: refused.site, result: refused.result },
      { pairing: link.id, site: 'crm.example.com', result: 'failed' },
    );
    assert.match(verifier.asks()[1] ?? '', /^Allow crm-agent to change things on crm\.example\.com in Brave/);
    extension.send({ event: 'firstWriteAnswer', pairing: link.id, site: 'crm.example.com', allow: true });
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(await writeAllowed(), undefined, 'not confirmed: not recorded');
    // a yes: confirmed, and the Allow is recorded
    verifier.answer = 'yes';
    extension.send({ event: 'firstWriteConfirm', pairing: link.id, site: 'crm.example.com' });
    const confirmed = await until(() => extension.sent('firstWriteConfirmed')[1], 'the second answer');
    assert.equal(confirmed.result, 'confirmed');
    extension.send({ event: 'firstWriteAnswer', pairing: link.id, site: 'crm.example.com', allow: true });
    await until(async () => (await writeAllowed())?.includes('crm.example.com'), 'the record');
    assert.equal(verifier.prompts().length, 3);
  });

  it('names the sites whose second question an Allow skips, in the one prompt that covers them (0.19.0)', async () => {
    saveOsCheck(relay.config.home, true);
    const allowed = async (agent: string, tabId: number, writeNow: string[]) => {
      const link = await localLink(agent, tabId);
      const grant = { sites: [{ host: SITE, write: true }], forMs: 3_600_000, writeNow };
      extension.send({ event: 'pairAnswer', id: link.id, code: link.code, allow: true, grant });
      return link;
    };
    // a tick on a site that was not asked: the prompt never names it, and nothing is paired
    const wrong = await allowed('mail-agent', 21, ['evil.example.com']);
    await until(() => wrong.pages().find(({ state }) => state === 'answer-refused'), 'the answer refused');
    for (const text of verifier.asks()) assert.doesNotMatch(text, /evil/);
    assert.deepEqual(await allowedIds(), []);

    const before = verifier.prompts().length;
    const link = await allowed('crm-agent', 22, [SITE]);
    await until(() => link.pages().find(({ state }) => state === 'allowed'), 'the Allow');
    assert.match(
      verifier.asks().at(-1) ?? '',
      /^Allow crm-agent in Brave \(someone\) until .+, and to change things on crm\.example\.com with no second question\?$/,
    );
    assert.equal(verifier.prompts().length, before + 1, 'one check at Allow, none for the site');
  });

  it('records no tick when the computer does not confirm its Allow (0.19.0)', async () => {
    saveOsCheck(relay.config.home, true);
    verifier.answer = 'no';
    const link = await localLink('crm-agent', 23);
    const grant = { sites: [{ host: SITE, write: true }], forMs: 3_600_000, writeNow: [SITE] };
    extension.send({ event: 'pairAnswer', id: link.id, code: link.code, allow: true, grant });
    await until(() => link.pages().find(({ state }) => state === 'failed'), 'the check failed');
    assert.deepEqual(await allowedIds(), []);
    assert.ok(!extension.sent('pairings').some(({ list }) => list.length > 0), 'no pairing is listed to lift it on');
  });

  it('never asks the computer while the check is off', async () => {
    assert.equal(savedOsCheck(relay.config.home), false, 'off by default');
    const link = await known('Printer');
    allow(link);
    await link.page('allowed');
    const local = await localLink('crm-agent', 30);
    extension.send({
      event: 'pairAnswer',
      id: local.id,
      code: local.code,
      allow: true,
      grant: { sites: [{ host: 'crm.example.com', write: true }], forMs: 3_600_000 },
    });
    await until(() => local.pages().find(({ state }) => state === 'allowed'), 'the Allow');
    extension.send({ event: 'firstWriteConfirm', pairing: local.id, site: 'crm.example.com' });
    assert.equal((await until(() => extension.sent('firstWriteConfirmed')[0], 'the answer')).result, 'confirmed');
    assert.deepEqual(verifier.prompts(), [], 'no prompt');
  });

  it('refuses an Allow with the state unavailable while the computer cannot ask, until the check is turned off', async () => {
    saveOsCheck(relay.config.home, true);
    verifier.available = 'no';
    const link = await known('Printer');
    allow(link);
    await link.page('unavailable');
    assert.deepEqual(await allowedIds(), []);
    assert.deepEqual(verifier.prompts(), [], 'nothing was asked');
    // the person unticks the switch: the computer cannot ask, so it turns off with no prompt, and the card is back
    const shown = link.pages().length;
    extension.send({ event: 'osCheck', on: false });
    await until(
      () =>
        link
          .pages()
          .slice(shown)
          .find(({ state }) => state === 'known'),
      'the card again',
    );
    assert.equal(savedOsCheck(relay.config.home), false);
    allow(link);
    await link.page('allowed');
    assert.deepEqual(verifier.prompts(), []);
  });

  it("keeps a first change's yes only from a check that ran, for one Allow, until its ask ends", async () => {
    const live = await liveWrite('crm-agent', 40);
    // the check off: confirmed at once, and nothing kept that a later turn-on could reuse
    extension.send({ event: 'firstWriteConfirm', pairing: live.id, site: SITE });
    assert.equal((await confirmed(0)).result, 'confirmed');
    saveOsCheck(relay.config.home, true);
    extension.send({ event: 'firstWriteAnswer', pairing: live.id, site: SITE, allow: true });
    await settle();
    assert.equal(await live.writeAllowed(), undefined, 'turned on since that answer: not recorded');
    assert.deepEqual(verifier.prompts(), []);
    // a yes, then its ask ends with no answer: that yes counts no more
    extension.send({ event: 'firstWriteConfirm', pairing: live.id, site: SITE });
    assert.equal((await confirmed(1)).result, 'confirmed');
    extension.send({ event: 'firstWriteAnswer', pairing: live.id, site: SITE, allow: false, reason: 'no answer' });
    extension.send({ event: 'firstWriteAnswer', pairing: live.id, site: SITE, allow: true });
    await settle();
    assert.equal(await live.writeAllowed(), undefined, 'its ask ended: not recorded');
    // a yes the extension asks about again (its link came back) counts at once, then the record uses it
    extension.send({ event: 'firstWriteConfirm', pairing: live.id, site: SITE });
    assert.equal((await confirmed(2)).result, 'confirmed');
    extension.send({ event: 'firstWriteConfirm', pairing: live.id, site: SITE });
    assert.equal((await confirmed(3)).result, 'confirmed');
    assert.equal(verifier.prompts().length, 2, 'a yes not used yet is not asked again');
    extension.send({ event: 'firstWriteAnswer', pairing: live.id, site: SITE, allow: true });
    await until(async () => (await live.writeAllowed())?.includes(SITE), 'the record');
  });

  it("stops a first change's prompt when its ask ends", async () => {
    const live = await liveWrite('crm-agent', 41);
    saveOsCheck(relay.config.home, true);
    const release = verifier.hold();
    extension.send({ event: 'firstWriteConfirm', pairing: live.id, site: SITE });
    const [prompt] = await until(() => (verifier.prompts().length > 0 ? verifier.prompts() : undefined), 'the prompt');
    extension.send({ event: 'firstWriteAnswer', pairing: live.id, site: SITE, allow: false, reason: 'no answer' });
    await until(() => prompt?.signal?.aborted, 'the prompt stopped');
    assert.equal((await confirmed(0)).result, 'failed');
    release();
    extension.send({ event: 'firstWriteAnswer', pairing: live.id, site: SITE, allow: true });
    await settle();
    assert.equal(await live.writeAllowed(), undefined);
  });

  it('asks once for an Allow clicked again while it is recorded, and stops the prompt when its link ends', async () => {
    saveOsCheck(relay.config.home, true);
    const link = await known('Printer');
    const lookup = extension.hold('lookupAgain');
    allow(link);
    await until(() => extension.sent('lookupAgain')[0], "the record's lookup");
    allow(link);
    await settle();
    assert.equal(verifier.prompts().length, 1, 'no second prompt while the Allow is recorded');
    lookup();
    await link.page('allowed');
    assert.deepEqual(await allowedIds(), [link.id]);
    // a prompt still asking when its link is refused stops
    const other = await known('Scanner', 8, 'scan-agent');
    const release = verifier.hold();
    allow(other);
    const prompt = await until(() => verifier.prompts()[1], 'the second prompt');
    extension.send({ event: 'pairAnswer', id: other.id, code: other.code, allow: false });
    await until(() => prompt.signal?.aborted, 'the prompt stopped');
    release();
    await other.page('refused');
    assert.deepEqual(await allowedIds(), [link.id]);
    assert.equal(verifier.prompts().length, 2);
  });

  it('tells every connected profile what the computer can do now, whichever connection looked', async () => {
    const last = (browser: FakeExtension) => browser.sent('pairings').at(-1)?.osCheck;
    await until(() => last(extension)?.available, 'the first look');
    verifier.available = 'no';
    const other = await FakeExtension.connect(
      relay.config.socketPath,
      'Edge',
      undefined,
      'other',
      undefined,
      'P'.repeat(22),
    );
    try {
      await until(() => last(extension)?.available === false, 'the first profile told');
      assert.deepEqual(last(extension), { on: false, available: false });
      await until(() => last(other)?.available === false, 'the profile that connected told');
    } finally {
      other.close();
    }
  });

  it("tells the browser whether the check is on and the computer can ask, for the menu's switch", async () => {
    const last = () => extension.sent('pairings').at(-1)?.osCheck;
    await until(() => (last()?.available === true ? last() : undefined), 'the look');
    assert.deepEqual(last(), { on: false, available: true });
    // a relay on Linux: the computer never can
    const linux = await startRelay({ osCheck: { platform: 'linux', run: verifier.run } });
    const browser = await FakeExtension.connect(
      linux.config.socketPath,
      'Brave',
      undefined,
      'other',
      undefined,
      'L'.repeat(22),
    );
    try {
      const pushed = await until(() => browser.sent('pairings')[0], 'its pairings');
      await new Promise((resolve) => setTimeout(resolve, 50));
      assert.deepEqual(pushed.osCheck, { on: false, available: false });
      assert.deepEqual(browser.sent('pairings').at(-1)?.osCheck, { on: false, available: false });
    } finally {
      browser.close();
      await linux.stop();
    }
  });
});

describe('turning the check off asks the computer first (AT18)', () => {
  let verifier: FakeVerifier;
  let relay: TestRelay;
  let extension: FakeExtension;
  let notes: string[];

  beforeEach(async () => {
    verifier = new FakeVerifier('win32');
    notes = [];
    relay = await startRelay({ osCheck: verifier.options, notify: (text) => notes.push(text) });
    extension = await FakeExtension.connect(
      relay.config.socketPath,
      'Edge',
      undefined,
      'someone',
      undefined,
      'W'.repeat(22),
    );
    // the relay's first list, then the one after it looked whether the computer can ask
    await until(() => extension.sent('pairings').at(-1)?.osCheck?.available, 'the relay taking the browser');
  });

  afterEach(async () => {
    extension.close();
    await relay.stop();
  });

  /** The check as the relay last told the browser, once it told it `count` times. */
  const told = (count: number) =>
    until(
      () => (extension.sent('pairings').length >= count ? extension.sent('pairings').at(-1)?.osCheck : undefined),
      'the pairings',
    );

  it('on and available: unticking asks the computer, and a no keeps it on; a yes turns it off', async () => {
    saveOsCheck(relay.config.home, true);
    verifier.answer = 'no';
    let count = extension.sent('pairings').length;
    extension.send({ event: 'osCheck', on: false });
    assert.deepEqual(await told(count + 1), { on: true, available: true }, 'a no keeps it on');
    assert.deepEqual(verifier.asks(), [OS_OFF_TEXT]);
    assert.equal(savedOsCheck(relay.config.home), true);
    verifier.answer = 'yes';
    count = extension.sent('pairings').length;
    extension.send({ event: 'osCheck', on: false });
    assert.deepEqual(await told(count + 1), { on: false, available: true });
    assert.equal(verifier.asks().length, 2);
    assert.equal(savedOsCheck(relay.config.home), false);
  });

  it('on and unavailable: it turns off with no prompt; a helper that fails keeps it on', async () => {
    saveOsCheck(relay.config.home, true);
    verifier.available = 'fail';
    let count = extension.sent('pairings').length;
    extension.send({ event: 'osCheck', on: false });
    assert.deepEqual(await told(count + 1), { on: true, available: false }, 'a failed check keeps it on');
    verifier.available = 'no';
    count = extension.sent('pairings').length;
    extension.send({ event: 'osCheck', on: false });
    assert.deepEqual(await told(count + 1), { on: false, available: false });
    assert.deepEqual(verifier.prompts(), [], 'no prompt');
    assert.equal(savedOsCheck(relay.config.home), false);
  });

  it('ticking asks the computer once, and only its yes turns the check on; else it stays off and says why', async () => {
    // a no, silence or a helper that fails keeps it off, and the person is told why: no switch left on that refuses all
    for (const answer of ['no', 'silent', 'fail'] as const) {
      verifier.answer = answer;
      const count = notes.length;
      extension.send({ event: 'osCheck', on: true });
      assert.equal(await until(() => notes[count], `the note after ${answer}`), osStaysOffText(false));
      assert.equal(savedOsCheck(relay.config.home), false, answer);
    }
    assert.deepEqual(verifier.asks(), [OS_ON_TEXT, OS_ON_TEXT, OS_ON_TEXT]);
    // a computer that cannot ask: no prompt, and it stays off
    verifier.available = 'no';
    const count = notes.length;
    extension.send({ event: 'osCheck', on: true });
    assert.equal(await until(() => notes[count], 'the note'), osStaysOffText(true));
    assert.equal(verifier.prompts().length, 3);
    assert.equal(savedOsCheck(relay.config.home), false);
    // a yes turns it on
    verifier.available = 'yes';
    verifier.answer = 'yes';
    extension.send({ event: 'osCheck', on: true });
    await until(() => extension.sent('pairings').at(-1)?.osCheck?.on, 'the check on');
    assert.deepEqual(extension.sent('pairings').at(-1)?.osCheck, { on: true, available: true });
    assert.equal(savedOsCheck(relay.config.home), true);
    assert.deepEqual(verifier.asks().at(-1), OS_ON_TEXT);
    assert.equal(notes.length, 4, 'nothing to say once it is on');
  });
});
