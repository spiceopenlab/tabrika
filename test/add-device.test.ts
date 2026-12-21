// Adding a phone, whole (0.21.0): the extension's own background, the relay, a hub's room and the page the phone opens,
// each the real one, joined as they are in life (joined.ts). The rules of each part are in the part's own tests; here is
// only what they must do together.
import assert from 'node:assert/strict';
import { afterEach, describe, it, mock } from 'node:test';
import { A, ANA, Rig } from './device-rig.ts';
import { Browser, Phone } from './joined.ts';

/** The prompts the computer showed the person. */
const prompts = (rig: Rig): number => rig.verifier.calls.length;

let rig: Rig;
let browsers: Browser[] = [];
const started = async (): Promise<Browser> => {
  rig = await Rig.start();
  mock.method(console, 'warn', () => {});
  return opened();
};
const opened = async (email?: string): Promise<Browser> => {
  const browser = await Browser.open(rig, email);
  browsers.push(browser);
  return browser;
};
afterEach(async () => {
  for (const browser of browsers) browser.close();
  browsers = [];
  await rig.stop();
});

describe('a phone is added', () => {
  it('from the click to both screens saying so, and the hub reads nothing of it', async () => {
    const browser = await started();
    assert.equal(await browser.click('deviceInvite', { hub: rig.work.id }), 'done');
    const { link, triesLeft } = await browser.adding('open');
    assert.ok(link.startsWith(`https://${A}/add#`), link);
    assert.ok(prompts(rig) > 0, 'the computer asked its person before there was a link');

    const phone = new Phone(rig).invited(link);
    const code = await phone.asks();
    assert.match(code, /^\d{3} \d{3}$/);
    const waits = await browser.adding('open', ({ device }) => device !== undefined);
    assert.deepEqual([waits.device?.name, waits.device?.email, waits.waiting], ['iPhone', ANA, 1]);
    assert.deepEqual(await browser.names(), [], 'nothing is added before the code');
    assert.equal(rig.kept()?.flatMap(({ devices }) => devices).length ?? 0, 0);

    const knock = waits.device?.knock;
    const wrong = code === '000 000' ? '111 111' : '000 000';
    await browser.click('deviceAdd', { hub: rig.work.id, code: wrong, knock });
    assert.equal((await browser.adding('open', (adding) => adding.triesLeft < triesLeft)).triesLeft, triesLeft - 1);
    assert.equal(rig.kept()?.flatMap(({ devices }) => devices).length ?? 0, 0, 'a wrong code adds nothing');

    assert.equal(await browser.click('deviceAdd', { hub: rig.work.id, code, knock }), 'done');
    await phone.at('added');
    await browser.adding('added');
    await browser.until(({ devices }) => devices?.list.length === 1, 'the device in the list');
    assert.deepEqual(await browser.names(), ['iPhone: yes']);
    const [kept] = rig.kept()?.flatMap(({ devices }) => devices) ?? [];
    assert.deepEqual([kept?.credential, kept?.email], [phone.credential, ANA]);

    const { heard, passed } = rig.a;
    const secret = link.split('.').at(-2) ?? '';
    for (const word of ['iPhone', code, code.replace(' ', ''), secret, phone.credential]) {
      assert.ok(word.length > 5 && !heard.some((line) => line.includes(word)), 'the hub was told it');
      assert.ok(!passed.some((frame) => frame.includes(word)), 'the hub could read it');
    }
    assert.ok(!rig.lines.some((line) => line.includes(code) || line.includes(secret)), 'the log says neither');
  });

  it('a second phone with the same link after it finds nothing to join', async () => {
    const browser = await started();
    assert.equal(await browser.click('deviceInvite', { hub: rig.work.id }), 'done');
    const { link } = await browser.adding('open');
    const first = new Phone(rig).invited(link);
    const code = await first.asks();
    const { device } = await browser.adding('open', (adding) => adding.device !== undefined);
    await browser.click('deviceAdd', { hub: rig.work.id, code, knock: device?.knock });
    await first.at('added');
    const second = new Phone(rig).invited(link);
    void second.talk.start();
    await second.at('stopped');
    assert.deepEqual(await browser.names(), ['iPhone: yes']);
  });
});

describe('when the person or the computer says no', () => {
  it('a refused check makes no link, no room and no device', async () => {
    const browser = await started();
    rig.verifier.answer = 'no';
    await browser.click('deviceInvite', { hub: rig.work.id });
    await browser.until(({ adding }) => adding?.step !== 'asking', 'the answer');
    assert.notEqual((await browser.state()).adding?.step, 'open');
    assert.deepEqual([rig.a.heard, rig.kept()?.length ?? 0], [[], 0]);
  });

  it('a window closed on the computer ends it on the phone too', async () => {
    const browser = await started();
    await browser.click('deviceInvite', { hub: rig.work.id });
    const phone = new Phone(rig).invited((await browser.adding('open')).link);
    await phone.asks();
    await browser.click('deviceClose', { hub: rig.work.id });
    await phone.at('stopped');
    assert.deepEqual(await browser.names(), []);
  });
});

describe('a device that was added', () => {
  it('is asked about once in the next browser, taken there after the check, and Remove takes it from the computer', async () => {
    const first = await started();
    await Phone.added(rig, first);
    await first.until(({ devices }) => devices?.list.length === 1, 'the device in the list');
    first.close();
    const second = await opened('bo@example.com');
    await second.until(({ devices }) => devices?.list[0]?.here === 'ask', 'the question');
    const { credential = '', addedIn = '' } = (await second.state()).devices?.list[0] ?? {};
    assert.ok(addedIn.includes(ANA), 'it says which browser added it');

    const before = prompts(rig);
    assert.equal(await second.click('deviceTrust', { hub: rig.work.id, credential }), 'done');
    assert.ok(prompts(rig) > before, 'the computer asked again');
    await second.until(({ devices }) => devices?.list[0]?.here === 'yes', 'the device held here');

    assert.equal(await second.click('deviceRemove', { hub: rig.work.id, credential }), 'done');
    await second.until(({ devices }) => devices?.list.length === 0, 'an empty list');
    assert.equal(rig.kept()?.flatMap(({ devices }) => devices).length ?? 0, 0);
  });

  it('is still there after the relay starts again', async () => {
    const first = await started();
    await Phone.added(rig, first);
    first.close();
    await rig.restart();
    const again = await opened();
    await again.until(({ devices }) => devices?.list.length === 1, 'the device in the list');
  });
});
