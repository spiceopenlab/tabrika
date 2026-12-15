import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  addressOf,
  countDrop,
  DROPS_BEFORE_GIVING_UP,
  DROPS_WINDOW_MS,
  type PageDrops,
} from '../extension/src/drops.ts';

/** Counts `n` drops on `page`, one a second from `start`, and answers the last count. */
function dropMany(n: number, page: string, start = 0, from?: PageDrops): { drops: PageDrops; giveUp: boolean } {
  let counted = { drops: from as PageDrops, giveUp: false };
  for (let i = 0; i < n; i += 1) counted = countDrop(counted.drops, page, start + i * 1000);
  return counted;
}

describe('drops of one page', () => {
  it('leaves a page only past the limit, within the window', () => {
    assert.equal(dropMany(DROPS_BEFORE_GIVING_UP, 'doc-a').giveUp, false);
    assert.equal(dropMany(DROPS_BEFORE_GIVING_UP + 1, 'doc-a').giveUp, true);
  });

  it('starts over on another page: a reload or a new page is never given up on', () => {
    const many = dropMany(DROPS_BEFORE_GIVING_UP, 'doc-a');
    const next = countDrop(many.drops, 'doc-b', DROPS_BEFORE_GIVING_UP * 1000);
    assert.equal(next.giveUp, false);
    assert.deepEqual(next.drops.times, [DROPS_BEFORE_GIVING_UP * 1000]);
    let pages = { drops: undefined as PageDrops | undefined, giveUp: false };
    for (let i = 0; i < 3 * DROPS_BEFORE_GIVING_UP; i += 1) {
      pages = countDrop(pages.drops, `reload-${i}`, i * 100);
      assert.equal(pages.giveUp, false);
    }
  });

  it('forgets drops older than the window', () => {
    const early = dropMany(DROPS_BEFORE_GIVING_UP, 'doc-a');
    const late = countDrop(early.drops, 'doc-a', DROPS_WINDOW_MS + DROPS_BEFORE_GIVING_UP * 1000);
    assert.equal(late.giveUp, false);
    assert.equal(late.drops.times.length, 1);
  });

  it('reads an address without its hash', () => {
    assert.equal(addressOf('https://github.example/sudo#top'), 'https://github.example/sudo');
    assert.equal(addressOf(undefined), '');
  });
});
