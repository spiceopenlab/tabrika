// The driver sends nothing the relay's policy would not run (AT15): every method of its list is one the policy allows,
// and every method the rig's Chrome received while this wave's cases ran, the relay's own included, has the verdict
// `run`, and a paired agent may send what the driver reads an element's place with: a world of its own in the page,
// without universal access, and the element resolved there. A method the driver needs and the policy lacks is a change
// to the policy, never made here.
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { DRIVER_METHODS } from '../../src/driver/types.ts';
import { checkCommand, Worlds } from '../../src/relay/grant.ts';
import { ALLOWED_METHODS, verdict } from '../../src/relay/policy.ts';
import { CASES } from './cases.ts';
import { replay } from './replay.ts';
import { Rig, withChrome } from './rig.ts';

describe('the methods of the driver', () => {
  it('are all in the policy', () => {
    assert.deepEqual(
      DRIVER_METHODS.filter((method) => !ALLOWED_METHODS.has(method)),
      [],
    );
    for (const method of DRIVER_METHODS) assert.equal(verdict(method), 'run', method);
  });

  it("are a paired agent's too, for the world the driver reads an element's place in", () => {
    const worlds = new Worlds();
    const grant = {
      agent: 'pair-1',
      sites: [{ host: '127.0.0.1', write: false }],
      context: (context: unknown) => worlds.allows('s1', context),
      worldName: (name: string) => worlds.hasName(name),
    };
    const world = { frameId: 'F1', worldName: 'tabrika-driver', grantUniversalAccess: false };
    assert.equal(checkCommand(grant, 'Page.createIsolatedWorld', world, '127.0.0.1'), undefined);
    assert.match(
      checkCommand(grant, 'Page.createIsolatedWorld', { ...world, grantUniversalAccess: true }, '127.0.0.1') ?? '',
      /universal access/,
    );
    // the relay keeps the context the browser made for it (agent.ts), and the agent may then name it
    worlds.made(world.worldName);
    worlds.madeContext('s1', 7);
    assert.equal(checkCommand(grant, 'DOM.describeNode', { objectId: 'o1' }, '127.0.0.1'), undefined);
    assert.equal(
      checkCommand(grant, 'DOM.resolveNode', { backendNodeId: 3, executionContextId: 7 }, '127.0.0.1'),
      undefined,
    );
    assert.equal(checkCommand(grant, 'Runtime.callFunctionOn', { objectId: 'o2' }, '127.0.0.1'), undefined);
    assert.match(
      checkCommand(grant, 'DOM.resolveNode', { backendNodeId: 3, executionContextId: 8 }, '127.0.0.1') ?? '',
      /only a page's main world or a world it made/,
    );
  });
});

describe('what Chrome received from the driver through the relay', withChrome, () => {
  let rig: Rig;
  before(async () => {
    rig = await Rig.start({ relay: { localHoldMs: 300, localAskMs: 60_000 } });
  });
  after(() => rig?.stop());

  it('has the verdict run, method by method', async () => {
    for (const each of CASES) await replay(rig, each);
    const methods = [...new Set(rig.bridge.received.map(({ method }) => method))].sort();
    assert.ok(methods.includes('Page.navigate') && methods.includes('Runtime.evaluate'), methods.join(' '));
    assert.deepEqual(
      methods.filter((method) => verdict(method) !== 'run'),
      [],
    );
  });
});
