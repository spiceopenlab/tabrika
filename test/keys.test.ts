// The agent's key (src/cli/keys.ts): the key file made on first use, a key file named with --key, a key signer on a
// Unix socket, the browsers this agent met and the person's word that trusts one. Every key is made for the test in a
// folder of its own, standing for $TABRIKA_HOME: never the real one, and no key or code is printed.
import assert from 'node:assert/strict';
import { createPublicKey, ECDH, generateKeyPairSync } from 'node:crypto';
import { chmodSync, existsSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import {
  AGENT_KEY,
  fingerprint,
  KeyError,
  keyCommand,
  keyFingerprint,
  keysCommand,
  knownBrowsers,
  loadKey,
  MAX_BROWSERS,
  rememberBrowser,
  signerKey,
  trust,
} from '../src/cli/keys.ts';
import { parsePairArgs, type RemoteTokenFile, runWith, writeNewTokenFile } from '../src/cli/pair.ts';
import { pairStepCommand, readSteps, type StepNow, stepsFileOf, stepsOf } from '../src/cli/pair-steps.ts';
import {
  agentProof,
  type BrowserAnswer,
  exportedValue,
  OtherKeyError,
  publicKeyOf,
  relayProof,
  SIGNER_OTHER_KEY,
  sendLaterProof,
  signedText,
  verifyProof,
} from '../src/relay/key-proof.ts';
import { randomId, randomSecret } from '../src/relay/remote.ts';
import { agentHome, FakeSigner, removeAgentHomes, signAs, testKey, tlsPair } from './helpers.ts';

after(removeAgentHomes);

const posix = { skip: process.platform === 'win32' };

/** What `tabrika key` prints, and what it says on stderr. */
async function keyLines(args: string[], home: string): Promise<{ status: number; out: string[]; err: string[] }> {
  const out: string[] = [];
  const err: string[] = [];
  const status = await keyCommand(args, { home, out: (line) => out.push(line), err: (line) => err.push(line) });
  return { status, out, err };
}

/** A browser profile's answer to `signExporter`, from a test key, as the extension gives it. */
function browserAnswer(browser = testKey(), verdict: BrowserAnswer['verdict'] = { kind: 'unsaved' }) {
  return async (_agent: unknown, value: string): Promise<BrowserAnswer> => ({
    ...signAs(browser.privateKey, browser.key, 'browser', Buffer.from(value, 'base64url')),
    verdict,
  });
}

describe("the agent's key file", posix, () => {
  it('is made on first use by an exclusive create, mode 600, and the next use takes the same key', async () => {
    const home = agentHome();
    const path = join(home, AGENT_KEY);
    assert.equal(existsSync(path), false);
    const first = loadKey(home);
    assert.deepEqual(first.ref, { file: path });
    assert.equal(statSync(path).mode & 0o777, 0o600);
    assert.match(readFileSync(path, 'utf8'), /^-----BEGIN PRIVATE KEY-----\n/, 'PKCS#8 PEM');
    const again = loadKey(home);
    assert.equal(await keyFingerprint(again), await keyFingerprint(first), 'the same key: the same fingerprint');

    // a key that is there is taken, never replaced
    const other = agentHome();
    const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
    writeFileSync(join(other, AGENT_KEY), privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 });
    const kept = await keyFingerprint(loadKey(other));
    assert.equal(kept, fingerprint(publicKey.export({ type: 'spki', format: 'der' })));
  });

  it('--key uses that file, which must be there; one others can read gives exit 2', () => {
    const home = agentHome();
    const path = join(agentHome(), 'mine.key');
    assert.throws(
      () => loadKey(home, path),
      (error: unknown) => error instanceof KeyError && error.code === 2 && /there is no key at/.test(error.message),
      'a named key file is never made',
    );
    const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
    writeFileSync(path, privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 });
    assert.deepEqual(loadKey(home, path).ref, { file: path });
    assert.equal(existsSync(join(home, AGENT_KEY)), false, 'the default key is not made');
    chmodSync(path, 0o644);
    assert.throws(
      () => loadKey(home, path),
      (error: unknown) =>
        error instanceof KeyError &&
        error.code === 2 &&
        error.message === `tabrika: ${path} can be read by others: chmod 600 it`,
    );
    const rsa = join(agentHome(), 'rsa.key');
    const { privateKey: wrong } = generateKeyPairSync('rsa', { modulusLength: 1024 });
    writeFileSync(rsa, wrong.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 });
    assert.throws(() => loadKey(home, rsa), /is not an ECDSA P-256 key/);
  });

  it('signs tabrika-keys/1 ‖ agent ‖ the value, in IEEE P1363 form, and refuses a value that is not 32 bytes', async () => {
    const key = loadKey(agentHome());
    const value = Buffer.alloc(32, 9);
    const signed = await key.sign(value);
    assert.equal(Buffer.from(signed.sig, 'base64url').length, 64, 'r‖s');
    assert.equal(verifyProof(signed, 'agent', value), true);
    assert.equal(verifyProof(signed, 'browser', value), false, 'never as the browser');
    await assert.rejects(key.sign(Buffer.alloc(31)));
    assert.equal(signedText('agent', value).subarray(0, 19).toString(), 'tabrika-keys/1agent');
  });

  it('tabrika key prints the fingerprint and no line of the key', async () => {
    const home = agentHome();
    const printed = await keyLines([], home);
    assert.equal(printed.status, 0);
    assert.equal(printed.out.length, 1);
    assert.match(printed.out[0] ?? '', /^[A-Za-z0-9_-]{43}$/);
    assert.equal(printed.out[0], await keyFingerprint(loadKey(home)));
    const pem = readFileSync(join(home, AGENT_KEY), 'utf8').split('\n');
    for (const line of [...printed.out, ...printed.err]) assert.ok(!pem.includes(line), 'no line of the PEM');
    chmodSync(join(home, AGENT_KEY), 0o640);
    const loose = await keyLines([], home);
    assert.equal(loose.status, 2);
    assert.match(loose.err[0] ?? '', /can be read by others: chmod 600 it$/);
  });

  it('tabrika pair takes --key, --key-signer, --skip-known-code and --require-keys for a remote pairing only', () => {
    const base = ['my-agent', '--read', 'example.com', '--token-file', '/tmp/never-written.json'];
    const remote = [...base, '--remote', 'tabrika.example.com'];
    const parsed = parsePairArgs([...remote, '--key', '/tmp/k.key', '--skip-known-code'], {});
    assert.ok(typeof parsed !== 'string' && parsed.key === '/tmp/k.key' && parsed.skipKnownCode === true);
    const plain = parsePairArgs(remote, {});
    assert.ok(typeof plain !== 'string' && plain.skipKnownCode === undefined, 'the skip is off by default');
    assert.ok(typeof plain !== 'string' && plain.requireKeys === undefined, 'the key proof is not required by default');
    const strict = parsePairArgs([...remote, '--require-keys'], {});
    assert.ok(typeof strict !== 'string' && strict.requireKeys === true);
    assert.match(String(parsePairArgs([...base, '--require-keys'], {})), /are for a remote pairing/);
    assert.match(String(parsePairArgs([...base, '--key', '/tmp/k.key'], {})), /are for a remote pairing/);
    assert.match(String(parsePairArgs([...base, '--skip-known-code'], {})), /are for a remote pairing/);
    assert.match(String(parsePairArgs([...remote, '--key', 'a', '--key-signer', 'b'], {})), /not both/);
  });
});

