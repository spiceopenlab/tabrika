import assert from 'node:assert/strict';
import { createPublicKey, generateKeyPairSync, type KeyObject, sign, verify } from 'node:crypto';
import { describe, it } from 'node:test';
import { fromBase64url, toBase64url } from '../extension/src/bytes.ts';
import {
  type AgentStore,
  browserKey,
  fingerprintOf,
  forget,
  forgetPlan,
  isSaved,
  type KeyStore,
  type KnownAgent,
  knownAgentsIn,
  listAgents,
  looksLike,
  lookup,
  MAX_AGENTS,
  nameFree,
  owedForgetsIn,
  owedForgetsPlan,
  save,
  signExporter,
  skeleton,
  verifyAgent,
} from '../extension/src/known-agents.ts';

/** The pinned clock: 19 Dec 2026, 09:00 on this computer. */
const NOW = new Date(2026, 11, 19, 9, 0);
const LATER = new Date(2026, 11, 20, 10, 0);

/** A KeyStore in memory, counting its reads. */
function memoryKeys(start?: CryptoKeyPair): KeyStore & { reads: number; kept: () => CryptoKeyPair | undefined } {
  let kept = start;
  const store = {
    reads: 0,
    kept: () => kept,
    read: async () => {
      store.reads += 1;
      return kept;
    },
    keep: async (pair: CryptoKeyPair) => {
      kept ??= pair;
      return kept;
    },
  };
  return store;
}

/** An AgentStore in memory, as chrome.storage.local keeps it: a copy in, a copy out. */
function memoryAgents(start: unknown = undefined): AgentStore & { kept: () => unknown } {
  let kept = start === undefined ? undefined : structuredClone(start);
  return {
    kept: () => kept,
    read: async () => (kept === undefined ? undefined : structuredClone(kept)),
    write: async (agents: KnownAgent[]) => {
      kept = structuredClone(agents);
    },
  };
}

/** An agent's key, as an agent makes it: ECDSA P-256, its public half SPKI DER, base64url. */
function agentKey(): { key: string; privateKey: KeyObject } {
  const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  return { key: publicKey.export({ type: 'spki', format: 'der' }).toString('base64url'), privateKey };
}

/** What `role` signs: `tabrika-keys/1` ‖ role ‖ value. */
const signed = (role: string, value: Uint8Array): Buffer =>
  Buffer.concat([Buffer.from(`tabrika-keys/1${role}`), value]);

/** An agent's signature, as the agent side makes it (IEEE P1363, base64url). */
const agentSig = (privateKey: KeyObject, value: Uint8Array, role = 'agent'): string =>
  sign('sha256', signed(role, value), { key: privateKey, dsaEncoding: 'ieee-p1363' }).toString('base64url');

/** A fixed exported value. */
const VALUE = new Uint8Array(32).map((_, at) => at + 1);

