import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { LONGEST_WAIT_MS, Pacer, POLITE_GAP_MS, retryAfterMs, siteOf } from '../src/relay/pace.ts';

/** A pacer on a clock the test moves. */
function pacer() {
  const clock = { now: 1_000_000 };
  return { clock, pace: new Pacer(() => clock.now) };
}

describe('the pace of page loads', () => {
  it('names the site of a web address only', () => {
    assert.equal(siteOf('https://mail.example/inbox?x=1'), 'mail.example');
    assert.equal(siteOf('about:blank'), undefined);
    assert.equal(siteOf('file:///tmp/a.html'), undefined);
    assert.equal(siteOf('not a url'), undefined);
    assert.equal(siteOf('http://localhost:3000/a'), 'localhost:3000');
  });

  it('reads Retry-After as seconds or a date', () => {
    assert.equal(retryAfterMs('120', 0), 120_000);
    assert.equal(retryAfterMs(new Date(60_000).toUTCString(), 0), 60_000);
    assert.equal(retryAfterMs('', 0), undefined);
    assert.equal(retryAfterMs('soon', 0), undefined);
  });

  it('loads at once in fast mode, and spaces one site by the gap in polite mode, across agents', () => {
    const { clock, pace } = pacer();
    assert.deepEqual(pace.slot('https://a.example/1', 'fast'), { waitMs: 0 });
    assert.deepEqual(pace.slot('https://a.example/2', 'fast'), { waitMs: 0 });
    assert.deepEqual(pace.slot('https://a.example/1', 'polite'), { waitMs: 0 });
    assert.deepEqual(pace.slot('https://a.example/2', 'polite'), { waitMs: POLITE_GAP_MS });
    assert.deepEqual(pace.slot('https://a.example/3', 'polite'), { waitMs: 2 * POLITE_GAP_MS });
    assert.deepEqual(pace.slot('https://b.example/', 'polite'), { waitMs: 0 });
    clock.now += 10 * POLITE_GAP_MS;
    assert.deepEqual(pace.slot('https://a.example/4', 'polite'), { waitMs: 0 });
  });

  it('leaves a site that said "too many" alone, for its Retry-After or a doubling time, in every mode', () => {
    const { clock, pace } = pacer();
    assert.equal(pace.answered('https://a.example/', 200, undefined), undefined);
    assert.equal(pace.answered('https://a.example/', 503, undefined), undefined); // down, not "too many"
    assert.equal(pace.answered('https://a.example/', 429, '10'), clock.now + 10_000);
    assert.deepEqual(pace.slot('https://a.example/x', 'fast'), { waitMs: 10_000 });
    assert.deepEqual(pace.slot('https://b.example/x', 'fast'), { waitMs: 0 });
    clock.now += 10_000;
    assert.equal(pace.answered('https://a.example/', 429, undefined), clock.now + 20_000);
    assert.equal(pace.answered('https://a.example/', 429, undefined), clock.now + 40_000);
    assert.deepEqual(pace.slot('https://a.example/x', 'fast'), { site: 'a.example', until: clock.now + 40_000 });
    assert.ok(40_000 > LONGEST_WAIT_MS);
    assert.equal(pace.answered('https://c.example/', 503, '5'), clock.now + 5000);
    assert.equal(pace.answered('https://d.example/', 429, undefined), clock.now + 30_000);
    assert.equal(pace.answered('https://d.example/', 200, undefined), undefined);
    assert.equal(pace.answered('https://d.example/', 429, undefined), clock.now + 30_000);
    assert.equal(pace.answered('https://e.example/', 429, String(24 * 3600)), clock.now + 10 * 60_000);
  });
});
