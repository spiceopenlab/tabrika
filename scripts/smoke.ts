// The smoke test a person runs against a connected browser, before a release goes public or after a change of the
// extension: `pnpm smoke chrome` (or brave, edge). It serves a small page on 127.0.0.1, then drives it as an agent with
// this folder's CLI: open, read, click, type, phone format, screenshot, done. Each step passes or says why, and the app at
// the front of the Mac must be the same before and after: agents never take the person's screen. Windows has no such
// read here, so there the person watches the screen instead.
import { execFile, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { spawnOptions } from '../src/platform/command.ts';
import { systemOf } from '../src/platform/system.ts';

const windows = systemOf() === 'win32';
const browser = process.argv[2] ?? 'chrome';
const cli = join(import.meta.dirname, '../src/cli/main.ts');
const env = { ...process.env, TABRIKA_BROWSER: browser, TABRIKA_AGENT: `smoke-${process.pid}`, TABRIKA_TABS: '' };

const PAGE = `<!doctype html><html><head><meta name="viewport" content="width=device-width"><title>Tabrika smoke</title></head><body>
<h1>Tabrika smoke</h1><input id="name" aria-label="Name"><button id="go" onclick="document.title='clicked'">Go</button>
</body></html>`;

const run = promisify(execFile);

/** Runs one tabrika command as the smoke agent: its output, or a thrown error with its message. It never blocks this
 * process, which serves the page the browser loads. */
async function tabrika(...args: string[]): Promise<string> {
  try {
    const { stdout } = await run(process.execPath, [cli, ...args], {
      env,
      encoding: 'utf8',
      timeout: 60_000,
      windowsHide: true,
    });
    return stdout.trim();
  } catch (error) {
    const { stderr, stdout, code, signal } = error as {
      stderr?: string;
      stdout?: string;
      code?: unknown;
      signal?: unknown;
    };
    throw new Error((stderr || stdout || `exit ${String(code ?? signal)}`).trim());
  }
}

/** The app at the front of the Mac; nothing on Windows, where the step is skipped. */
function frontApp(): string {
  if (windows) return '';
  const script = 'tell application "System Events" to get name of first application process whose frontmost is true';
  return spawnSync('osascript', ['-e', script], spawnOptions({ encoding: 'utf8' })).stdout.trim();
}

const server = createServer((_, response) => response.writeHead(200, { 'content-type': 'text/html' }).end(PAGE));
await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
const shots = mkdtempSync(join(tmpdir(), 'tabrika-smoke-'));
const front = frontApp();
let failed = 0;

async function step(name: string, check: () => Promise<string | undefined> | string | undefined): Promise<void> {
  let why: string | undefined;
  try {
    why = await check();
  } catch (error) {
    why = (error as Error).message.split('\n')[0];
  }
  if (why !== undefined) failed += 1;
  console.log(`${why === undefined ? 'pass' : 'FAIL'}  ${name}${why === undefined ? '' : `: ${why}`}`);
}

const expect = (actual: string, wanted: string) => (actual === wanted ? undefined : `got ${JSON.stringify(actual)}`);

console.log(`Tabrika smoke test in ${browser}, on ${url}`);
await step('open the page in a background tab', async () => {
  await tabrika('open', url);
  return expect(await tabrika('get', 'title'), 'Tabrika smoke');
});
await step('read the page', async () =>
  (await tabrika('snapshot', '-i')).includes('Go') ? undefined : 'no "Go" button in the snapshot',
);
await step('click a button', async () => {
  await tabrika('click', '#go');
  return expect(await tabrika('get', 'title'), 'clicked');
});
await step('type into a field', async () => {
  await tabrika('fill', '#name', 'Ada');
  return expect(await tabrika('get', 'value', '#name'), 'Ada');
});
await step('take the phone format', async () => {
  await tabrika('set', 'device', 'iPhone 15');
  // eval prints the value as JSON: a string comes in quotes
  return expect(JSON.parse(await tabrika('eval', 'innerWidth + "," + navigator.maxTouchPoints')) as string, '393,5');
});
await step('take a screenshot', async () => {
  const file = join(shots, 'smoke.png');
  await tabrika('screenshot', file);
  return statSync(file).size > 1000 ? undefined : 'the screenshot is empty';
});
await step('work on a blank page its tab goes to, as powerless as a new tab', async () => {
  await tabrika('navigate', 'about:blank');
  return expect(JSON.parse(await tabrika('eval', 'location.href + "," + self.origin')) as string, 'about:blank,null');
});
await step('close its tabs', async () => {
  await tabrika('done');
  return undefined;
});
if (windows)
  console.log('skip  leave the front app as it was: Windows has no front-app read here, so watch the screen');
else await step('leave the front app as it was', () => expect(frontApp(), front));

rmSync(shots, { recursive: true, force: true });
server.close();
console.log(failed === 0 ? 'smoke test passed' : `smoke test failed: ${failed} step(s)`);
process.exitCode = failed === 0 ? 0 : 1;
