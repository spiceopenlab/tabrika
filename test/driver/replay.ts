// A case of cases.ts run on Tabrika's own driver as scripts/driver-golden.ts runs agent-browser for its golden: one
// session under an agent name of the case's, `--cdp` to the rig's relay with the token in a header, begun as the CLI
// begins a session (`tab keep live`, unrecorded) and ended at the case's end.
import { OwnDriver } from '../../src/driver/client.ts';
import { freePort, TOKEN } from '../helpers.ts';
import type { Case } from './cases.ts';
import { filled, type Places, type Printed, placed, placeFiles } from './golden.ts';
import type { Rig } from './rig.ts';

const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));

export async function replay(rig: Rig, each: Case): Promise<Printed[]> {
  const agent = `own-${each.name}`;
  const relay = each.noRelay === true ? await freePort() : rig.config.port;
  const places: Places = { origin: rig.fixtures.url(''), relay, agent, cwd: rig.home };
  placeFiles(rig.home, each.files);
  const options = {
    agent,
    cdpUrl: `ws://127.0.0.1:${relay}/devtools/browser/${agent}`,
    headers: { authorization: `Bearer ${TOKEN}` },
    home: rig.home,
    cwd: () => rig.home,
  };
  const driver = new OwnDriver(options);
  rig.extension.localAnswer = each.allow === 'wait' ? undefined : (each.allow ?? true);
  const printed: Printed[] = [];
  try {
    await driver.begin();
    for (const step of each.steps) {
      if ('sleep' in step) await sleep(step.sleep);
      else if ('restart' in step) await rig.restartRelay();
      else {
        const [stdin = ''] = filled([step.stdin ?? ''], places);
        // a caller reads its stdin once: a command given one is a caller of its own, on the same session
        const caller = step.stdin === undefined ? driver : new OwnDriver({ ...options, stdin: async () => stdin });
        const running = caller.run(filled(step.run, places));
        if (step.restartAfterMs !== undefined) {
          await sleep(step.restartAfterMs);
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
    await driver.end();
    rig.extension.answerLocal(true);
    rig.extension.localAnswer = true;
  }
  return printed;
}
