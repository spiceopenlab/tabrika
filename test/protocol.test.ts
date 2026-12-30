// The number of the relay's and the extension's messages, `PROTOCOL` (extension/src/protocol.ts, 0.29.0), held beside a
// fingerprint of each message. An extension from the store is of another day than the relay, and the two go by that
// number alone: so a message that changes makes its author choose here. Raise the number, when the other side would
// misread the message or miss it; or record its new fingerprint under the same one, when a side that does not know the
// change still works. A message that is only added keeps the number: record it.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { PROTOCOL } from '../extension/src/protocol.ts';
import { SPOKEN } from '../src/relay/store-copy.ts';

type Fingerprints = Readonly<Record<string, string>>;
interface Recorded {
  protocol: number;
  messages: Fingerprints;
}

const RECORDED: Recorded = {
  protocol: 1,
  messages: {
    frame: '57b3f3f51418',
    listTargets: '990f354623e6',
    openTab: 'de72141d5d2f',
    closeTab: '4f58f877767a',
    attach: '8d79059a5c53',
    detach: 'bf1a3b49cbe3',
    command: '7fc3b6d3d165',
    findDownload: 'efc96e69a113',
    reload: '90a14f3d337d',
    pairPrompt: '3fced7e0c024',
    localAsk: '9cfdc06e0a21',
    everyTab: '3443b6ff92b5',
    pairings: 'a03ef129d945',
    hubChanged: '9f4ecb65df4f',
    deviceChanged: 'd4d897c9e9ab',
    deviceHello: '3c3632da8cf5',
    deviceKnock: 'ecb64e69d0a0',
    inviteOver: 'b9d4385fe1d4',
    deviceEntered: '4af0273fffb7',
    deviceOpened: '2cc8f9194fbd',
    deviceNonce: '16e60d3722ad',
    deviceAllow: '9573f1d1a612',
    deviceWrites: '1fef92afb271',
    deviceWrite: 'c4e44c8b4ab9',
    closeTabs: '4d3204e130e6',
    signExporter: '62ad43161481',
    nameCheck: 'f318e122e56f',
    lookupAgain: 'd5b292ca0e4d',
    firstWriteConfirmed: '675890a3f653',
    sitePermission: '474e3d1ee782',
    'event hello': 'acd21a8cc0be',
    'event cdp': 'ab92f7f3baa6',
    'event detached': 'd566558fb961',
    'event reattached': '08f613705adb',
    'event tabCreated': '6c5dcc628dcc',
    'event tabUpdated': 'cc0e551eaf14',
    'event tabRemoved': 'fb205f1e90f7',
    'event downloadsBubble': '332be1bd0d7e',
    'event pairOpened': 'dab211dce9d0',
    'event pairAnswer': '4a969c0efc61',
    'event pairCode': '6182d8c274ea',
    'event pairDifferent': '137205a3006b',
    'event pairEnd': '950fccbcb942',
    'event forgetLocal': 'b20b43209630',
    'event forgetAsker': '8eff7d4aeb3e',
    'event localEvery': '661487b97a0b',
    'event forgetAgent': '4c5138d1cc62',
    'event grantHeld': 'a3bb40d6568a',
    'event grantLost': 'd89804717f55',
    'event firstWriteAsk': 'a274f2ef0137',
    'event firstWriteAnswer': 'f8913480fdf9',
    'event osCheck': '9e0d4f088954',
    'event firstWriteConfirm': '40fdef4d0cbd',
    'event hubChange': '8314e0efc190',
    'event deviceChange': 'fab2b0fbb471',
  },
};

const SOURCES = join(import.meta.dirname, '../extension/src');
const source = (file: string): string => readFileSync(join(SOURCES, file), 'utf8');

const OPENS = '{([<';
const CLOSES = '})]>';

