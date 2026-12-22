// The agents' tab group, as the extension's worker makes it when the relay opens an agent's tab: one group per window,
// titled Tabrika, purple and collapsed; a group an older version titled 🪟 takes the new title; and a group of the same
// title that the agents never made is the person's, left as it is.
import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it, mock } from 'node:test';
import { AGENT_TAB, type Group, settled, startWorker, type Worker } from './fake-worker.ts';

const NOW = Date.parse('2026-12-22T09:00:00Z');

/** A browser whose last focused window is `windowId`, with these tab groups, and the tabs it can debug: every one. */
async function browser(groups: Group[], windowId = 1): Promise<Worker> {
  let started: Worker | undefined;
  const worker = await startWorker(
    {},
    {
      'windows.getLastFocused': async () => ({ id: windowId }),
      'debugger.getTargets': async () =>
        (started?.tabs ?? []).map(({ id, url }) => ({
          id: `target-${id}`,
          tabId: id,
          url,
          title: '',
          attached: false,
        })),
    },
    groups,
  );
  started = worker;
  return worker;
}

/** The relay opens a tab for the agent: the target the extension answers with, and the tab it opened. */
async function opens(worker: Worker, agent: string): Promise<{ answer: unknown; tab: Worker['tabs'][number] }> {
  const before = new Set(worker.tabs.map(({ id }) => id));
  const answer = await worker.request({ op: 'openTab', agent, url: 'https://crm.example.com/' });
  await settled();
  const tab = worker.tabs.find(({ id }) => !before.has(id));
  assert.ok(tab !== undefined, `a tab opened: ${JSON.stringify(answer)}`);
  return { answer, tab };
}

const owners = (worker: Worker) => worker.stored.local.owners as Record<number, { agent: string; groupId: number }>;

describe("the agents' tab group", () => {
  beforeEach(() => {
    mock.timers.enable({ apis: ['setTimeout', 'Date'], now: NOW });
    mock.method(console, 'warn', () => {});
  });
  afterEach(() => {
    mock.timers.reset();
    mock.restoreAll();
  });

  it("is made by an agent's first tab in a window: titled Tabrika, purple, collapsed", async () => {
    // the agents' group of window 1 is no group of window 2
    const worker = await browser([{ id: 5, windowId: 1, title: 'Tabrika', color: 'purple', collapsed: true }], 2);
    const { answer, tab } = await opens(worker, 'research-bot');
    const made = worker.groups.find(({ id }) => id !== 5);
    assert.ok(made !== undefined, 'a new group');
    assert.deepEqual(made, { id: made.id, windowId: 2, title: 'Tabrika', color: 'purple', collapsed: true });
    assert.equal(tab.groupId, made.id);
    assert.deepEqual(owners(worker)[tab.id], { agent: 'research-bot', groupId: made.id });
    assert.equal((answer as { agent?: string }).agent, 'research-bot', 'the tab is the agent’s');
  });

  it('is the group the agents have, renamed Tabrika where an older version titled it 🪟', async () => {
    const worker = await browser([{ id: 5, windowId: 1, title: '🪟', color: 'purple', collapsed: true }]);
    const { answer, tab } = await opens(worker, 'research-bot');
    assert.deepEqual(worker.groups, [{ id: 5, windowId: 1, title: 'Tabrika', color: 'purple', collapsed: true }]);
    assert.equal(tab.groupId, 5);
    assert.equal(worker.tabs.find(({ id }) => id === AGENT_TAB.id)?.groupId, 5, 'the tab already in it stays');
    assert.deepEqual(owners(worker)[tab.id], { agent: 'research-bot', groupId: 5 });
    assert.equal((answer as { agent?: string }).agent, 'research-bot');
  });

  it('is never a group of the same title that the agents did not make: that one and its tabs are left as they are', async () => {
    const persons: Group = { id: 9, windowId: 1, title: 'Tabrika', color: 'blue', collapsed: false };
    const worker = await browser([{ ...persons }]);
    worker.tabs.push({ id: 40, groupId: 9, windowId: 1, url: 'https://mail.example.com/' });
    const { tab } = await opens(worker, 'research-bot');
    const made = worker.groups.find(({ id }) => id !== 9);
    assert.ok(made !== undefined, 'a group of its own');
    assert.deepEqual(made, { id: made.id, windowId: 1, title: 'Tabrika', color: 'purple', collapsed: true });
    assert.equal(tab.groupId, made.id);
    assert.deepEqual(
      worker.groups.find(({ id }) => id === 9),
      persons,
    );
    assert.deepEqual(
      worker.tabs.filter(({ groupId }) => groupId === 9).map(({ id }) => id),
      [40],
    );
    assert.equal(owners(worker)[40], undefined, 'and none of them is an agent’s');
  });
});
