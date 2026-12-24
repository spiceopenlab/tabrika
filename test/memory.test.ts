import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { isLook, Memory } from '../src/relay/memory.ts';

let folder: string;
let file: string;
beforeEach(() => {
  folder = mkdtempSync(join(tmpdir(), 'tabrika-memory-'));
  file = join(folder, 'memory.json');
});
afterEach(() => rmSync(folder, { recursive: true, force: true }));

const phone = [
  { method: 'Emulation.setDeviceMetricsOverride', params: { width: 393, height: 852, mobile: true } },
  { method: 'Network.setUserAgentOverride', params: { userAgent: 'iPhone' } },
];

describe("the relay's memory of each agent's tabs", () => {
  it('keeps the look of a tab per browser and agent, beyond a restart, readable by this user only', () => {
    new Memory(file).keep('Brave', 'a', 7, phone);
    const again = new Memory(file);
    assert.deepEqual(again.of('Brave', 'a', 7), phone);
    assert.deepEqual(again.of('Google Chrome', 'a', 7), []);
    assert.deepEqual(again.of('Brave', 'b', 7), []);
    assert.equal(statSync(file).mode & 0o777, 0o600);
  });

  it('forgets a closed tab, a done agent, and a look set back to nothing', () => {
    const memory = new Memory(file);
    memory.keep('Brave', 'a', 7, phone);
    memory.keep('Brave', 'b', 7, phone);
    memory.keep('Brave', 'a', 8, phone);
    memory.forgetTab('Brave', 7);
    assert.deepEqual(memory.of('Brave', 'b', 7), []);
    assert.deepEqual(memory.of('Brave', 'a', 8), phone);
    memory.forgetAgent('a');
    assert.deepEqual(new Memory(file).of('Brave', 'a', 8), []);
    memory.keep('Brave', 'c', 9, phone);
    memory.keep('Brave', 'c', 9, []);
    assert.deepEqual(new Memory(file).of('Brave', 'c', 9), []);
  });

  it("forgets the look of a tab the browser no longer lists as the agent's own", () => {
    const memory = new Memory(file);
    memory.keep('Brave', 'a', 7, phone);
    memory.keep('Brave', 'a', 8, phone);
    memory.keep('Brave', 'b', 9, phone);
    memory.keepOnly('Brave', [{ tabId: 7, agent: 'a' }, { tabId: 8 }, { tabId: 9, agent: 'c' }]);
    const again = new Memory(file);
    assert.deepEqual(again.of('Brave', 'a', 7), phone);
    assert.deepEqual(again.of('Brave', 'a', 8), []);
    assert.deepEqual(again.of('Brave', 'b', 9), []);
  });

  it("keeps each agent's browser beyond a restart, until the agent is done", () => {
    const memory = new Memory(file);
    memory.setHome('a', 'Brave');
    assert.equal(new Memory(file).homeOf('a'), 'Brave');
    assert.equal(memory.homeOf('b'), undefined);
    memory.forgetAgent('a');
    assert.equal(new Memory(file).homeOf('a'), undefined);
  });

  it('keeps the tool and folder each agent told last beyond a restart and beyond its end, until it tells another', () => {
    const app = { tool: 'Claude Code', folder: '/w/app' };
    const memory = new Memory(file);
    memory.setAsker('a', { tool: 'Codex', folder: '/w/app' });
    memory.setAsker('a', app);
    memory.setAsker('b', app);
    memory.forgetAgent('a');
    assert.deepEqual([new Memory(file).askerOf('a'), new Memory(file).askerOf('b')], [app, app]);
    memory.setAsker('a', undefined);
    assert.equal(new Memory(file).askerOf('a'), undefined);
    assert.equal(memory.askerOf('constructor'), undefined);
    for (let n = 0; n < 500; n += 1) memory.setAsker(`many-${n}`, app);
    assert.equal(new Memory(file).askerOf('b'), undefined, 'the oldest of more than 500 is asked by name');
    assert.deepEqual(new Memory(file).askerOf('many-0'), app);
  });

  it('knows no tool nor folder from a file of before 0.28.0, or from one that names them wrong', () => {
    const old = { looks: { Brave: { a: { 7: phone } } }, homes: { a: 'Brave' } };
    writeFileSync(file, JSON.stringify(old));
    const memory = new Memory(file);
    assert.deepEqual([memory.askerOf('a'), memory.homeOf('a')], [undefined, 'Brave']);
    assert.deepEqual(memory.of('Brave', 'a', 7), phone);
    const askers = { a: { tool: 'Any', folder: '/w' }, b: 'x', c: { tool: 'Codex', folder: 'w' } };
    writeFileSync(file, JSON.stringify({ ...old, askers }));
    for (const agent of ['a', 'b', 'c']) assert.equal(new Memory(file).askerOf(agent), undefined, agent);
    writeFileSync(file, JSON.stringify({ ...old, askers: [] }));
    assert.equal(new Memory(file).homeOf('a'), 'Brave');
  });

  it('starts empty from a missing or broken file', () => {
    assert.deepEqual(new Memory(file).of('Brave', 'a', 7), []);
    writeFileSync(file, '{not json');
    assert.deepEqual(new Memory(file).of('Brave', 'a', 7), []);
    writeFileSync(file, '[]');
    assert.deepEqual(new Memory(file).of('Brave', 'a', 7), []);
  });

  it("counts as look what changes how the page looks, not the agent's connection", () => {
    assert.ok(isLook('Emulation.setDeviceMetricsOverride'));
    assert.ok(isLook('Emulation.setEmulatedMedia'));
    assert.ok(isLook('Network.setUserAgentOverride'));
    assert.ok(!isLook('Emulation.setScriptExecutionDisabled'));
    assert.ok(!isLook('Runtime.enable'));
    assert.ok(!isLook('Page.addScriptToEvaluateOnNewDocument'));
  });
});