/** `text` cut at each `mark` that stands inside no bracket. */
function cut(text: string, mark: string): string[] {
  const parts = [''];
  let depth = 0;
  for (const each of text) {
    if (OPENS.includes(each)) depth += 1;
    else if (CLOSES.includes(each)) depth -= 1;
    if (each === mark && depth === 0) parts.push('');
    else parts[parts.length - 1] += each;
  }
  return parts.map((part) => part.trim()).filter((part) => part !== '');
}

/** The text from its first brace to the one that closes it. */
function braced(text: string): string {
  const from = text.indexOf('{');
  let depth = 0;
  for (let at = from; at < text.length; at += 1) {
    if (text[at] === '{') depth += 1;
    else if (text[at] === '}') depth -= 1;
    if (depth === 0) return text.slice(from, at + 1);
  }
  return assert.fail('a brace that nothing closes');
}

const withoutComments = (text: string): string =>
  text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|\s)\/\/.*$/gm, '$1');

/** A type as it reads, whatever its layout. */
const plain = (text: string): string =>
  text
    .replace(/\s+/g, ' ')
    .replace(/ ?([{}()[\]<>|&:;,?=]) ?/g, '$1')
    .replace(/;}/g, '}')
    .replace(/([:(<{&]|^)\|/g, '$1');

/** The types a file declares, by name: what an interface holds between its braces, or what a type is. */
function typesIn(text: string): Map<string, string> {
  const types = new Map<string, string>();
  const code = withoutComments(text);
  for (const { 1: kind, 2: name = '', index, 0: head } of code.matchAll(/^(?:export )?(interface|type) (\w+)\b/gm)) {
    const rest = code.slice(index + head.length);
    types.set(name, plain(kind === 'interface' ? braced(rest) : (cut(rest, ';')[0] ?? '').replace(/^\s*=/, '')));
  }
  return types;
}

/** A fingerprint of each message: its own words, and those of every type they name. */
function fingerprints(text: string, read = source): Fingerprints {
  const types = typesIn(text);
  for (const [, names = '', file = ''] of text.matchAll(/^import type \{([^}]+)\} from '\.\/([^']+)';$/gm)) {
    const there = typesIn(read(file));
    for (const name of names.split(',').map((each) => each.trim())) {
      const found = there.get(name);
      if (found !== undefined) types.set(name, found);
    }
  }
  const of = (name: string): string => types.get(name) ?? assert.fail(`protocol.ts declares no ${name}`);
  const whole = (words: string): string => {
    const named = new Set<string>();
    const add = (part: string): void => {
      for (const [name] of part.matchAll(/\b[A-Z]\w*\b/g)) {
        if (named.has(name) || !types.has(name)) continue;
        named.add(name);
        add(of(name));
      }
    };
    add(words);
    return [words, ...[...named].sort().map((name) => `${name}=${of(name)}`)].join('\n');
  };
  const print = (words: string): string => createHash('sha256').update(words).digest('hex').slice(0, 12);
  const asked = cut(of('Operations').slice(1, -1), ';').map((member): [string, string] => {
    const [name = ''] = member.split(':');
    return [name, print(whole(member))];
  });
  const said = cut(of('Event'), '|').map((member): [string, string] => {
    const name = /\bevent:'(\w+)'/.exec(member)?.[1] ?? assert.fail(`an event with no name: ${member}`);
    return [`event ${name}`, print(whole(member))];
  });
  // how a request and its answer are wrapped, which no message says
  const frame = print(['Request', 'Reply', 'ExtensionMessage'].map(of).join('\n'));
  return Object.fromEntries([['frame', frame], ...asked, ...said]);
}