describe("this profile's key", () => {
  it('is made once, never exportable, and kept by the first of two first needs (AT7)', async () => {
    const keys = memoryKeys();
    const [one, two] = await Promise.all([browserKey(keys), browserKey(keys)]);
    assert.equal(one.key, two.key, 'one pair kept');
    assert.equal((await browserKey(keys)).fingerprint, one.fingerprint, 'the same key later');
    assert.equal(one.pair.privateKey.extractable, false);
    await assert.rejects(crypto.subtle.exportKey('pkcs8', one.pair.privateKey), 'WebCrypto refuses the private key');
    await assert.rejects(crypto.subtle.exportKey('jwk', one.pair.privateKey));
    const spki = fromBase64url(one.key);
    assert.ok(spki !== undefined);
    assert.equal(one.fingerprint, await fingerprintOf(one.key));
    assert.equal(createPublicKey({ key: Buffer.from(spki), format: 'der', type: 'spki' }).asymmetricKeyType, 'ec');
  });

  it('refuses a kept pair whose private half could be exported, or of another curve', async () => {
    const exportable = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, [
      'sign',
      'verify',
    ]);
    await assert.rejects(browserKey(memoryKeys(exportable)), /not one Tabrika made/);
    const other = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-384' }, false, ['sign', 'verify']);
    await assert.rejects(browserKey(memoryKeys(other)), /not one Tabrika made/);
  });

  it('signs only 32 bytes, reading no key otherwise, over tabrika-keys/1 ‖ browser ‖ the value (AT7)', async () => {
    const keys = memoryKeys();
    for (const length of [31, 33, 0, 64]) {
      await assert.rejects(signExporter(keys, new Uint8Array(length)), /32 bytes/);
    }
    await assert.rejects(signExporter(keys, 'a'.repeat(32) as unknown as Uint8Array), /32 bytes/);
    assert.equal(keys.reads, 0, 'it refused before it read the key: it signed nothing');
    assert.equal(keys.kept(), undefined);
    const { key, sig } = await signExporter(keys, VALUE);
    const publicKey = createPublicKey({ key: Buffer.from(key, 'base64url'), format: 'der', type: 'spki' });
    const signature = Buffer.from(sig, 'base64url');
    assert.equal(signature.length, 64, 'IEEE P1363: r ‖ s');
    const check = (role: string, value: Uint8Array): boolean =>
      verify('sha256', signed(role, value), { key: publicKey, dsaEncoding: 'ieee-p1363' }, signature);
    assert.ok(check('browser', VALUE), 'it verifies in Node');
    assert.ok(!check('agent', VALUE), 'never as the agent');
    assert.ok(!check('browser', new Uint8Array(32)), 'never over another value');
  });

  it("verifies an agent's signature only as the agent's, over the same value, with the key given (AT7)", async () => {
    const agent = agentKey();
    const sig = agentSig(agent.privateKey, VALUE);
    assert.equal(await verifyAgent(agent.key, sig, VALUE), true);
    assert.equal(await verifyAgent(agent.key, agentSig(agent.privateKey, VALUE, 'browser'), VALUE), false, 'the role');
    assert.equal(await verifyAgent(agent.key, sig, new Uint8Array(32)), false, 'another connection');
    assert.equal(await verifyAgent(agentKey().key, sig, VALUE), false, 'another key');
    assert.equal(await verifyAgent(agent.key, sig, VALUE.subarray(1)), false, '31 bytes');
    assert.equal(await verifyAgent(agent.key, `${sig}A`, VALUE), false, 'not base64url of 64 bytes');
    assert.equal(await verifyAgent('not a key', sig, VALUE), false);
    const der = sign('sha256', signed('agent', VALUE), agent.privateKey).toString('base64url');
    assert.equal(await verifyAgent(agent.key, der, VALUE), false, 'DER signatures are not the form');
    const p384 = generateKeyPairSync('ec', { namedCurve: 'P-384' });
    const p384Key = p384.publicKey.export({ type: 'spki', format: 'der' }).toString('base64url');
    assert.equal(await verifyAgent(p384Key, agentSig(p384.privateKey, VALUE), VALUE), false, 'P-256 only');
  });

  it('reads base64url in its one form only', () => {
    const bytes = new Uint8Array([251, 255, 0, 7]);
    assert.equal(toBase64url(bytes), '-_8ABw');
    assert.deepEqual(fromBase64url('-_8ABw'), bytes);
    for (const text of ['-_8ABw==', '+/8ABw', '-_8ABx', 'a', 'a b', 7]) assert.equal(fromBase64url(text), undefined);
  });
});

