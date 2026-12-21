// An agent's first change on a site, answered in two places at once (0.23.0; src/relay/device-writes.ts, first-write.ts):
// two pages of the device, the device and the computer, and how the computer's own check goes with the passkey of the
// device: one of them confirms an Allow, once, and nothing is recorded without either.
import assert from 'node:assert/strict';
import { beforeEach, describe, it } from 'node:test';
import { newNonce } from '../extension/src/device-allow.ts';
import { saveOsCheck } from '../src/relay/config.ts';
import { HOME_MS } from '../src/relay/device-visits.ts';
import { holdPasskeys } from './device-side.ts';
import {
  agentOf,
  allows,
  begin,
  cameBack,
  eachTest,
  ended,
  failed,
  homes,
  keeps,
  kept,
  logged,
  methods,
  type Open,
  open,
  p1,
  paired,
  phone,
  prompts,
  rig,
  told,
  work,
  writesOn,
} from './device-writes-phone.ts';
import { ASK_MS, CRM } from './device-writes-side.ts';
import { AgentClient, until } from './helpers.ts';

eachTest();

const NOT_RECORDED = 'was not recorded: the computer did not confirm it';

describe('answers that come together', () => {
  it('of two pages of one device are taken one at a time, and both hear it was answered here', async () => {
    const link = await paired();
    work.changes.ask(link.id);
    const [first, one] = [phone.page, await open()];
    await phone.enter();
    const two = await open();
    const passkeys = holdPasskeys();
    await allows(one, { page: first });
    await allows(two);
    await until(() => passkeys.held() > 0 || undefined, 'an answer being checked');
    passkeys.release();
    for (const page of [first, phone.page]) await ended('allowed', true, phone, page);
    assert.equal(p1.sent('deviceWrite').length, 1);
    assert.deepEqual(kept(link), [CRM]);
  });

  it('of two pages of one device ask its browser once, whatever they say', async () => {
    const link = await paired();
    work.changes.ask(link.id);
    const [first, ask] = [phone.page, await open()];
    await phone.enter();
    const release = p1.hold('deviceWrite');
    for (const page of [first, phone.page]) await page.say({ t: 'keep', pairing: ask.pairing, site: ask.site });
    await until(() => p1.sent('deviceWrite')[0], 'the answer reaching the browser');
    await new Promise((done) => setTimeout(done, 100)); // the other is there by then, and waits its turn
    assert.equal(p1.sent('deviceWrite').length, 1);
    release();
    for (const page of [first, phone.page]) await ended('kept', true, phone, page);
    assert.equal(p1.sent('deviceWrite').length, 1);
  });

  it('of the computer and of the device: the first one stands, and the device hears where it was given', async () => {
    const link = await paired();
    const heard = agentOf(link);
    work.changes.ask(link.id);
    const ask = await open();
    // the person refuses on the computer while the device's Allow is on its way there
    const release = p1.hold('deviceWrite');
    await allows(ask);
    await until(() => p1.sent('deviceWrite')[0], 'the answer reaching the browser');
    work.changes.end(link.id, 'kept');
    release();
    await ended('kept', false);
    assert.deepEqual(methods(heard), ['Tabrika.firstWriteRefused']);
    assert.deepEqual([kept(link), work.changes.took.length], [[], 0]);
  });

  it('to a list its browser gave before another change nothing', async () => {
    const link = await paired();
    let release = () => {};
    const gate = new Promise<void>((resolve) => (release = resolve));
    const old = { writes: [{ pairing: link.id, site: CRM, until: new Date(rig.now() + ASK_MS), nonce: newNonce() }] };
    work.changes.lists = () => gate.then(() => old);
    await phone.page.say({ t: 'numbers' });
    await until(() => p1.sent('deviceWrites').length > 0 || undefined, 'the list being asked');
    work.changes.lists = undefined;
    work.changes.ask(link.id);
    const ask = await open();
    work.changes.end(link.id, 'kept');
    await ended('kept', false);
    const before = homes();
    release();
    // what the page asked is answered by the old list, and it is told all there is once more
    await phone.wasRead();
    rig.pass(HOME_MS);
    await until(() => homes() > before || undefined, 'the list again', 3000);
    assert.deepEqual(
      writesOn()?.map(({ state }) => state),
      ['kept'],
    );
    assert.notEqual(ask.nonce, old.writes[0]?.nonce);
  });
});

