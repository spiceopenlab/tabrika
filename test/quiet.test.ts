import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { AgentDownloads, bubbleQuiet, LONGEST_QUIET_MS, QUIET_AFTER_MS } from '../extension/src/quiet.ts';

describe("the downloads bubble around an agent's download", () => {
  it('stays quiet while the download runs and a little after it ends, then shows again', () => {
    let now = 1_000;
    const downloads = new AgentDownloads(() => now);
    assert.equal(downloads.count(), 0);
    downloads.running('a', 1);
    now += 60_000; // a long download
    assert.equal(downloads.count(), 1);
    downloads.ended('a');
    assert.equal(downloads.nextEnd(), now + QUIET_AFTER_MS);
    now += QUIET_AFTER_MS - 1;
    assert.equal(downloads.count(), 1);
    now += 1;
    assert.equal(downloads.count(), 0);
    assert.equal(downloads.nextEnd(), undefined);
  });

  it('forgets a download whose end never came, and ignores an end it never saw begin', () => {
    let now = 0;
    const downloads = new AgentDownloads(() => now);
    downloads.ended('unknown');
    assert.equal(downloads.count(), 0);
    downloads.running('lost', 1);
    now += LONGEST_QUIET_MS;
    assert.equal(downloads.count(), 0);
  });

  it('keeps it quiet until the last of several downloads stops', () => {
    let now = 0;
    const downloads = new AgentDownloads(() => now);
    downloads.running('a', 1);
    downloads.running('b', 2);
    downloads.ended('a');
    now += QUIET_AFTER_MS;
    assert.equal(downloads.count(), 1);
    downloads.ended('b');
    now += QUIET_AFTER_MS;
    assert.equal(downloads.count(), 0);
  });

  it("is quiet only while a tab is debugged, and then when the person is away or an agent's download runs", () => {
    assert.equal(bubbleQuiet(0, true, true), false);
    assert.equal(bubbleQuiet(1, false, false), false);
    assert.equal(bubbleQuiet(1, true, false), true);
    assert.equal(bubbleQuiet(1, false, true), true); // the browser says it has focus, wrongly or not
  });
});

describe("an agent's download that outlasts the cap or its tab", () => {
  it('keeps the bubble quiet while it makes progress, however long', () => {
    let now = 0;
    const downloads = new AgentDownloads(() => now);
    downloads.running('big', 1);
    for (let minute = 1; minute <= 30; minute++) {
      now += 60_000;
      downloads.running('big', 1); // a progress event
      assert.equal(downloads.count(), 1);
    }
    downloads.ended('big');
    now += QUIET_AFTER_MS;
    assert.equal(downloads.count(), 0);
  });

  it("stops keeping it quiet once its tab is no longer debugged, leaving other tabs' downloads", () => {
    const downloads = new AgentDownloads(() => 0);
    downloads.running('a', 1);
    downloads.running('b', 2);
    downloads.dropTab(1);
    assert.equal(downloads.count(), 1);
    downloads.dropTab(2);
    assert.equal(downloads.count(), 0);
  });
});