describe('a key signer', posix, () => {
  const signers: FakeSigner[] = [];
  after(async () => {
    for (const signer of signers) await signer.stop();
  });
  const started = async (mode?: number) => {
    const signer = await FakeSigner.start(mode);
    signers.push(signer);
    return signer;
  };

  it('gets one line holding the exported value, signs it as the agent, and no key file is read or made', async () => {
    const signer = await started();
    const home = agentHome();
    const key = signerKey(signer.path, home);
    assert.deepEqual(key.ref, { signer: signer.path });
    const { agent, relay } = await tlsPair();
    const [agentEnd, relayEnd] = await Promise.all([
      agentProof(agent, key, () => false),
      relayProof(relay, browserAnswer()),
    ]);
    assert.equal(relayEnd.kind, 'proved', 'the signature verifies at the relay');
    assert.equal(signer.lines.length, 1, 'one line');
    const asked = JSON.parse(signer.lines[0] ?? '{}') as Record<string, unknown>;
    assert.deepEqual(Object.keys(asked), ['sign']);
    assert.ok(
      Buffer.from(String(asked.sign), 'base64url').equals(exportedValue(relay)),
      'the 32-byte value the connection exports',
    );
    assert.equal(agentEnd.agentKey, signer.key.key);
    assert.equal(existsSync(join(home, AGENT_KEY)), false, 'no key file');
    agent.destroy();
    relay.destroy();
  });

  it('refuses a socket others can reach, a signature that does not verify, and another key on a later connection', async () => {
    const open = await started(0o666);
    assert.throws(
      () => signerKey(open.path, agentHome()),
      (error: unknown) =>
        error instanceof KeyError &&
        error.code === 2 &&
        error.message === `tabrika: ${open.path} can be reached by others`,
    );
    const signer = await started();
    const key = signerKey(signer.path, agentHome());
    signer.wrong = true;
    await assert.rejects(
      key.sign(Buffer.alloc(32, 3)),
      (error: unknown) =>
        error instanceof KeyError && error.message === "tabrika: the key signer's signature does not verify",
    );
    signer.wrong = false;
    const paired = signer.key.fingerprint;
    signer.key = testKey(); // the signer now holds another key
    const { agent, relay } = await tlsPair();
    await assert.rejects(
      sendLaterProof(agent, key, paired),
      (error: unknown) => error instanceof OtherKeyError && error.message === SIGNER_OTHER_KEY,
    );
    assert.equal(
      SIGNER_OTHER_KEY,
      "tabrika: the key signer gave another key than this pairing's",
      'the words the agent reads',
    );
    agent.destroy();
    relay.destroy();
  });
});

