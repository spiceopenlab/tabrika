// Which finished download of the browser is an agent's: exactly one match, given once (extension/src/downloads.ts).
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  claim,
  claimsOf,
  DOWNLOAD_CLOCK_SLACK_MS,
  type ListedDownload,
  MAX_CLAIMED,
  pickDownload,
} from '../extension/src/downloads.ts';

const REPORT = 'https://crm.example.com/report.pdf';
const STARTED = Date.parse('2026-12-20T10:00:00.000Z');

const listed = (id: number, url: string, at: number, finalUrl = url): ListedDownload => ({
  id,
  url,
  finalUrl,
  startTime: new Date(at).toISOString(),
});

describe("the agent's download among the browser's (AT9)", () => {
  it('gives the one download of the address that started after the agent asked, by its address or where it ended', () => {
    const mine = listed(7, REPORT, STARTED + 500);
    assert.equal(
      pickDownload([mine, listed(8, 'https://crm.example.com/other.pdf', STARTED)], REPORT, STARTED, new Set()),
      mine,
    );
    const redirected = listed(9, 'https://crm.example.com/get?id=1', STARTED, REPORT);
    assert.equal(pickDownload([redirected], REPORT, STARTED, new Set()), redirected);
    // the browser's clock may run a little behind the relay's
    const early = listed(10, REPORT, STARTED - DOWNLOAD_CLOCK_SLACK_MS);
    assert.equal(pickDownload([early], REPORT, STARTED, new Set()), early);
  });

  it("never takes the person's own download of the same address from before", () => {
    const before = listed(3, REPORT, STARTED - DOWNLOAD_CLOCK_SLACK_MS - 1);
    const mine = listed(4, REPORT, STARTED + 100);
    assert.equal(pickDownload([before], REPORT, STARTED, new Set()), undefined);
    assert.equal(pickDownload([mine, before], REPORT, STARTED, new Set()), mine);
  });

  it('gives none when two match: the person downloaded the same address meanwhile, never a guess', () => {
    const mine = listed(4, REPORT, STARTED + 100);
    const theirs = listed(5, REPORT, STARTED + 200);
    assert.equal(pickDownload([mine, theirs], REPORT, STARTED, new Set()), undefined);
    assert.equal(pickDownload([], REPORT, STARTED, new Set()), undefined);
  });

  it('gives a download once: one already given is not given again, and leaves the other as the one match', () => {
    const first = listed(4, REPORT, STARTED + 100);
    const second = listed(5, REPORT, STARTED + 200);
    assert.equal(pickDownload([first], REPORT, STARTED, new Set([4])), undefined);
    assert.equal(pickDownload([first, second], REPORT, STARTED, new Set([4])), second);
  });

  it('keeps the downloads given, newest last, at most MAX_CLAIMED, and reads back only whole numbers', () => {
    assert.deepEqual(claim([1, 2], 3), [1, 2, 3]);
    assert.deepEqual(claim([1, 2, 3], 2), [1, 3, 2], 'given again: newest');
    const full = Array.from({ length: MAX_CLAIMED }, (_, index) => index);
    const kept = claim(full, 999);
    assert.equal(kept.length, MAX_CLAIMED);
    assert.equal(kept[0], 1, 'the oldest forgotten');
    assert.equal(kept.at(-1), 999);
    assert.deepEqual(claimsOf([4, 5.5, '6', null, 7]), [4, 7]);
    assert.deepEqual(claimsOf(undefined), []);
    assert.deepEqual(claimsOf({ 0: 4 }), []);
  });
});
