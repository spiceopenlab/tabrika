// A hub's link page and its button, "Allow from this device" (`/pair/<id>?here=1`, 0.22.0), in a browser that has
// Tabrika: the extension's worker itself, in a browser of the test's own. Such a browser shows the extension's page at
// both addresses, whenever the button is pressed. What the hub serves there is test/broker.test.ts's.
import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it, mock } from 'node:test';
import { remoteLinkText } from '../extension/src/pairing.ts';
import type { Hub } from '../extension/src/protocol.ts';
import { ID as EXTENSION, events, PAIR, settled, startWorker, type Worker } from './fake-worker.ts';
import { NOW } from './home-parts.ts';

const WORK: Hub = { id: 'W'.repeat(22), name: 'Work', host: 'work.example.net', everyProfile: true };
const OFF: Hub = { id: 'O'.repeat(22), name: 'Off', host: 'off.example.net', everyProfile: false };
const ID = 'k'.repeat(22);
const CODE = 'c'.repeat(43);
const TAB = 40;

const linkAt = ({ host }: Hub): string =>
  remoteLinkText({ id: ID, code: CODE, agent: 'printer-bot', forMs: 3_600_000, sites: 'w:crm.example.com' }, host);
/** Where the page's button leads from there: the browser sets the query and keeps the part after the `#`. */
const pressed = (link: string): string => link.replace('#', '?here=1#');

/** The person's tab is about to load an address. */
async function goes(worker: Worker, url: string): Promise<void> {
  worker.event('webNavigation.onBeforeNavigate').fire({ tabId: TAB, frameId: 0, url });
  await settled();
}
/** The tab's address is another now. */
async function shows(worker: Worker, url: string): Promise<void> {
  worker.event('tabs.onUpdated').fire(TAB, { url }, {});
  await settled();
}
/** Where the extension sent the tab, each time it did. */
const sentTo = (worker: Worker): string[] =>
  worker.calls
    .filter(({ name, args }) => name === 'tabs.update' && args[0] === TAB)
    .map(({ args }) => (args[1] as { url: string }).url);
const opened = (worker: Worker) => events(worker, 'pairOpened').map(({ id, code, tabId }) => ({ id, code, tabId }));

async function browser(): Promise<Worker> {
  const worker = await startWorker();
  worker.tabs.push({ id: TAB, groupId: -1, windowId: 1, url: 'about:blank' });
  return worker;
}

describe('a hub’s link page in a browser with Tabrika', () => {
  beforeEach(() => {
    mock.timers.enable({ apis: ['setTimeout', 'Date'], now: NOW });
    mock.method(console, 'warn', () => {});
  });
  afterEach(() => {
    mock.timers.reset();
    mock.restoreAll();
  });

  it('shows the extension’s page at both addresses, and the relay hears of one link', async () => {
    for (const url of [linkAt(WORK), pressed(linkAt(WORK))]) {
      const worker = await browser();
      await worker.list([], [WORK, OFF]);
      await goes(worker, url);
      const [to = '', ...more] = sentTo(worker);
      assert.ok(to.startsWith(`${PAIR}?`), url);
      assert.ok(!to.includes('here'), 'it carries the link as its agent made it');
      await shows(worker, url); // the hub's page came first all the same: this address is passed over
      assert.deepEqual(opened(worker), [], url);
      await shows(worker, to);
      assert.deepEqual(opened(worker), [{ id: ID, code: CODE, tabId: TAB }], url);
      assert.deepEqual([more, sentTo(worker).length], [[], 1], url);
    }
  });

  it('shows it when the button is pressed on a page that was open before Tabrika was there', async () => {
    const worker = await browser();
    await goes(worker, linkAt(WORK));
    await shows(worker, linkAt(WORK));
    assert.deepEqual(sentTo(worker), [], 'no relay yet: the hub’s page stays, with no script on it');
    await worker.list([], [WORK, OFF]);
    await goes(worker, pressed(linkAt(WORK)));
    const [to = ''] = sentTo(worker);
    assert.ok(to.startsWith(`${PAIR}?`));
    await shows(worker, to);
    assert.deepEqual(opened(worker), [{ id: ID, code: CODE, tabId: TAB }]);
  });

  it('takes the link from the second page when that page came first', async () => {
    const worker = await browser();
    await goes(worker, pressed(linkAt(WORK)));
    await worker.list([], [WORK, OFF]);
    await shows(worker, pressed(linkAt(WORK)));
    assert.deepEqual(sentTo(worker), [PAIR]);
    assert.deepEqual(opened(worker), [{ id: ID, code: CODE, tabId: TAB }]);
  });

  it('says that the hub is off here, and sends the relay nothing', async () => {
    const worker = await browser();
    await worker.list([], [WORK, OFF]);
    await goes(worker, pressed(linkAt(OFF)));
    await shows(worker, sentTo(worker)[0] ?? '');
    assert.deepEqual(opened(worker), []);
    const page = { id: EXTENSION, url: PAIR, frameId: 0, tab: { id: TAB } };
    const said = (await worker.ask({ kind: 'pairPrompt' }, page)) as { hubOff?: unknown };
    assert.deepEqual(said.hubOff, { name: OFF.name, host: OFF.host });
  });
});
