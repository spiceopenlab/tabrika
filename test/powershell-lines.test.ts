// Every line Tabrika gives a person or an agent for PowerShell, in the docs, the skill, the install guide and the messages,
// is one PowerShell takes as it is pasted: a launcher by its .cmd (npm's own scripts are blocked there), a ref in quotes
// (a bare @e3 is a variable), a variable through $env:, a path in quotes, and an address with & in two pairs of them.
import assert from 'node:assert/strict';
import { globSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { INSTALLABLE } from '../installer/src/browsers.ts';
import { forTerminal, npxLine, portProblem, privateAppText } from '../installer/src/checks.ts';
import { installGuide } from '../installer/src/guide.ts';
import { toolsProblems } from '../installer/src/starts.ts';
import { installed, notLoaded } from '../src/cli/install.ts';
import { otherProgram } from '../src/cli/other-program.ts';
import { runWith } from '../src/cli/pair.ts';
import { agentBrowserProblem, windowsPathAdvice } from '../src/cli/prerequisites.ts';
import { leftToPersonOnWindows } from '../src/setup/uninstall.ts';
import { apartLine } from '../src/update/check.ts';
import { optedOutLine } from '../src/update/run.ts';

const ROOT = join(import.meta.dirname, '..');
const LAUNCHERS = 'npm|npx|tabrika|agent-browser|pnpm';
/** Where a command starts: at the line's start, or after what ends the one before. */
const START = String.raw`(?:^|[;|&({])\s*`;

/** Why PowerShell would not run this line as it is written; empty when it would. */
function wrong(line: string): string[] {
  const found: string[] = [];
  // a curly quote ends a string as a straight one does
  const straight = line.replace(/[\u2018-\u201B]/g, "'");
  const strings = [...straight.matchAll(/'([^']*)'|"([^"]*)"/g)].map((match) => match[1] ?? match[2] ?? '');
  const cut = (mark: string): string =>
    straight
      .replace(/'[^']*'|"[^"]*"/g, mark)
      .replace(/(^|\s)#.*$/, '')
      .trim();
  const bare = cut("''");
  const says = (text: string, pattern: string, why: string): void => {
    if (new RegExp(pattern).test(text)) found.push(`${why}: ${line.trim()}`);
  };
  says(bare, String.raw`(?:^|[\s(,])@\w`, 'a ref with no quotes');
  says(bare, String.raw`${START}(?:${LAUNCHERS})(?![\w.-])`, 'a launcher without .cmd');
  says(line, String.raw`&\s*["'][^"']*[\\/](?:${LAUNCHERS})["']`, 'a launcher without .cmd');
  says(bare, String.raw`${START}(?:export\s+|set\s+)?[A-Za-z_]\w*=`, 'a variable not set through $env:');
  says(bare, String.raw`(?:^|;)\s*''`, 'a path in quotes with no & before it');
  says(bare, String.raw`(?:^|[\s&])(?:[A-Za-z]:\\|~[\\/]|\$env:\w+\\|\$HOME[\\/])`, 'a path with no quotes');
  says(cut(''), `['"]`, 'a quote that ends its string too soon');
  says(straight.replace(/'[^']*'/g, ''), String.raw`"[^"]*\$(?!env:|HOME\b)[^"]*"`, 'a $ in double quotes');
  says(bare, String.raw`%\w+%`, 'a variable as cmd writes it');
  says(bare, String.raw`&&|\|\|`, 'a word Windows PowerShell does not have');
  if (/\.cmd\b/.test(line) && strings.some((text) => /[&|<>]/.test(text) && !/^".*"$/.test(text)))
    found.push(`an & | < or > in one pair of quotes: ${line.trim()}`);
  return found;
}

/** Text with a launcher that is told to do something, and has no .cmd. */
const BARE_LAUNCHER =
  /(?<![\w.@/\\"'-])(?:npm|npx|agent-browser|tabrika) (?:--?\w|install\b|uninstall\b|guide\b|open\b|get\b|status\b|done\b|update\b)/;

const DOCS = globSync(['README.md', 'SECURITY.md', '{docs,skills,installer,broker}/**/*.md'], {
  cwd: ROOT,
  exclude: (name) => String(name).includes('node_modules'),
}).sort();

describe('a line for PowerShell', () => {
  it('is known to be wrong in each of the ways this file looks for', () => {
    for (const [line, why] of [
      ['tabrika.cmd click @e3', 'no quotes'],
      ["tabrika.cmd drag '@e3' @e9", 'no quotes'],
      ['tabrika open https://example.com', 'without .cmd'],
      ['npx --yes tabrika@1.2.3 install chrome', 'without .cmd'],
      ["$env:TABRIKA_AGENT = 'a'; tabrika status", 'without .cmd'],
      ['agent-browser --version   # 0.45 or later', 'without .cmd'],
      ['& "$env:LOCALAPPDATA\\Tabrika\\bin\\tabrika" status', 'without .cmd'],
      ['TABRIKA_AGENT=a tabrika.cmd status', 'not set through'],
      ['export TABRIKA_AGENT=a', 'not set through'],
      ['"C:\\Users\\Ann Lee\\bin\\tabrika.cmd" status', 'no & before'],
      ['C:\\Users\\Ann Lee\\bin\\tabrika.cmd status', 'path with no quotes'],
      ['tabrika.cmd --token-file ~/a.json status', 'path with no quotes'],
      ['& "%LOCALAPPDATA%\\x.cmd" %TEMP%', 'as cmd writes it'],
      ['npm.cmd --version && npx.cmd --version', 'does not have'],
      ['tabrika.cmd open "https://example.com/?a=1&b=2"', 'one pair'],
      ["& 'C:\\Users\\Ann O'Neil\\bin\\tabrika.cmd' status", 'too soon'],
      ["& 'C:\\Users\\Ann O\u2019Neil\\bin\\tabrika.cmd' status", 'too soon'],
      ['& "C:\\Users\\a$b\\bin\\tabrika.cmd" status', 'in double quotes'],
    ] as const)
      assert.match(wrong(line).join('\n'), new RegExp(why), line);
    for (const line of [
      "tabrika.cmd click '@e3'   # not @e3",
      'npx.cmd --yes tabrika@1.2.3 install chrome',
      "$env:TABRIKA_AGENT = 'a'; tabrika.cmd status",
      '& "$env:LOCALAPPDATA\\Tabrika\\bin\\tabrika.cmd" status',
      'tabrika.cmd open \'"https://example.com/?a=1&b=2"\'',
      "Rename-Item -LiteralPath 'C:\\a b' -NewName 'c'",
      "& 'C:\\Users\\Ann O\u2019\u2019Neil $5\\bin\\tabrika.cmd' status",
    ])
      assert.deepEqual(wrong(line), [], line);
  });

  it('runs as pasted from each PowerShell block of the docs and the skill', () => {
    let blocks = 0;
    for (const file of DOCS)
      for (const [, block = ''] of readFileSync(join(ROOT, file), 'utf8').matchAll(
        /^\s*```powershell\n([\s\S]*?)^\s*```/gm,
      )) {
        blocks++;
        assert.deepEqual(block.split('\n').flatMap(wrong), [], file);
      }
    assert.ok(blocks >= 6, `${blocks} blocks in ${DOCS.length} files`);
  });

  it('runs as pasted from a sentence of theirs too', () => {
    let lines = 0;
    for (const file of DOCS)
      for (const [, code = ''] of readFileSync(join(ROOT, file), 'utf8')
        .replace(/^\s*```[\s\S]*?^\s*```/gm, '')
        .matchAll(/(?<!`)`([^`]+)`(?!`)/g)) {
        // what only PowerShell is given: a .cmd told to do something, a variable of its own, a path it calls
        if (!/^(?:& |\$env:)|^[\w-]+\.cmd\s/.test(code)) continue;
        lines++;
        assert.deepEqual(wrong(code.replaceAll('\n', ' ')), [], file);
      }
    assert.ok(lines >= 10, `${lines} lines`);
  });

  it('has its refs in quotes in every other example too, as bash takes those as well', () => {
    let refs = 0;
    for (const file of DOCS) {
      const text = readFileSync(join(ROOT, file), 'utf8');
      const blocks = [...text.matchAll(/^\s*```\w*\n([\s\S]*?)^\s*```/gm)].flatMap(([, block = '']) =>
        block.split('\n'),
      );
      const spans = [...text.matchAll(/(?<!`)`([^`\n]+)`(?!`)/g)].map(([, code = '']) => code);
      const lines = [...blocks, ...spans].map((line) => line.replace(/(^|\s)#\s.*$/, ''));
      refs += lines.filter((line) => /\s'@e(?:\d|N)/.test(line)).length;
      assert.deepEqual(
        lines.filter((line) => /\s@e(?:\d|N)/.test(line)),
        [],
        file,
      );
    }
    assert.ok(refs >= 15, `${refs} refs`);
  });

  it('names each launcher by its .cmd in the guide to Windows', () => {
    const text = readFileSync(join(ROOT, 'docs/install-windows.md'), 'utf8');
    const spans = [...text.matchAll(/(?<!`)`([^`\n]+)`(?!`)/g)].map(([, code = '']) => code);
    // `agent-browser is installed` is what the install prints, not a command
    const bare = new RegExp(`^(?:${LAUNCHERS}) (?!is installed)`);
    assert.deepEqual(
      spans.filter((code) => bare.test(code)),
      [],
    );
  });

  it('runs as pasted from the install guide of a PC', () => {
    const guide = installGuide({
      windows: true,
      extension: 'C:\\Users\\Ann Lee\\AppData\\Local\\Tabrika\\app\\extension',
      command: 'C:\\Users\\Ann Lee\\AppData\\Local\\Tabrika\\bin\\tabrika.cmd',
    });
    assert.doesNotMatch(guide, BARE_LAUNCHER);
    const lines = guide
      .split('\n')
      .map((line) => line.replace(/^ +(?:PowerShell: +)?/, ''))
      .filter((line) => new RegExp(String.raw`^(?:&|\$env:|["']C:|[A-Z_]+=|(?:${LAUNCHERS})(?:\.cmd)? )`).test(line));
    assert.ok(lines.length >= 4, lines.join('\n'));
    assert.deepEqual(lines.flatMap(wrong), []);
  });

  it('runs as pasted from each message a PC prints', () => {
    const home = "C:\\Users\\Ann O'Neil \u2019 $5\\AppData\\Local\\Tabrika";
    const again = npxLine(true, '1.2.3', ['install', 'chrome', '--profile', 'Profile 1']);
    const chrome = INSTALLABLE.chrome ?? assert.fail('Chrome is known');
    const line = (args: readonly string[]): string => npxLine(true, '1.2.3', args);
    const absent = { tool: undefined, start: { is: 'absent' } } as const;
    const advice = windowsPathAdvice('C:\\Windows', `${home}\\bin`) ?? '';
    // the `tabrika` command names its launcher for this terminal as it prints these (`said`, `stamped`)
    const rewritten = [
      otherProgram(9339, { windows: true, home }, () => ({ app: 'Claude_x', folder: home })),
      otherProgram(9339, { windows: true, home }, () => undefined),
      optedOutLine(home, 'win32'),
      agentBrowserProblem(undefined, 'win32') ?? '',
      runWith(`${home}\\pairing.json`, 'win32'),
      notLoaded(chrome, { windows: true, version: '1.2.3', found: undefined, again }),
    ].map((text) => forTerminal(true, text));
    // the installer, setup, an uninstall, the end of an install and the relay's log print theirs as they are
    const asTheyAre = [
      advice,
      portProblem(9339, true),
      privateAppText('Claude_x', 'Tabrika cannot be installed', again),
      ...leftToPersonOnWindows(`${home}\\app`, home),
      ...toolsProblems(true, [{ name: 'agent-browser', ...absent }], '1.0.0'),
      installed(chrome, { key: 'chrome', version: '1.2.3', blocked: false, several: true, line, advice }),
      apartLine('Claude_x'),
    ];
    const messages = [...rewritten, ...asTheyAre];
    let pasted = 0;
    for (const text of messages) {
      assert.doesNotMatch(text, BARE_LAUNCHER);
      // what is pasted stands alone on its line, two spaces in
      const alone = text.split('\n').filter((one) => /^ {2}\S/.test(one));
      const inSentences = [...text.matchAll(/`([\w-]+\.cmd [^`]+)`/g)].map(([, one = '']) => one);
      const lines = [...alone, ...inSentences];
      pasted += lines.length;
      assert.deepEqual(lines.flatMap(wrong), []);
    }
    assert.ok(pasted >= 10, `${pasted} lines`);
  });
});
