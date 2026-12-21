import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { notAllowed } from '../src/cli/not-allowed.ts';
import type { LocalWord } from '../src/relay/relay.ts';

const failed = (status: string) => `CDP connection failed: CDP WebSocket connect failed: HTTP error: ${status}`;
const [NO, WAITS] = [failed('403 Forbidden'), failed('503 Service Unavailable')];

/** A name, and how the relay says the person's word on it stands. */
const named = (word: LocalWord | undefined, allTabs = false) => ({
  ...{ agent: 'research-1', allTabs },
  word: async () => word,
});

describe('a connection refused for want of the person', () => {
  it('says that the browser asks them, and what to do once they clicked, past the time a browser takes to wake', async () => {
    assert.equal(await notAllowed(WAITS, 1, named('asked')), undefined);
    const said = await notAllowed(WAITS, 2, named('asked'));
    assert.match(said ?? '', /^tabrika: allow research-1 in the browser: .*run this again once they clicked Allow\.$/);
    assert.match((await notAllowed(WAITS, 2, named('asked', true))) ?? '', /allow research-1 with all tabs in the/);
  });

  it('says at once that they refused or did not answer', async () => {
    const said = await notAllowed(NO, 1, named('refused'));
    assert.match(said ?? '', /^tabrika: the person did not allow research-1 in the browser: .*2 minutes.*10 minutes/);
    assert.match((await notAllowed(NO, 1, named('refused', true))) ?? '', /did not allow research-1 with all tabs/);
  });

  it('leaves to the next try whatever the relay does not say waits for them', async () => {
    for (const said of [NO, WAITS])
      for (const tries of [1, 2, 9]) assert.equal(await notAllowed(said, tries, named(undefined)), undefined);
    const word = () => assert.fail('the relay was asked');
    for (const other of ['CDP connection closed', 'HTTP error: 409 Conflict', 'Element not found: #403'])
      assert.equal(await notAllowed(other, 2, { agent: 'research-1', allTabs: false, word }), undefined);
  });
});