describe("a key's one form", () => {
  it('takes a P-256 key with its point uncompressed only: the compressed form of the same key is refused', () => {
    const browser = testKey();
    const der = Buffer.from(browser.key, 'base64url');
    assert.equal(der.length, 91, 'Node writes the point uncompressed');
    // the same key with its point compressed (0x02 or 0x03, then x), under the SPKI header of that length
    const point = ECDH.convertKey(der.subarray(26), 'prime256v1', undefined, undefined, 'compressed') as Buffer;
    const header = Buffer.from('3039301306072a8648ce3d020106082a8648ce3d030107032200', 'hex');
    const compressed = Buffer.concat([header, point]).toString('base64url');
    const read = createPublicKey({ key: Buffer.from(compressed, 'base64url'), format: 'der', type: 'spki' });
    assert.equal(read.asymmetricKeyDetails?.namedCurve, 'prime256v1', 'Node reads it, as the same curve');
    assert.ok(publicKeyOf(browser.key) !== undefined);
    assert.equal(publicKeyOf(compressed), undefined);
    const value = Buffer.alloc(32, 7);
    const signed = signAs(browser.privateKey, browser.key, 'browser', value);
    assert.equal(verifyProof(signed, 'browser', value), true);
    assert.equal(verifyProof({ ...signed, key: compressed }, 'browser', value), false, 'the same signature, refused');
    // an entry of the agent's list under that form is left out: one key, one fingerprint
    const folder = agentHome();
    const entry = {
      fingerprint: fingerprint(compressed),
      key: compressed,
      trusted: true,
      since: '2026-12-01T00:00:00Z',
    };
    writeFileSync(join(folder, 'known-browsers.json'), JSON.stringify({ v: 1, browsers: [entry] }), { mode: 0o600 });
    assert.deepEqual(knownBrowsers(folder), []);
  });
});

