import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { attachWithin, type DebuggerCalls, within } from '../extension/src/limit.ts';

const after = <T>(ms: number, value: T): Promise<T> => new Promise((done) => setTimeout(() => done(value), ms));

describe('a time limit on a browser call', () => {
  it('answers as the call does when it answers in time', async () => {
    assert.equal(await within(Promise.resolve(7), 1000, 'a call'), 7);
    await assert.rejects(within(Promise.reject(new Error('refused')), 1000, 'a call'), /refused/);
  });

  it('fails naming the call when it never answers', async () => {
    const never = new Promise<number>(() => {});
    await assert.rejects(within(never, 20, 'attaching to tab 4'), /attaching to tab 4 took over 0.02 s/);
  });

  it('hands a late answer over, and only a late one', async () => {
    const late: number[] = [];
    await assert.rejects(
      within(after(60, 5), 20, 'a call', (value) => late.push(value)),
      /took over/,
    );
    await after(80, undefined);
    assert.deepEqual(late, [5]);
    await within(after(5, 6), 200, 'a call', (value) => late.push(value));
    await after(20, undefined);
    assert.deepEqual(late, [5], 'an answer in time is not late');
  });
});

describe('an attach within its limit', () => {
  /** A browser whose debugger calls answer as told, and that remembers them. */
  function browser(answers: Array<() => Promise<void>>): DebuggerCalls & { calls: string[] } {
    const calls: string[] = [];
    return {
      calls,
      attach: () => {
        calls.push('attach');
        return (answers.shift() ?? (() => Promise.resolve()))();
      },
      detach: () => {
        calls.push('detach');
        return Promise.resolve();
      },
    };
  }

  it('hands an attach that answers after the limit to `late`, to be ended', async () => {
    const slow = browser([() => after(60, undefined)]);
    let ended = 0;
    await assert.rejects(
      attachWithin(slow, 3, () => ended++, 20),
      /attaching to tab 3 took over/,
    );
    await after(80, undefined);
    assert.equal(ended, 1);
  });

  it('ends a debugger of its own left on the tab, then attaches again', async () => {
    const left = browser([
      () => Promise.reject(new Error('Another debugger is already attached to the tab with id: 3.')),
    ]);
    await attachWithin(left, 3, () => {}, 100);
    assert.deepEqual(left.calls, ['attach', 'detach', 'attach']);
  });

  it('lets any other refusal stand', async () => {
    const refused = browser([() => Promise.reject(new Error('Cannot access a chrome:// URL'))]);
    await assert.rejects(
      attachWithin(refused, 3, () => {}, 100),
      /chrome:\/\/ URL/,
    );
    assert.deepEqual(refused.calls, ['attach']);
  });
});
