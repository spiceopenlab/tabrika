import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { notAllowed } from '../src/cli/not-allowed.ts';
import type { LocalWord } from '../src/relay/relay.ts';

const failed = (status: string) => `CDP connection failed: CDP WebSocket connect failed: HTTP error: ${status}`;
const [NO, WAITS] = [failed('403 Forbidden'), failed('503 Service Unavailable')];

/** A name, and how the relay says the person's word on it stands; `asker`: of its tool and folder, for its own tabs. */
const named = (word: LocalWord | undefined, allTabs = false, asker?: { own: LocalWord; is: string }) => ({
  ...{ agent: 'research-1', allTabs },
  word: async () => ({
    ...(word === undefined ? {} : allTabs ? { all: word } : { own: word }),
    ...(asker === undefined ? {} : { own: asker.own, asker: asker.is }),
  }),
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

  it('names the tool and the folder the person is asked about, and the agent when it is about every tab', async () => {
    const is = 'Claude Code in my-project';
    const asked = await notAllowed(WAITS, 2, named('asked', false, { own: 'asked', is }));
    assert.match(asked ?? '', /^tabrika: allow Claude Code in my-project in the browser: /);
    const refused = await notAllowed(NO, 1, named('refused', false, { own: 'refused', is }));
    assert.match(refused ?? '', /did not allow Claude Code in my-project in the browser: /);
    const every = await notAllowed(NO, 1, named('refused', true, { own: 'refused', is }));
    assert.match(every ?? '', /did not allow Claude Code in my-project in the browser: /, 'refused with its own tabs');
    const all = await notAllowed(WAITS, 2, named('asked', true, { own: 'asked', is }));
    assert.match(all ?? '', /allow research-1 with all tabs in the browser/);
  });

  it('leaves to the next try whatever the relay does not say waits for them', async () => {
    for (const said of [NO, WAITS])
      for (const tries of [1, 2, 9]) assert.equal(await notAllowed(said, tries, named(undefined)), undefined);
    const word = () => assert.fail('the relay was asked');
    for (const other of ['CDP connection closed', 'HTTP error: 409 Conflict', 'Element not found: #403'])
      assert.equal(await notAllowed(other, 2, { agent: 'research-1', allTabs: false, word }), undefined);
  });
});