describe('the browsers an agent met', () => {
  it('keeps an unseen browser key untrusted, at most 100, the oldest untrusted first; trust takes the person’s word', () => {
    const folder = agentHome();
    assert.deepEqual(knownBrowsers(folder), []);
    const trusted = testKey();
    rememberBrowser(folder, trusted.key, new Date('2026-12-01T00:00:00Z'));
    rememberBrowser(folder, trusted.key, new Date('2026-12-02T00:00:00Z'));
    assert.deepEqual(knownBrowsers(folder), [
      { fingerprint: trusted.fingerprint, key: trusted.key, trusted: false, since: '2026-12-01T00:00:00.000Z' },
    ]);
    if (process.platform !== 'win32') assert.equal(statSync(join(folder, 'known-browsers.json')).mode & 0o777, 0o600);
    assert.equal(trust(folder, trusted.fingerprint), true);
    assert.equal(trust(folder, testKey().fingerprint), false, 'a browser it never met');
    const oldest = testKey();
    rememberBrowser(folder, oldest.key, new Date('2026-12-03T00:00:00Z'));
    for (let at = 0; at < MAX_BROWSERS - 1; at++)
      rememberBrowser(folder, testKey().key, new Date(Date.UTC(2026, 11, 4, 0, at)));
    const list = knownBrowsers(folder);
    assert.equal(list.length, MAX_BROWSERS);
    assert.ok(
      list.some((entry) => entry.fingerprint === trusted.fingerprint && entry.trusted),
      'the trusted one stays',
    );
    assert.ok(!list.some((entry) => entry.fingerprint === oldest.fingerprint), 'the oldest untrusted went first');
  });

  it('tabrika keys trust <fingerprint> marks a browser key the agent met as trusted, and no other', () => {
    const home = agentHome();
    const browser = testKey();
    rememberBrowser(home, browser.key);
    const lines: string[] = [];
    const io = { home, out: (line: string) => lines.push(line), err: (line: string) => lines.push(line) };
    assert.equal(keysCommand(['trust', testKey().fingerprint], io), 1, 'a browser it never met');
    assert.equal(knownBrowsers(home)[0]?.trusted, false);
    assert.equal(keysCommand(['trust', browser.fingerprint], io), 0);
    assert.equal(knownBrowsers(home)[0]?.trusted, true);
    assert.equal(keysCommand(['trust'], io), 2, 'a fingerprint is needed');
  });
});