describe('names that look alike (D4)', () => {
  it('gives each look-alike of a name the same skeleton', () => {
    for (const name of ['Halo', 'HALO', 'ha1o', 'Наlo', 'Ηalo', 'ｈａｌｏ', 'hálo', 'ha|o']) {
      assert.equal(skeleton(name), 'halo', name);
    }
    assert.equal(skeleton('halo_x'), 'halox');
    assert.equal(skeleton('Printer bot'), 'prlnterbot', 'i passes for l');
    assert.equal(skeleton('S0S-5'), 'soss');
    assert.equal(skeleton('---'), '');
  });

  it('finds a link name like a saved name: equal, one edit, or starting with it (AT4)', () => {
    for (const link of ['halo-L1ktugbp', 'HALO', 'halo_x', 'ha1o', 'halo', 'hal', 'halox', 'hxlo']) {
      assert.ok(looksLike(link, 'Halo'), link);
    }
    assert.ok(looksLike('halo-x', 'Наlo'), 'a saved name typed with Cyrillic Н and а');
    assert.ok(looksLike('claude-2', 'Claude'));
    for (const link of ['printer-bot', 'ahlo', 'my-agent', 'h', '___']) assert.ok(!looksLike(link, 'Halo'), link);
    assert.ok(!looksLike('abcd', 'ab'), 'a saved name under 3 characters: no prefix rule');
    assert.ok(looksLike('ab', 'ab'));
  });

  it('reads rn as m, vv as w and cl as d: a new key calling itself morn is red beside a saved Mom (D4)', async () => {
    assert.equal(skeleton('morn'), 'mom');
    assert.equal(skeleton('vvave'), skeleton('wave'));
    assert.equal(skeleton('Clock'), skeleton('dock'));
    assert.equal(skeleton('r-n'), 'rn', 'only letters side by side');
    assert.ok(looksLike('morn', 'Mom'), 'the link name looks like the saved one');
    const agents = memoryAgents();
    await save(agents, agentKey().key, 'Mom', NOW);
    assert.deepEqual((await lookup(agents, agentKey().key, 'morn')).verdict, { kind: 'clash', name: 'Mom' });
    assert.equal(nameFree('Morn', [{ name: 'Mom' }]).ok, false, 'nor can a new agent be named so');
  });

  it('reads a link name with a Cyrillic М and а as the Latin name it passes for: red beside the saved one (AT4)', async () => {
    const cyrillic = '\u041C\u0430rker'; // Cyrillic capital М (U+041C) and small а (U+0430), then Latin letters
    assert.notEqual(cyrillic, 'Marker');
    assert.equal(skeleton('\u041C'), 'm', 'the Cyrillic М, as the Latin M');
    assert.equal(skeleton(cyrillic), skeleton('Marker'));
    const agents = memoryAgents();
    await save(agents, agentKey().key, 'Marker', NOW);
    assert.deepEqual((await lookup(agents, agentKey().key, cyrillic)).verdict, { kind: 'clash', name: 'Marker' });
  });

  it("refuses a new agent's name equal to or one edit from a saved one, and takes another (AT4)", () => {
    const saved = [{ name: 'Halo' }];
    for (const name of ['halo', 'Ha1o', 'Halo x', ' HALO ', 'Наlo']) {
      assert.deepEqual(nameFree(name, saved), {
        ok: false,
        why: 'You already have an agent called Halo. Pick another name.',
      });
    }
    assert.deepEqual(nameFree('Halo work', saved), { ok: true, name: 'Halo work' }, 'a longer name stays possible');
    assert.deepEqual(nameFree('  Printer   one ', saved), { ok: true, name: 'Printer one' });
    assert.equal(nameFree('', saved).ok, false);
    assert.equal(nameFree('---', saved).ok, false);
    assert.equal(nameFree('a'.repeat(41), saved).ok, false);
    assert.equal(nameFree('Pri​nter', saved).ok, false, 'a hidden character');
    assert.equal(nameFree('Пример', saved).ok, true, 'a name in another script');
  });
});

