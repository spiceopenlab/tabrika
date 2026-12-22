// Records agent-browser's own text for each case of test/driver/cases.ts into test/driver/golden/<case>.txt, which
// the tests of Tabrika's own driver compare their runs with. It starts the tests' rig (a headless Chrome on a
// temporary profile behind the relay, and the fixture pages), runs the agent-browser on PATH (0.45, or AGENT_BROWSER
// naming another) against it with `--cdp`, each case under an agent name of its own, and closes each session at its
// end. Its sessions live in a namespace of their own, with an empty config file, so none of this computer's own
// agent-browser settings or sessions is read or touched.
//
//   node scripts/driver-golden.ts [case…]
import { execFile } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CASES, type Case } from '../test/driver/cases.ts';
import { filled, type Places, type Printed, placed, placeFiles, writeGolden } from '../test/driver/golden.ts';
import { Rig } from '../test/driver/rig.ts';
import { freePort, TOKEN } from '../test/helpers.ts';

const PROGRAM = process.env.AGENT_BROWSER || 'agent-browser';
const NAMESPACE = 'tabrika-golden';

const folder = mkdtempSync(join(tmpdir(), 'tabrika-golden-'));
writeFileSync(join(folder, 'config.json'), '{}\n');
const ENV: NodeJS.ProcessEnv = {
  ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('AGENT_BROWSER'))),
  NO_COLOR: '1',
  AGENT_BROWSER_CONFIG: join(folder, 'config.json'),
  AGENT_BROWSER_NAMESPACE: NAMESPACE,
  AGENT_BROWSER_CDP_HEADERS: JSON.stringify({ authorization: `Bearer ${TOKEN}` }),
};

/** agent-browser with these arguments; never synchronous, as the relay it talks to runs in this process. */
function agentBrowser(args: string[], stdin = ''): Promise<Omit<Printed, 'args'>> {
  return new Promise((resolve) => {
    const child = execFile(
      PROGRAM,
      args,
      { env: ENV, cwd: folder, encoding: 'utf8', timeout: 60_000 },
      (error, stdout, stderr) => {
        const status = error === null ? 0 : typeof error.code === 'number' ? error.code : -1;
        resolve({ stdout, stderr: error !== null && status === -1 ? `${stderr}${error.message}\n` : stderr, status });
      },
    );
    // a command that reads no stdin may have ended before it is written
    child.stdin?.on('error', () => {});
    child.stdin?.end(stdin);
  });
}

async function record(rig: Rig, each: Case): Promise<Printed[]> {
  const agent = `gold-${each.name}`;
  const relay = each.noRelay === true ? await freePort() : rig.config.port;
  const places: Places = { origin: rig.fixtures.url(''), relay, agent, cwd: folder };
  placeFiles(folder, each.files);
  const url = `ws://127.0.0.1:${relay}/devtools/browser/${agent}`;
  rig.extension.localAnswer = each.allow === 'wait' ? undefined : (each.allow ?? true);
  const printed: Printed[] = [];
  try {
    // as Tabrika's CLI starts every session (src/cli/main.ts, `begin`): the agent's tab kept live, unrecorded
    await agentBrowser(['--session', agent, '--cdp', url, 'tab', 'keep', 'live']);
    for (const step of each.steps) {
      if ('sleep' in step) await new Promise((done) => setTimeout(done, step.sleep));
      else if ('restart' in step) await rig.restartRelay();
      else {
        const [stdin] = filled([step.stdin ?? ''], places);
        const running = agentBrowser(['--session', agent, '--cdp', url, ...filled(step.run, places)], stdin);
        if (step.restartAfterMs !== undefined) {
          await new Promise((done) => setTimeout(done, step.restartAfterMs));
          await rig.restartRelay();
        }
        const ran = await running;
        printed.push({
          args: step.run,
          ...(step.stdin === undefined ? {} : { stdin: step.stdin }),
          stdout: placed(ran.stdout, places),
          stderr: placed(ran.stderr, places),
          status: ran.status,
        });
      }
    }
  } finally {
    await agentBrowser(['--session', agent, 'close']);
    rig.extension.answerLocal(true);
  }
  return printed;
}

const version = await agentBrowser(['--version']);
if (!/^agent-browser 0\.45\./.test(version.stdout)) {
  console.error(`driver-golden: the goldens are agent-browser 0.45's; ${PROGRAM} says ${version.stdout.trim()}`);
  process.exit(2);
}
const wanted = process.argv.slice(2);
const cases = wanted.length === 0 ? CASES : CASES.filter(({ name }) => wanted.includes(name));
const rig = await Rig.start({ relay: { localHoldMs: 300, localAskMs: 60_000 } });
try {
  for (const each of cases) {
    const printed = await record(rig, each);
    writeGolden(each.name, printed);
    console.log(`${each.name}: ${printed.length} command(s)`);
  }
} finally {
  const left = await agentBrowser(['session', 'list']);
  if (!/No active sessions/.test(left.stdout)) console.error(`driver-golden: sessions left open:\n${left.stdout}`);
  await rig.stop();
  rmSync(folder, { recursive: true, force: true });
}
