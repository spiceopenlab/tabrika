// The goldens: what agent-browser 0.45 printed for each case of test/driver/cases.ts, run on the rig's Chrome behind
// the relay (scripts/driver-golden.ts records them), and what the driver's tests compare their own runs with. One file
// per case, `test/driver/golden/<case>.txt`: for each command its arguments, then each line it printed on stdout (`> `)
// and on stderr (`! `), then its exit code (`= `). The fixtures' address, the relay's port and the agent's name change
// at every run, so they are written as `{origin}` (or `{host}`, without `http://`), `{relay}` and `{agent}`.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export const GOLDEN = join(import.meta.dirname, 'golden');

/** One command of a case and what it printed. */
export interface Printed {
  args: string[];
  stdout: string;
  stderr: string;
  status: number;
}

/** What stands for each part of a run that differs from run to run. */
export interface Places {
  /** The fixtures' `http://127.0.0.1:<port>`. */
  origin: string;
  relay: number;
  agent: string;
}

/** The fixtures' host and port, as a bare address gives it: `127.0.0.1:<port>`. */
const hostOf = (origin: string): string => origin.replace(/^http:\/\//, '');

/** A run's text with its places written as `{origin}`, `{relay}` and `{agent}`. agent-browser's notes of its own
 * daemon (`[agent-browser] launched browser`) are left out: the driver has no daemon to tell of. */
export function placed(text: string, { origin, relay, agent }: Places): string {
  return text
    .split(origin)
    .join('{origin}')
    .split(hostOf(origin))
    .join('{host}')
    .replace(/^\[agent-browser\] .*\n?/gm, '')
    .replace(new RegExp(`\\b127\\.0\\.0\\.1:${relay}\\b`, 'g'), '127.0.0.1:{relay}')
    .replace(new RegExp(`(?<![\\w-])${agent.replace(/[-]/g, '\\-')}(?![\\w-])`, 'g'), '{agent}');
}

/** A case's arguments with their places filled in. */
export function filled(args: readonly string[], { origin, relay, agent }: Places): string[] {
  return args.map((arg) =>
    arg
      .replaceAll('{origin}', origin)
      .replaceAll('{host}', hostOf(origin))
      .replaceAll('{relay}', String(relay))
      .replaceAll('{agent}', agent),
  );
}

const lines = (text: string, mark: string): string[] =>
  text === ''
    ? []
    : text
        .replace(/\n$/, '')
        .split('\n')
        .map((line) => `${mark}${line}`);

/** The text of a golden file. */
export function render(printed: readonly Printed[]): string {
  return `${printed
    .flatMap(({ args, stdout, stderr, status }) => [
      `$ ${JSON.stringify(args)}`,
      ...lines(stdout, '> '),
      ...lines(stderr, '! '),
      `= ${status}`,
    ])
    .join('\n')}\n`;
}

/** A golden file read back; undefined when the case has none yet. */
export function readGolden(name: string): Printed[] | undefined {
  const path = join(GOLDEN, `${name}.txt`);
  if (!existsSync(path)) return undefined;
  const printed: Printed[] = [];
  let current: { args: string[]; out: string[]; err: string[] } | undefined;
  for (const line of readFileSync(path, 'utf8').replace(/\n$/, '').split('\n')) {
    if (line.startsWith('$ ')) current = { args: JSON.parse(line.slice(2)) as string[], out: [], err: [] };
    else if (current === undefined) throw new Error(`${path}: a line before the first command`);
    else if (line.startsWith('> ')) current.out.push(line.slice(2));
    else if (line.startsWith('! ')) current.err.push(line.slice(2));
    else if (line.startsWith('= ')) {
      const text = (each: string[]) => (each.length === 0 ? '' : `${each.join('\n')}\n`);
      printed.push({
        args: current.args,
        stdout: text(current.out),
        stderr: text(current.err),
        status: Number(line.slice(2)),
      });
      current = undefined;
    } else throw new Error(`${path}: a line that is no part of a golden: ${line}`);
  }
  return printed;
}

export function writeGolden(name: string, printed: readonly Printed[]): void {
  writeFileSync(join(GOLDEN, `${name}.txt`), render(printed));
}