describe("tabrika pair typed: the person's word", () => {
  /** A remote pairing's token file and steps, the key file that paired it in a folder of its own (as --key names one),
   * and the browser it met there, untrusted, beside another one the agent met before. */
  function pairing(more: { noKey?: boolean; signer?: boolean } = {}) {
    const home = agentHome();
    // a key signer's browsers are in Tabrika's folder, a key file's beside the file
    const keys = more.signer === true ? home : agentHome();
    const keyRef = more.signer === true ? { signer: join(agentHome(), 'sock') } : { file: join(keys, 'mine.key') };
    const tokenFile = join(agentHome(), 'token.json');
    const token: RemoteTokenFile = {
      v: 1,
      remote: 'meeting.test',
      pairing: randomId(),
      agentSeat: randomSecret(),
      agent: 'my-agent',
      key: randomSecret(),
      ...(more.noKey === true ? {} : { keyRef, agentKey: randomSecret() }),
    };
    writeNewTokenFile(tokenFile, token);
    const other = testKey();
    const browser = testKey();
    rememberBrowser(keys, other.key);
    rememberBrowser(keys, browser.key);
    const clock = { now: Date.parse('2026-12-24T08:00:00Z') };
    const sleep = async () => assert.fail('it never waits');
    const steps = stepsOf(tokenFile, token.pairing, { now: () => clock.now, sleep, err: assert.fail });
    const typed = async () => {
      const lines: string[] = [];
      const errors: string[] = [];
      const io = { home, now: () => clock.now, sleep };
      const status = await pairStepCommand(['typed', '--token-file', tokenFile], {
        ...io,
        out: (line) => lines.push(line),
        err: (line) => errors.push(line),
      });
      return { status, out: lines.join('\n'), err: errors.join('\n') };
    };
    const trusted = () => knownBrowsers(keys).filter((entry) => entry.trusted);
    const refuses = async (status: number, why: RegExp) => {
      const said = await typed();
      assert.equal(said.status, status, said.err);
      assert.match(said.err, why);
      assert.equal(said.out, '');
      assert.deepEqual(trusted(), [], 'no browser is trusted');
    };
    return { home, keys, tokenFile, token, browser, clock, steps, typed, trusted, refuses };
  }

  it('trusts the browser of that pairing alone, once, and gives the line that runs commands', async () => {
    const { home, tokenFile, browser, steps, typed, trusted } = pairing();
    await steps.to({ step: 'paired', browser: browser.fingerprint });
    const first = await typed();
    assert.equal(first.status, 0, first.err);
    assert.match(first.out, /trusts that browser now/);
    assert.ok(first.out.endsWith(`\n${runWith(tokenFile)}`), first.out);
    assert.deepEqual(
      trusted().map(({ fingerprint: id }) => id),
      [browser.fingerprint],
    );
    const now = readSteps(tokenFile);
    assert.ok(now?.step === 'ready' && now.typed === true);
    assert.ok(!readFileSync(stepsFileOf(tokenFile), 'utf8').includes(browser.fingerprint));
    // twice: said, and nothing more is done
    const before = readFileSync(stepsFileOf(tokenFile), 'utf8');
    const again = await typed();
    assert.equal(again.status, 0);
    assert.match(again.out, /already/);
    assert.equal(readFileSync(stepsFileOf(tokenFile), 'utf8'), before);
    assert.equal(trusted().length, 1);
    assert.deepEqual(readdirSync(home), [], 'nothing is made in Tabrika’s folder');

    const signed = pairing({ signer: true });
    await signed.steps.to({ step: 'paired', browser: signed.browser.fingerprint });
    assert.equal((await signed.typed()).status, 0);
    assert.deepEqual(
      signed.trusted().map(({ fingerprint: id }) => id),
      [signed.browser.fingerprint],
    );
  });

  it('refuses before the Allow, after an end, once the pairing stopped, and where no code was asked (AT7)', async () => {
    const { clock, steps, refuses } = pairing();
    await refuses(2, /is not there/); // no step yet
    const waits: StepNow[] = [
      { step: 'link', link: 'https://meeting.test/pair/x#y' },
      { step: 'link' },
      { step: 'code', code: '123 456' },
    ];
    for (const step of waits) {
      await steps.to(step);
      await refuses(1, /has not allowed it yet/);
      clock.now += 31_000;
      await refuses(3, /its command stopped/);
    }
    await steps.to({ step: 'ended', why: 'the person refused' });
    await refuses(3, /The pairing ended: the person refused/);
    const known = pairing();
    await known.steps.to({ step: 'ready' });
    await known.refuses(1, /no code was asked/);
  });

  it('refuses the steps of another pairing, ones others can write, and ones that do not fit the token file (AT7)', async () => {
    const { tokenFile, token, browser, steps, refuses } = pairing();
    await steps.to({ step: 'paired', browser: browser.fingerprint });
    rmSync(tokenFile);
    await refuses(2, /there is no token file/);
    writeNewTokenFile(tokenFile, { ...token, pairing: randomId() });
    await refuses(2, /is another pairing's/);
    rmSync(tokenFile);
    writeNewTokenFile(tokenFile, token);
    if (process.platform !== 'win32') {
      chmodSync(stepsFileOf(tokenFile), 0o666);
      await refuses(2, /others can read or change it/);
      chmodSync(stepsFileOf(tokenFile), 0o600);
    }
    await steps.to({ step: 'paired' }); // a pairing made with a key proof, its browser left out
    await refuses(2, /does not fit/);
    const met = pairing();
    await met.steps.to({ step: 'paired', browser: testKey().fingerprint });
    await met.refuses(1, /has not paired with a browser of that fingerprint/);
    assert.equal(readSteps(met.tokenFile)?.step, 'paired', 'and it is not ready');
  });

  it('records the word for a browser with no key, and trusts none (AT7)', async () => {
    const { tokenFile, steps, typed, trusted } = pairing({ noKey: true });
    await steps.to({ step: 'paired' });
    const said = await typed();
    assert.equal(said.status, 0, said.err);
    assert.match(said.out, /no browser is trusted/);
    assert.ok(said.out.endsWith(`\n${runWith(tokenFile)}`), said.out);
    assert.deepEqual(trusted(), []);
    assert.equal(readSteps(tokenFile)?.step, 'ready');
  });
});
