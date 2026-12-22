// A command's words as agent-browser 0.45 reads them (src/driver/args.ts): its name past the global flags, its flags
// anywhere before `--`, a value as the next word or after `=`, `--` ending the flags, a negative number as a word, and
// the flags a command neither takes nor shares with every command.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { commandName, flagValue, has, parse, strange } from '../../src/driver/args.ts';
import { withScheme } from '../../src/driver/basics.ts';

describe('the words of a command', () => {
  it('finds the command past the flags every command takes, and their values', () => {
    assert.equal(commandName(['open', 'https://example.com']), 'open');
    assert.equal(commandName(['--json', 'get', 'url']), 'get');
    assert.equal(commandName(['--session', 'a', '--cdp', 'ws://x', 'tab', 'list']), 'tab');
    assert.equal(commandName(['--max-output=50', 'snapshot']), 'snapshot');
    assert.equal(commandName(['--', '-x']), '-x');
    assert.equal(commandName([]), undefined);
  });

  it('reads flags anywhere before `--`, with their values, and every word after it as a word', () => {
    const call = parse(['select', '@e4', '--by', 'label', 'Pro'], { '--by': 'value' }, '/work');
    assert.equal(call.name, 'select');
    assert.deepEqual(call.words, ['@e4', 'Pro']);
    assert.equal(flagValue(call, '--by'), 'label');
    assert.equal(call.cwd, '/work');
    const ended = parse(['type', '@e2', '--', '--not-a-flag', '-i'], { '--delay': 'value' });
    assert.deepEqual(ended.words, ['@e2', '--not-a-flag', '-i']);
    assert.equal(ended.flags.size, 0);
    const equals = parse(['wait', '--timeout=500', '--text', 'Loaded'], { '--text': 'value', '--timeout': 'value' });
    assert.equal(flagValue(equals, '--timeout'), '500');
    assert.equal(flagValue(equals, '--text'), 'Loaded');
    assert.deepEqual(equals.words, []);
  });

  it('takes a negative number as a word and a switch as a switch', () => {
    const scroll = parse(['scroll', 'up', '-100']);
    assert.deepEqual(scroll.words, ['up', '-100']);
    const snapshot = parse(['snapshot', '-i', '-c'], { '-i': 'switch', '-c': 'switch' });
    assert.ok(has(snapshot, '-i') && has(snapshot, '-c'));
    assert.equal(flagValue(snapshot, '-i'), undefined);
    const base64 = parse(['eval', '-b', 'ZG9jdW1lbnQudGl0bGU='], { '-b': 'switch' });
    assert.deepEqual(base64.words, ['ZG9jdW1lbnQudGl0bGU=']);
  });

  it('names a flag a command does not take, never one every command takes', () => {
    assert.equal(strange(parse(['open', '--bogus', 'https://example.com'])), '--bogus');
    assert.equal(strange(parse(['open', '--json', 'https://example.com'])), undefined);
    assert.equal(
      strange(parse(['tab', 'new', '--label', 'docs'], { '--label': 'value' }), { '--label': 'value' }),
      undefined,
    );
    assert.equal(strange(parse(['back', '--headers', '{}'])), undefined);
  });

  it('opens a bare host over https, and leaves an address with its scheme as it is', () => {
    assert.equal(withScheme('example.com'), 'https://example.com');
    assert.equal(withScheme('localhost:3000/a'), 'https://localhost:3000/a');
    assert.equal(withScheme('http://127.0.0.1:8/form'), 'http://127.0.0.1:8/form');
    assert.equal(withScheme('about:blank'), 'about:blank');
    assert.equal(withScheme('file:///tmp/a.html'), 'file:///tmp/a.html');
  });
});
