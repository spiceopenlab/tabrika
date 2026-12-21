// What `tabrika status` and `tabrika version` say of a relay or an extension that runs other code than the folder holds
// (src/cli/out-of-step.ts): each comes level by itself, and the person is asked for something only where it cannot.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { outOfStep } from '../src/cli/out-of-step.ts';

const browser = (version: string, needsReload = false) => ({ name: 'Brave', version, needsReload });

describe("code that is not the folder's", () => {
  it('is none when all run it', () => {
    assert.deepEqual(outOfStep({ relay: '0.22.0', browsers: [browser('0.22.0')] }, '0.22.0'), []);
  });

  it('is taken by the relay and the extension themselves, once no agent works: no command is named', () => {
    for (const runs of ['0.21.0', '0.23.0', '0.2.0'])
      assert.deepEqual(outOfStep({ relay: runs, browsers: [browser(runs)] }, '0.22.0'), [
        `tabrika: the relay runs ${runs} and this folder holds 0.22.0: it restarts itself once no agent works.`,
        `tabrika: the extension in Brave is ${runs} and this folder holds 0.22.0: it reloads itself once no agent works.`,
      ]);
  });

  it("is the person's to bring level where it cannot be: a relay before 0.2.0, an extension that said so", () => {
    const [relay, extension, ...more] = outOfStep({ relay: '', browsers: [browser('0.1.0', true)] }, '0.22.0');
    assert.match(
      relay ?? '',
      /a version before 0\.2\.0 .*run `tabrika install chrome` \(or brave, edge\) to restart it\.$/,
    );
    assert.match(extension ?? '', /brave:\/\/extensions and click Reload/);
    assert.deepEqual(more, []);
  });
});