describe('the known agents', () => {
  it('names a saved key, warns of an unsaved one, and is red for one under a look-alike name (AT4)', async () => {
    const k1 = agentKey();
    const k2 = agentKey();
    const agents = memoryAgents();
    const halo = await save(agents, k1.key, 'Halo', NOW);
    assert.equal(halo.since, NOW.toISOString());
    assert.deepEqual((await lookup(agents, k1.key, 'halo-L1ktugbp')).verdict, {
      kind: 'saved',
      name: 'Halo',
      since: NOW.toISOString(),
    });
    assert.equal((await lookup(agents, k1.key, 'anything')).verdict.kind, 'saved', 'the key decides, not the name');
    assert.deepEqual((await lookup(agents, k2.key, 'printer-bot')).verdict, { kind: 'unsaved' });
    for (const calls of ['halo-L1ktugbp', 'HALO', 'halo_x', 'ha1o']) {
      assert.deepEqual((await lookup(agents, k2.key, calls)).verdict, { kind: 'clash', name: 'Halo' }, calls);
    }
    await save(agents, agentKey().key, 'Claude', NOW);
    assert.deepEqual((await lookup(agents, k2.key, 'claude-2')).verdict, { kind: 'clash', name: 'Claude' });
    assert.equal((await lookup(agents, k2.key, 'x')).fingerprint, await fingerprintOf(k2.key));
    await assert.rejects(lookup(agents, 'not a key!', 'x'));
  });

  it('saves a new key under the name kept, with the day, and only that name (AT5)', async () => {
    const k1 = agentKey();
    const k2 = agentKey();
    const agents = memoryAgents();
    await save(agents, k1.key, 'Halo', NOW);
    const printer = await save(agents, k2.key, 'Printer', NOW);
    assert.deepEqual(printer, {
      fingerprint: await fingerprintOf(k2.key),
      key: k2.key,
      name: 'Printer',
      since: NOW.toISOString(),
      lastSeen: NOW.toISOString(),
    });
    assert.deepEqual((await lookup(agents, k2.key, 'printer-bot')).verdict, {
      kind: 'saved',
      name: 'Printer',
      since: NOW.toISOString(),
    });
    await assert.rejects(save(agents, agentKey().key, 'Ha1o', NOW), /You already have an agent called Halo/);
    await assert.rejects(save(agents, 'AAAA', 'Other', NOW), /ECDSA P-256/);
    const again = await save(agents, k2.key, 'Something else', LATER);
    assert.deepEqual(
      [again.name, again.since, again.lastSeen],
      ['Printer', NOW.toISOString(), LATER.toISOString()],
      'a key saved already keeps its name and day, and is seen now',
    );
    assert.equal((await listAgents(agents)).length, 2);
  });

  it('keeps at most 100 agents, dropping the one seen longest ago', async () => {
    const agents = memoryAgents();
    const first = agentKey();
    await save(agents, first.key, 'Agent 0', new Date(2026, 0, 1));
    // names two edits apart at least, so that none looks like another, with no letter that passes for another (i) or
    // that makes a pair passing for one (rn, vv)
    const letters = 'abcdefghjkmnpqstuwxyz';
    const named = (at: number): string => {
      const [one, two] = [letters[at % letters.length] ?? '', letters[Math.floor(at / letters.length)] ?? ''];
      return `Agent ${one}${one}${two}${two}`;
    };
    for (let at = 1; at < MAX_AGENTS; at += 1) await save(agents, agentKey().key, named(at), NOW);
    assert.equal((await listAgents(agents)).length, MAX_AGENTS);
    await save(agents, agentKey().key, 'Newest', LATER);
    const kept = await listAgents(agents);
    assert.equal(kept.length, MAX_AGENTS);
    assert.ok(!(await isSaved(agents, (await fingerprintOf(first.key)) ?? '')), 'the one seen longest ago went');
    assert.ok(kept.some(({ name }) => name === 'Newest'));
  });

  it('reads back only well-formed entries, once per key', async () => {
    const k1 = agentKey();
    const good = {
      fingerprint: await fingerprintOf(k1.key),
      key: k1.key,
      name: 'Halo',
      since: NOW.toISOString(),
      lastSeen: NOW.toISOString(),
    };
    const kept = knownAgentsIn([
      good,
      good,
      { ...good, fingerprint: 'short' },
      { ...good, fingerprint: 'B'.repeat(43), name: ' padded ' },
      { ...good, fingerprint: 'C'.repeat(43), since: 'never' },
      { ...good, fingerprint: 'D'.repeat(43), key: 'not base64url!' },
      'Halo',
      null,
    ]);
    assert.deepEqual(kept, [good]);
    assert.deepEqual(knownAgentsIn({ Halo: good }), []);
  });

  it('forgets a key: its pairing ends, its tabs and its open card close, the relay and the person are told (AT8)', async () => {
    const k1 = agentKey();
    const k2 = agentKey();
    const agents = memoryAgents();
    const halo = await save(agents, k1.key, 'Halo', NOW);
    const printer = await save(agents, k2.key, 'Printer', NOW);
    const pairings = [
      { id: 'P'.repeat(22), fingerprint: halo.fingerprint, tabIds: [7, 8] },
      { id: 'Q'.repeat(22), fingerprint: printer.fingerprint, tabIds: [5] },
      { id: 'R'.repeat(22), tabIds: [6] },
    ];
    const cards = [
      { tabId: 9, link: 'L'.repeat(22), fingerprint: halo.fingerprint },
      { tabId: 10, link: 'M'.repeat(22), fingerprint: printer.fingerprint },
      { tabId: 11, link: 'N'.repeat(22) },
    ];
    assert.deepEqual(forgetPlan(halo, pairings, cards), [
      { remove: halo.fingerprint },
      { end: 'P'.repeat(22) },
      { closeTabs: { pairing: 'P'.repeat(22), tabIds: [7, 8] } },
      { closeCard: { tabId: 9, link: 'L'.repeat(22) } },
      { send: { event: 'forgetAgent', fingerprint: halo.fingerprint } },
      { notify: 'Tabrika forgot Halo. It can pair again only as a new agent.' },
    ]);
    assert.deepEqual(await forget(agents, halo.fingerprint), halo);
    assert.equal(await isSaved(agents, halo.fingerprint), false, 'the relay asks again at the record: refused');
    assert.equal(await isSaved(agents, printer.fingerprint), true, 'only that key');
    assert.deepEqual((await lookup(agents, k1.key, 'halo-L1ktugbp')).verdict, { kind: 'unsaved' }, 'it shows new');
    assert.equal(await forget(agents, halo.fingerprint), undefined, 'forgotten once');
  });

  it('sends a Forget the relay may not have heard again with each connection, until it no longer lists that key (AT8)', () => {
    const [k1, k2, k3] = ['A', 'B', 'C'].map((letter) => letter.repeat(43)) as [string, string, string];
    const [p, q, r] = ['P', 'Q', 'R'].map((letter) => letter.repeat(22)) as [string, string, string];
    const listed = [
      { id: p, agent: 'halo-1', until: '', fingerprint: k1 },
      { id: q, agent: 'halo-2', until: '', fingerprint: k1 },
      { id: r, agent: 'printer', until: '', fingerprint: k2 },
      { id: 'S'.repeat(22), agent: 'older', until: '' },
    ];
    // a connection's first list: each listed pairing of a forgotten key ends, then forgetAgent, as Forget sends them;
    // a key the relay lists no pairing of hears forgetAgent once more, and is owed no longer
    assert.deepEqual(owedForgetsPlan([k1, k3], listed, true), {
      send: [
        { event: 'pairEnd', id: p },
        { event: 'pairEnd', id: q },
        { event: 'forgetAgent', fingerprint: k1 },
        { event: 'forgetAgent', fingerprint: k3 },
      ],
      keep: [k1],
    });
    // a later list of the same connection sends nothing again, and keeps it owed while it is listed
    assert.deepEqual(owedForgetsPlan([k1], listed, false), { send: [], keep: [k1] });
    // once the relay lists none of its pairings, it was heard: owed no longer
    const after = listed.filter(({ fingerprint }) => fingerprint !== k1);
    assert.deepEqual(owedForgetsPlan([k1], after, false), { send: [], keep: [] });
    assert.deepEqual(owedForgetsPlan([], listed, true), { send: [], keep: [] }, 'nothing owed, nothing sent');
    // as kept in storage: fingerprints, each once
    assert.deepEqual(owedForgetsIn([k1, k1, 'short', 7, null, k2]), [k1, k2]);
    assert.deepEqual(owedForgetsIn(undefined), []);
    assert.deepEqual(owedForgetsIn({ k1 }), []);
  });

  it('keeps the hub its first link came through, for the page alone, and nothing that is no hub id (0.20.0)', async () => {
    const [before, after] = [agentKey(), agentKey()];
    const agents = memoryAgents();
    await save(agents, before.key, 'Halo', NOW);
    await save(agents, after.key, 'Mail', NOW, 'hub-one');
    const hubs = async () => (await listAgents(agents)).map(({ name, hub }) => [name, hub]);
    assert.deepEqual(await hubs(), [
      ['Halo', undefined],
      ['Mail', 'hub-one'],
    ]);
    await save(agents, before.key, 'Halo', NOW, 'hub-two');
    await save(agents, after.key, 'Mail', NOW, 'hub-two');
    assert.deepEqual(await hubs(), [
      ['Halo', 'hub-two'],
      ['Mail', 'hub-one'],
    ]);
    const [halo] = await listAgents(agents);
    assert.equal(knownAgentsIn([{ ...halo, hub: 'a hub' }])[0]?.hub, undefined);
    assert.equal((await lookup(agents, after.key, 'mail-bot')).verdict.kind, 'saved', 'known through any hub');
  });

  it('runs a Forget and a save one at a time', async () => {
    const agents = memoryAgents();
    const k1 = agentKey();
    const halo = await save(agents, k1.key, 'Halo', NOW);
    const k2 = agentKey();
    await Promise.all([forget(agents, halo.fingerprint), save(agents, k2.key, 'Printer', NOW)]);
    assert.deepEqual(
      (await listAgents(agents)).map(({ name }) => name),
      ['Printer'],
    );
  });
});