/** What the author has to choose, or undefined when these messages are the recorded ones under the recorded number. */
function toChoose({ protocol, messages }: Recorded, now: Fingerprints, number = PROTOCOL): string | undefined {
  const gone = Object.keys(messages).filter((name) => !(name in now));
  const changed = Object.keys(now).filter((name) => name in messages && messages[name] !== now[name]);
  const added = Object.keys(now).filter((name) => !(name in messages));
  if (gone.length + changed.length > 0 && number === protocol)
    return (
      `${[...changed.map((name) => `${name} changed`), ...gone.map((name) => `${name} is gone`)].join(', ')} under ` +
      `PROTOCOL ${number}. Raise PROTOCOL in extension/src/protocol.ts when the other side would misread or miss it, and ` +
      'keep the older number in SPOKEN (src/relay/store-copy.ts) while the relay still speaks it. Or, when a side that ' +
      'does not know the change still works, keep the number. Then record the messages here.'
    );
  if (number < protocol) return `PROTOCOL went back, from ${protocol} to ${number}`;
  if (number > protocol || added.length > 0)
    return `record PROTOCOL ${number} and its messages here${added.length > 0 ? `; new: ${added.join(', ')}` : ''}`;
  return undefined;
}

describe("the protocol's number", () => {
  const text = source('protocol.ts');
  const now = fingerprints(text);
  const recorded: Recorded = { protocol: PROTOCOL, messages: now };
  /** The messages after this change of the source, which must have changed it. */
  const after = (from: string, to: string): Fingerprints => {
    assert.equal(text.split(from).length, 2, `once in protocol.ts: ${from}`);
    return fingerprints(text.replace(from, to));
  };

  it('stands beside the messages it was given for', () => {
    assert.equal(toChoose(RECORDED, now), undefined, `now: ${JSON.stringify({ protocol: PROTOCOL, messages: now })}`);
  });

  it('is one the relay speaks', () => {
    assert.ok(SPOKEN.includes(PROTOCOL));
    assert.equal(Math.max(...SPOKEN), PROTOCOL, 'and it speaks none that is not there yet');
  });

  it('covers every request and every event', () => {
    for (const name of ['listTargets', 'reload', 'sitePermission', 'event hello', 'event cdp', 'event deviceChange'])
      assert.match(now[name] ?? '', /^[0-9a-f]{12}$/, name);
    const code = withoutComments(text);
    const count = (form: RegExp): number => [...code.matchAll(form)].length;
    const events = Object.keys(now).filter((name) => name.startsWith('event '));
    assert.equal(events.length, count(/\bevent: '\w+'/g));
    assert.equal(Object.keys(now).length - events.length - 1, count(/^(?: {2}| {4}|.*\S )request: /gm));
  });

  it('must be thought of when a message changes shape or goes, in itself or in a type it names', () => {
    const closes = after('closeTabs: { request: { pairing: string }', 'closeTabs: { request: { pairing: number }');
    assert.match(toChoose(recorded, closes) ?? '', /^closeTabs changed under PROTOCOL 1\. Raise PROTOCOL/);
    assert.match(
      toChoose(recorded, after("  | { event: 'grantLost'; id: string }\n", '')) ?? '',
      /^event grantLost is gone/,
    );
    const deep = toChoose(recorded, after('  asker?: Asker;\n}', '  asker: Asker;\n}')) ?? '';
    assert.match(deep, /^pairPrompt changed under/);
    const other = fingerprints(text, (file) =>
      source(file).replace('  sig: string;\n}', '  sig: string;\n  more: string;\n}'),
    );
    assert.match(toChoose(recorded, other) ?? '', /^deviceAllow changed, deviceWrite changed under/);
    assert.match(toChoose(recorded, closes, PROTOCOL + 1) ?? '', /^record PROTOCOL 2/);
    assert.match(toChoose({ ...recorded, protocol: 2 }, now, 1) ?? '', /went back/);
  });

  it('stays when a message is only added, or said in other words', () => {
    const more = after(
      "  | { event: 'osCheck'; on: boolean }\n",
      "  | { event: 'osCheck'; on: boolean }\n  | { event: 'later'; at: number }\n",
    );
    assert.match(toChoose(recorded, more) ?? '', /^record PROTOCOL 1 and its messages here; new: event later$/);
    const laid = after(
      "  | { event: 'osCheck'; on: boolean }\n",
      "  /** Later. */\n  | {\n      event: 'osCheck'; // on\n      on: boolean;\n    }\n",
    );
    assert.equal(toChoose(recorded, laid), undefined);
  });
});
