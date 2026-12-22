// The tabrika.cmd setup writes, run by the real cmd.exe and PowerShell of a Windows runner on a stand-in for the CLI:
// its exit code reaches whoever started it, its arguments arrive as they were typed, and a file rewritten while it runs
// is not read again. And the check for an app Windows keeps apart, on a real %LOCALAPPDATA%, which is no such app.
// Skipped on any other system.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { type PlaceFiles, placeFiles, privateApp } from '../../installer/src/checks.ts';
import { spawnOptions } from '../../src/platform/command.ts';
import { system32 } from '../../src/platform/system.ts';
import { powershellExe } from '../../src/platform/windows.ts';
import { commandCmd } from '../../src/setup/windows.ts';

const onWindows = { skip: process.platform !== 'win32' };

/** Ends with the code of its first argument, after it said the others; `rewrite` first spoils the batch that runs it. */
const CLI = `import { writeFileSync } from 'node:fs';
const [code, ...rest] = process.argv.slice(2);
if (rest[0] === 'rewrite') writeFileSync(rest[1], '@echo off\\r\\n'.repeat(40) + 'echo read again\\r\\nexit /b 9\\r\\n');
console.log(JSON.stringify(rest));
process.exit(Number(code));
`;

describe('tabrika.cmd as a terminal runs it', onWindows, () => {
  let root = '';
  let command = '';
  let text = '';

  before(() => {
    const temp = join(homedir(), 'AppData', 'Local', 'Temp');
    mkdirSync(temp, { recursive: true });
    root = mkdtempSync(join(temp, 'tabrika-command-'));
    const folder = join(root, 'Ann Lee');
    mkdirSync(folder);
    const cli = join(folder, 'cli.mjs');
    writeFileSync(cli, CLI);
    const made = commandCmd(process.execPath, cli, process.env);
    assert.ok('text' in made, 'problem' in made ? made.problem : '');
    ({ text } = made);
    command = join(folder, 'tabrika.cmd');
  });
  after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }));

  const byCmd = (line: string) =>
    spawnSync(
      system32(process.env, 'cmd.exe'),
      ['/d', '/s', '/c', `"${line}"`],
      spawnOptions({ encoding: 'utf8', windowsVerbatimArguments: true, timeout: 60_000 }),
    );
  const byPowerShell = (script: string) =>
    spawnSync(
      powershellExe(process.env),
      ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', script],
      spawnOptions({ encoding: 'utf8', timeout: 60_000 }),
    );
  const quoted = (path: string): string => `'${path.replaceAll("'", "''")}'`;

  it("gives Node's exit code to PowerShell, to cmd and to a batch file that calls it", () => {
    writeFileSync(command, text);
    for (const code of [0, 1, 7]) {
      const shell = byPowerShell(`& ${quoted(command)} ${code}; exit $LASTEXITCODE`);
      assert.equal(shell.status, code, `PowerShell: ${shell.stdout}${shell.stderr}`);
      // a program that starts it, as an agent does
      const program = byCmd(`"${command}" ${code}`);
      assert.equal(program.status, code, `cmd: ${program.stdout}${program.stderr}`);
      const caller = join(root, 'caller.cmd');
      writeFileSync(
        caller,
        `@echo off\r\ncall "${command}" ${code}\r\nif %ERRORLEVEL%==${code} exit /b 42\r\nexit /b 43\r\n`,
      );
      assert.equal(byCmd(`"${caller}"`).status, 42, `a batch file reads ${code}`);
    }
  });

  it('gives the arguments as they were typed, and says nothing of its own', () => {
    writeFileSync(command, text);
    const shell = byPowerShell(`& ${quoted(command)} 0 open 'https://example.com/a?b=1' 'two words' 'wow!'`);
    assert.deepEqual(JSON.parse(shell.stdout), ['open', 'https://example.com/a?b=1', 'two words', 'wow!']);
    assert.equal(shell.stdout.trim().split('\n').length, 1, shell.stdout);
    assert.equal(shell.stderr, '');
  });

  it('gives a ref and an address with an & as docs/use.md says to write them', () => {
    writeFileSync(command, text);
    const address = 'https://example.com/?a=1&b=2';
    const shell = byPowerShell(`& ${quoted(command)} 0 click '@e3' '"${address}"'`);
    assert.deepEqual(JSON.parse(shell.stdout), ['click', '@e3', address], shell.stderr);
    const program = byCmd(`"${command}" 0 click @e3 "${address}"`);
    assert.deepEqual(JSON.parse(program.stdout), ['click', '@e3', address], program.stderr);
  });

  it('is not read again after Node ran, when setup or uninstall rewrote it meanwhile', () => {
    writeFileSync(command, text);
    const { status, stdout, stderr } = byCmd(`"${command}" 7 rewrite "${command}"`);
    assert.equal(status, 7, stdout + stderr);
    assert.doesNotMatch(stdout + stderr, /read again|cannot be found/);
  });
});

describe('the check for an app Windows keeps apart', onWindows, () => {
  it("lets this runner's window go on, and leaves nothing behind in %LOCALAPPDATA%", () => {
    const local = join(homedir(), 'AppData', 'Local');
    // the real file calls, each written down once it worked: a probe that could not run would say no such app too
    const made: string[] = [];
    const real: string[] = [];
    const removed: string[] = [];
    const seen: PlaceFiles = {
      make: (folder) => {
        placeFiles.make(folder);
        made.push(folder);
      },
      real: (folder) => {
        const at = placeFiles.real(folder);
        real.push(at);
        return at;
      },
      remove: (folder) => {
        placeFiles.remove(folder);
        removed.push(folder);
      },
    };
    assert.equal(privateApp({ ...process.env, LOCALAPPDATA: local }, homedir(), seen), undefined);
    assert.equal(made.length, 1, 'it made its folder');
    assert.equal(dirname(made[0] ?? '').toLowerCase(), local.toLowerCase());
    assert.deepEqual(removed, made, 'and took it away');
    assert.deepEqual(
      real.map((at) => basename(at)),
      made.map((at) => basename(at)),
      'Windows said where it really is',
    );
    assert.deepEqual(
      readdirSync(local).filter((name) => name.startsWith('tabrika-check-')),
      [],
    );
  });
});
