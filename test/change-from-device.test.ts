// An agent's first change on a site, answered on the phone that allowed the agent, whole (0.23.0): the extension's own
// rules that block it, the relay, a hub's room and the page on the phone, each the real one, joined as they are in life
// (joined.ts). The rules of each part are in the part's own tests; here is only what they must do together.
import assert from 'node:assert/strict';
import { afterEach, describe, it, mock } from 'node:test';
import type { Card } from '../broker/page/writes.ts';
import { remoteLinkText } from '../extension/src/pairing.ts';
import { saveOsCheck } from '../src/relay/config.ts';
import { A, Rig } from './device-rig.ts';
import { Link, pairings } from './device-side.ts';
import { until } from './helpers.ts';
import { Browser, Phone } from './joined.ts';
import { MemoryMeetingPoint } from './meeting-point.ts';

const CRM = 'crm.example.com';
const AGENT = 'research-bot';

let rig: Rig;
let meeting: MemoryMeetingPoint;
let browsers: Browser[] = [];
afterEach(async () => {
  for (const browser of browsers) browser.close();
  browsers = [];
  await rig.stop();
});

/** What the agent is told of its first changes, as the relay sends it. */
function heardBy({ id }: Link): string[] {
  const heard: string[] = [];
  const agent = { send: ({ method }: { method: string }) => void heard.push(method), end: () => {} };
  (rig.relay as unknown as { pairedAgents: Map<string, Set<unknown>> }).pairedAgents.set(id, new Set([agent]));
  return heard;
}

/** An agent at work in the browser, allowed from the phone, whose page is still open; crm is at Read until its first
 * change there is allowed. */
async function working(version?: string) {
  meeting = new MemoryMeetingPoint(A);
  rig = await Rig.start({ meetingPoint: () => meeting, notify: () => {} });
  mock.method(console, 'warn', () => {});
  const browser = await Browser.open(rig, undefined, version);
  browsers.push(browser);
  const phone = await Phone.added(rig, browser);
  await browser.until(({ devices }) => devices?.list.length === 1, 'the device in the list');
  assert.equal(await browser.click('deviceNewAgents', { hub: rig.work.id, on: true }), 'done');
  const link = await Link.made(meeting, AGENT);
  const { id, code, agent, forMs, sites } = link.talk;
  await phone.enters(remoteLinkText({ id, code, agent, forMs, sites }, A));
  await phone.link('checking');
  const { code: shown } = await link.arrives();
  await phone.ask('needed');
  phone.visit.type(shown);
  await phone.ask('right');
  await phone.visit.allow();
  await phone.link('allowed');
  await until(() => browser.holds.length === 1 || undefined, 'its rules', 3000);
  assert.deepEqual(browser.holds[0]?.writeAllowed, []);
  // from now on the computer's own check is asked at each Allow: the phone's stands for it, and nothing else does
  saveOsCheck(rig.folder, true);
  return { browser, phone, link, heard: heardBy(link), checks: rig.verifier.calls.length };
}

/** The card on the phone once it is so; the relay says its list at most once a second. */
async function card(phone: Phone, holds: (card: Card) => boolean, what: string): Promise<Card> {
  const beat = setInterval(() => rig.pass(1000), 20);
  try {
    return await phone.until(({ writes }) => writes.cards.find(holds), what);
  } finally {
    clearInterval(beat);
  }
}
const open = async (phone: Phone): Promise<Card> => {
  const asked = await card(phone, ({ write }) => write.state === 'open', 'the question');
  phone.looks();
  return asked;
};
const ended = (phone: Phone, state: string) => card(phone, ({ write }) => write.state === state, `it ${state}`);

describe("an agent's first change, on the phone that allowed it", () => {
  it('is allowed there with its passkey: the browser opens that site, and the hub reads none of it', async () => {
    const { browser, phone, link, heard, checks } = await working();
    await browser.blocks(AGENT, CRM);
    const { write } = await open(phone);
    assert.deepEqual([write.pairing, write.agent, write.site], [link.id, AGENT, CRM]);
    assert.deepEqual(browser.holds[0]?.writeAllowed, [], 'the question alone opens nothing');

    await phone.visit.allowChange(link.id, CRM);
    const { write: over } = await ended(phone, 'allowed');
    assert.equal(over.state === 'allowed' && over.here, true);
    assert.deepEqual(browser.holds[0]?.writeAllowed, [CRM]);
    assert.deepEqual(heard, ['Tabrika.firstWriteAllowed']);
    assert.equal(rig.verifier.calls.length, checks, "the phone's own check stood for the computer's");
    assert.ok(rig.lines.some((line) => line.includes(CRM) && line.includes('allowed from iPhone')));
    const nonce = write.state === 'open' ? write.nonce : '';
    assert.ok(nonce.length > 5);
    for (const word of [CRM, nonce]) {
      assert.ok(![...rig.a.heard, ...meeting.heard].some((line) => line.includes(word)), 'the hub was told it');
      assert.ok(!rig.a.passed.some((frame) => frame.includes(word)), 'the hub could read it');
    }
    assert.ok(!rig.lines.some((line) => line.includes(nonce)), 'the log says its number');
  });

  it('is kept at Read there, with no passkey', async () => {
    const { browser, phone, link, heard } = await working();
    await browser.blocks(AGENT, CRM);
    await open(phone);
    phone.says = 'no'; // nothing asks it
    phone.visit.keepChange(link.id, CRM);
    const { write } = await ended(phone, 'kept');
    assert.equal(write.state === 'kept' && write.here, true);
    assert.deepEqual([browser.holds[0]?.writeAllowed, heard], [[], ['Tabrika.firstWriteRefused']]);
  });

  it('stays open when the phone does not know its person, and may still be allowed then', async () => {
    const { browser, phone, link, heard } = await working();
    await browser.blocks(AGENT, CRM);
    await open(phone);
    phone.says = 'no';
    await phone.visit.allowChange(link.id, CRM);
    await card(phone, ({ failed }) => failed === 'passkey', 'the failed check');
    assert.deepEqual([browser.holds[0]?.writeAllowed, heard], [[], []]);
    phone.says = 'yes';
    phone.looks();
    await phone.visit.allowChange(link.id, CRM);
    await ended(phone, 'allowed');
    assert.deepEqual(browser.holds[0]?.writeAllowed, [CRM]);
  });

  it('may be answered on the computer first: the phone says where, and answers it no more', async () => {
    const { browser, phone, link, heard } = await working();
    await browser.blocks(AGENT, CRM);
    await open(phone);
    assert.equal(await browser.answersWrite(link.id, CRM, false), true);
    const { write } = await ended(phone, 'kept');
    assert.equal(write.state === 'kept' && write.here, false);
    await phone.visit.allowChange(link.id, CRM);
    assert.deepEqual([browser.holds[0]?.writeAllowed, heard], [[], ['Tabrika.firstWriteRefused']]);
  });

  it('is asked on the computer alone while the browser runs an older Tabrika', async () => {
    const { browser, phone, link, heard } = await working('0.22.0');
    await browser.blocks(AGENT, CRM);
    rig.pass(1000);
    assert.equal(await browser.answersWrite(link.id, CRM, true), true);
    await until(() => heard.length === 1 || undefined, 'the agent told', 3000);
    assert.deepEqual([browser.holds[0]?.writeAllowed, phone.visited?.writes.cards], [[CRM], []]);
    assert.equal(pairings(rig).length, 1);
  });
});