describe("the computer's own check at Allow", () => {
  beforeEach(() => saveOsCheck(rig.folder, true));

  it("is not asked for the device's answer, whose passkey stands for it", async () => {
    const link = await paired();
    const heard = agentOf(link);
    work.changes.ask(link.id);
    await allows(await open());
    await ended('allowed', true);
    assert.deepEqual([kept(link), prompts(), methods(heard)], [[CRM], [], ['Tabrika.firstWriteAllowed']]);
  });

  it('stops as the device answers, and the Allow is kept once', async () => {
    const link = await paired();
    const heard = agentOf(link);
    work.changes.ask(link.id);
    const ask = await open();
    const release = rig.verifier.hold();
    work.changes.click(link.id);
    await until(() => prompts().length === 1 || undefined, "the computer's prompt");
    await allows(ask);
    await ended('allowed', true);
    assert.equal(rig.verifier.prompts().at(-1)?.signal?.aborted, true);
    assert.deepEqual(
      p1.sent('firstWriteConfirmed').map(({ result }) => result),
      ['failed'],
    );
    // its browser heard that the computer said nothing before it was asked to take this answer
    const ops = p1.requests.map(({ op }) => op);
    assert.ok(ops.indexOf('firstWriteConfirmed') < ops.indexOf('deviceWrite'));
    release();
    await phone.wasRead();
    assert.deepEqual([kept(link), methods(heard)], [[CRM], ['Tabrika.firstWriteAllowed']]);
    // the same when it is kept at Read there
    const second = await paired(phone, 'other-bot');
    work.changes.ask(second.id, { agent: 'other-bot' });
    const other = await told((writes) => writes[0]?.state === 'open' && writes[0].pairing === second.id, 'the second');
    const again = rig.verifier.hold();
    work.changes.click(second.id);
    await until(() => prompts().length === 2 || undefined, "the computer's prompt");
    await keeps(other[0] as Open);
    await ended('kept', true);
    assert.equal(rig.verifier.prompts().at(-1)?.signal?.aborted, true);
    again();
  });

  it('stops at once, though its prompt waits behind another', async () => {
    const link = await paired(phone, 'research-bot', 'w:crm.example.com,w:mail.example.com');
    for (const site of [CRM, 'mail.example.com']) work.changes.ask(link.id, { site });
    const mail = await open('mail.example.com');
    const release = rig.verifier.hold();
    for (const site of [CRM, 'mail.example.com']) work.changes.click(link.id, site);
    await until(() => prompts().length === 1 || undefined, "the computer's first prompt");
    await allows(mail);
    await ended('allowed', true);
    assert.deepEqual([kept(link), prompts().length], [['mail.example.com'], 1]);
    release();
  });

  it('that said yes first is what counts, and the device hears it was answered there', async () => {
    const link = await paired();
    work.changes.ask(link.id);
    const ask = await open();
    // the device's answer comes before its browser said that the question waits no more
    const release = p1.hold('deviceWrites');
    const asked = p1.sent('deviceWrites').length;
    work.changes.click(link.id);
    await until(() => p1.sent('deviceWrites').length > asked || undefined, "the computer's yes");
    await allows(ask);
    await until(() => p1.sent('deviceWrites').length > asked + 1 || undefined, 'the answer that did not count');
    assert.equal(p1.sent('deviceWrite').length, 0);
    release();
    work.changes.end(link.id, 'allowed');
    await ended('allowed', false);
    assert.deepEqual(kept(link), [CRM]);
  });

  it("asks about the computer's Allow once the browser said it did not take the device's", async () => {
    const link = await paired();
    work.changes.ask(link.id);
    const ask = await open();
    const release = p1.hold('deviceWrite');
    work.changes.says = 'changed';
    await allows(ask);
    await until(() => p1.sent('deviceWrite')[0], 'the browser being asked');
    work.changes.click(link.id);
    // the check waits: nothing the device signed confirms the computer's own click
    await keeps({ pairing: 'A'.repeat(22), site: CRM });
    assert.deepEqual([prompts(), p1.sent('firstWriteConfirmed')], [[], []]);
    release();
    await until(() => p1.sent('firstWriteConfirmed')[0]?.result === 'confirmed' || undefined, "the computer's yes");
    assert.equal(prompts().length, 1);
    work.changes.end(link.id, 'allowed');
    await ended('allowed', false);
    assert.deepEqual(kept(link), [CRM]);
  });

  it('is not made up for by a passkey its browser refused', async () => {
    const link = await paired();
    const heard = agentOf(link);
    work.changes.ask(link.id);
    work.changes.says = 'changed';
    await allows(await open());
    await failed('changed');
    work.changes.end(link.id, 'allowed');
    await until(() => logged(NOT_RECORDED) === 1 || undefined, 'no record');
    await told((writes) => !writes.some(({ state }) => state === 'open'), 'no ask');
    assert.deepEqual([kept(link), methods(heard)], [[], []]);
  });

  /** The person allowed it on the phone, and its browser did not say in time what it made of that. */
  const unsaid = async (silent: () => unknown) => {
    await rig.stop();
    await begin({ keyAskMs: 400 });
    saveOsCheck(rig.folder, true);
    const link = await paired();
    const heard = agentOf(link);
    work.changes.ask(link.id);
    const ask = await open();
    silent();
    await allows(ask);
    await until(() => p1.sent('deviceWrite')[0], 'the browser being asked');
    return { link, heard };
  };
  /** Its browser says now that the site is open. */
  const opens = async ({ link, heard }: Awaited<ReturnType<typeof unsaid>>): Promise<void> => {
    assert.deepEqual([kept(link), methods(heard)], [[], []], 'nothing is recorded before its browser said so');
    work.changes.end(link.id, 'allowed', CRM, 'device');
    await ended('allowed', true);
    assert.deepEqual([kept(link), methods(heard)], [[CRM], ['Tabrika.firstWriteAllowed']]);
    assert.equal(logged(NOT_RECORDED), 0);
  };

  it('is what the passkey stands for when its browser said nothing in time, and says later that it took it', async () => {
    const at = await unsaid(() => p1.hold('deviceWrite'));
    await failed('browser');
    await opens(at);
  });

  it('is so too when its browser said yes, and its word on the site comes later', async () => {
    const at = await unsaid(() => {
      work.changes.quiet = true;
    });
    await told((writes) => writes.length === 0, 'no ask, and no Allow');
    assert.equal(work.changes.took.length, 1);
    await opens(at);
  });

  it('is so too when its browser closed with the answer, and came back', async () => {
    const at = await unsaid(() => p1.hold('deviceWrite'));
    p1.close();
    await told((writes) => writes.length === 0, 'nothing of a browser that left');
    await cameBack();
    await open();
    await opens(at);
  });

  it('is so too when the person then keeps it read-only, which came too late', async () => {
    const at = await unsaid(() => p1.hold('deviceWrite'));
    await failed('browser');
    await keeps(await open());
    await until(() => p1.sent('deviceWrite').length === 2 || undefined, 'its browser being told so');
    await opens(at);
  });

  it('is so too while the computer is asked about a click there, whose prompt stops, and after its no', async () => {
    for (const answered of [false, true]) {
      const at = await unsaid(() => p1.hold('deviceWrite'));
      await failed('browser');
      const release = rig.verifier.hold();
      rig.verifier.answer = 'no';
      work.changes.click(at.link.id);
      await until(() => prompts().length === 1 || undefined, "the computer's prompt");
      if (answered) {
        release();
        await until(() => p1.sent('firstWriteConfirmed')[0]?.result === 'failed' || undefined, "the computer's no");
      }
      await opens(at);
      assert.equal(rig.verifier.prompts().at(-1)?.signal?.aborted, !answered);
      release();
    }
  });

  it('is never what the passkey stands for when the click was on the computer', async () => {
    const { link, heard } = await unsaid(() => p1.hold('deviceWrite'));
    await failed('browser');
    // a click there whose check nobody answered
    work.changes.end(link.id, 'allowed');
    await until(() => logged(NOT_RECORDED) === 1 || undefined, 'no record');
    assert.deepEqual([kept(link), methods(heard)], [[], []]);
  });

  it("is the computer's own when it says yes after that, and the device hears it was answered there", async () => {
    const { link, heard } = await unsaid(() => p1.hold('deviceWrite'));
    await failed('browser');
    work.changes.click(link.id);
    await until(() => p1.sent('firstWriteConfirmed')[0]?.result === 'confirmed' || undefined, "the computer's yes");
    work.changes.end(link.id, 'allowed');
    await ended('allowed', false);
    assert.deepEqual([prompts().length, kept(link), methods(heard)], [1, [CRM], ['Tabrika.firstWriteAllowed']]);
  });

  it('is gone with the ask: a later one takes its own', async () => {
    const { link, heard } = await unsaid(() => p1.hold('deviceWrite'));
    await failed('browser');
    work.changes.end(link.id, 'late');
    await until(() => methods(heard).length === 1 || undefined, 'the end with no answer');
    work.changes.ask(link.id);
    work.changes.end(link.id, 'allowed', CRM, 'device');
    await until(() => logged(NOT_RECORDED) === 1 || undefined, 'no record');
    assert.deepEqual([kept(link), methods(heard)], [[], ['Tabrika.firstWriteRefused']]);
  });

  it('that said no leaves the ask on the device, which hears of it again', async () => {
    const link = await paired();
    work.changes.ask(link.id);
    await open();
    const release = rig.verifier.hold();
    rig.verifier.answer = 'no';
    work.changes.click(link.id);
    await until(() => prompts().length === 1 || undefined, "the computer's prompt");
    // meanwhile its browser gives a device no number for it
    await phone.page.say({ t: 'numbers' });
    await told((writes) => writes.length === 0, 'an ask the computer is at');
    const taken = p1.hold('firstWriteConfirmed');
    release();
    await until(() => p1.sent('firstWriteConfirmed')[0], "the computer's no");
    work.changes.waitsAgain(link.id);
    taken();
    await allows(await open());
    await ended('allowed', true);
    assert.deepEqual(kept(link), [CRM]);
  });
});

describe('newer code', () => {
  it('waits while a first change is open on a device', async () => {
    let restarts = 0;
    await rig.stop();
    await begin({ folderVersion: () => '99.0.0', onStale: () => restarts++, quietMs: 10 });
    const link = await paired();
    work.changes.ask(link.id);
    const ask = await open();
    const agent = await AgentClient.connect(`ws://127.0.0.1:${rig.test.config.port}/devtools/browser/a`);
    agent.close();
    await new Promise((done) => setTimeout(done, 200)); // twenty times the quiet time
    assert.equal(restarts, 0);
    await keeps(ask);
    await until(() => restarts === 1 || undefined, 'the restart once it was answered', 3000);
  });
});
