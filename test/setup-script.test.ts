// Setup's script, scripts/setup.ts: its five steps, each run by the Node that runs it, in the code folder above it, with
// no pnpm; TypeScript's compiler taken from that folder's packages alone; how it ends when a step fails; and a stop it
// is told of, which goes on to the step at work. The program runs in a folder of the test's own, whose steps are
// stand-ins.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, describe, it } from 'node:test';
import { compilerProblem, type Running, refusal, type Step, setup } from '../scripts/setup.ts';
import { until } from './helpers.ts';

const ROOT = join(import.meta.dirname, '..');
const base = mkdtempSync(join(tmpdir(), 'tabrika-setup-script-'));
after(() => rmSync(base, { recursive: true, force: true }));
const posix = { skip: process.platform === 'win32' ? 'Windows has no signal to forward' : false };

/** The package of TypeScript's compiler for this computer, as its launcher looks it up. */
const COMPILER = `@typescript/typescript-${process.platform}-${process.arch}`;

/** Writes each file, its folders first. */
function put(root: string, files: Record<string, string>): void {
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
}

/** TypeScript's packages, as an install puts them in a `node_modules`: the launcher's and the compiler's. */
const typescript = (launcher = ''): Record<string, string> => ({
  'node_modules/typescript/package.json': '{ "name": "typescript", "type": "module" }\n',
  'node_modules/typescript/bin/tsc': launcher,
  [`node_modules/${COMPILER}/package.json`]: `{ "name": "${COMPILER}" }\n`,
});

/** A step that ended with `status` and was given no signal. */
const ended = (status: number | null): Running => ({
  done: Promise.resolve(status),
  signal: () => assert.fail('no signal reaches a step that ended'),
});

/** Signals setup as the system would, through the listeners it added (never the test runner's own). */
function signalling(): (signal: NodeJS.Signals) => void {
  const before = new Set(
    ['SIGTERM', 'SIGINT', 'SIGHUP'].flatMap((signal) => process.listeners(signal as NodeJS.Signals)),
  );
  return (signal) => {
    for (const listener of process.listeners(signal))
      if (!before.has(listener)) (listener as (signal: NodeJS.Signals) => void)(signal);
  };
}

/** Each step as the code folder names it. */
const named = (root: string, { script, args }: Step): string =>
  [script.slice(root.length + 1).replaceAll('\\', '/'), ...args].join(' ');

/** A stand-in for a step: it notes in `ran` its name, its arguments and whether this Node ran it; the one `fails` names
 * ends with 7, and the one `sleeps` names waits, noting its number in `pid` and a SIGTERM it gets in `ran`. */
const standIn = (step: string): string =>
  [
    "import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';",
    `const node = process.execPath === ${JSON.stringify(process.execPath)} ? 'this node' : process.execPath;`,
    `appendFileSync('ran', [${JSON.stringify(step)}, ...process.argv.slice(2), node].join(' ') + '\\n');`,
    `if (readFileSync('fails', 'utf8') === ${JSON.stringify(step)}) process.exit(7);`,
    `if (readFileSync('sleeps', 'utf8') === ${JSON.stringify(step)}) {`,
    "  process.on('SIGTERM', () => {",
    "    appendFileSync('ran', 'got SIGTERM\\n');",
    '    process.exit(143);',
    '  });',
    "  writeFileSync('pid', String(process.pid));",
    '  setTimeout(() => process.exit(0), 20_000);',
    '}',
  ].join('\n');

/** A code folder with the real script, TypeScript's packages and stand-ins for its steps. */
function codeFolder(name: string): { root: string; script: string; ran: () => string[] } {
  const root = join(base, name);
  put(root, {
    'package.json': '{ "name": "tabrika", "type": "module" }\n',
    ...typescript(standIn('tsc')),
    'scripts/build-id.ts': standIn('build-id'),
    'src/setup/main.ts': standIn('install'),
    fails: '',
    sleeps: '',
  });
  const script = join(root, 'scripts', 'setup.ts');
  cpSync(join(ROOT, 'scripts', 'setup.ts'), script);
  cpSync(join(ROOT, 'installer', 'src'), join(root, 'installer', 'src'), { recursive: true });
  return { root, script, ran: () => readFileSync(join(root, 'ran'), 'utf8').trimEnd().split('\n') };
}

/** No pnpm, nor anything else, on PATH. */
const bare = (): NodeJS.ProcessEnv => {
  const env: NodeJS.ProcessEnv = { ...process.env, PATH: join(base, 'nothing') };
  delete env.NODE_TEST_CONTEXT;
  return env;
};

describe("setup's script", () => {
  it('runs its five steps in order in the code folder, and gives the install its arguments', async () => {
    const root = join(base, 'code');
    const ran: string[] = [];
    const status = await setup(
      root,
      ['--keep-relay', '--port', '9340'],
      (step, folder) => {
        assert.equal(folder, root);
        ran.push(named(root, step));
        return ended(0);
      },
      () => undefined,
    );
    assert.equal(status, 0);
    assert.deepEqual(ran, [
      'scripts/build-id.ts',
      'node_modules/typescript/bin/tsc -p extension',
      'node_modules/typescript/bin/tsc -p extension/page',
      'scripts/build-id.ts --built',
      'src/setup/main.ts --keep-relay --port 9340',
    ]);
  });

  it("stops at the first step that fails: that step's status, or 1 when it has none", async () => {
    const root = join(base, 'code');
    for (const [failing, status, expected] of [
      [1, 3, 3],
      [3, null, 1],
    ] as const) {
      let steps = 0;
      const got = await setup(
        root,
        [],
        () => {
          steps += 1;
          return ended(steps === failing + 1 ? status : 0);
        },
        () => undefined,
      );
      assert.equal(got, expected, String(status));
      assert.equal(steps, failing + 1, 'no step after it ran');
    }
  });

  it('gives a stop signal to the step at work, and starts no step after one, whenever it comes', async () => {
    const root = join(base, 'code');
    // while the second step runs: it is told, and its status is setup's, or 1 when it ended well
    for (const [status, expected] of [
      [143, 143],
      [0, 1],
    ] as const) {
      const signalled: string[] = [];
      const signal = signalling();
      let steps = 0;
      const stoppedWith = await setup(
        root,
        [],
        () => {
          steps += 1;
          if (steps === 1) return ended(0);
          // the signal comes first, then the step ends
          setImmediate(() => signal('SIGTERM'));
          const done = new Promise<number>((resolve) => setImmediate(() => resolve(status)));
          return {
            done,
            signal: (given) => {
              signalled.push(given);
            },
          };
        },
        () => undefined,
      );
      assert.deepEqual([stoppedWith, steps, signalled], [expected, 2, ['SIGTERM']], String(status));
    }
    // as one step ends and before the next starts: no step is at work to be told, and the next never starts
    const listeners = process.listenerCount('SIGTERM');
    const signal = signalling();
    let steps = 0;
    const between = await setup(
      root,
      [],
      () => {
        steps += 1;
        signal('SIGHUP');
        return ended(0);
      },
      () => undefined,
    );
    assert.deepEqual([between, steps], [1, 1]);
    assert.equal(process.listenerCount('SIGTERM'), listeners, 'and setup leaves no handler behind');
  });

  it('runs no step when it is refused, and ends with the status that says why', async () => {
    let steps = 0;
    const counted = () => {
      steps += 1;
      return ended(0);
    };
    for (const status of [1, 3])
      assert.equal(await setup(join(base, 'code'), [], counted, () => ({ status, line: 'no' })), status);
    assert.equal(steps, 0);
  });

  it('stops first inside an app Windows keeps apart, and says where to run the install instead', () => {
    // its packages are not even looked at: what they look like there is not the truth
    const root = join(base, 'no-packages');
    const { status, line = '' } = refusal(root, 'Claude_pzs8sxrjxfjjc') ?? {};
    assert.equal(status, 3);
    assert.match(line, /Claude_pzs8sxrjxfjjc/);
    assert.match(line, /PowerShell from the Start menu/);
    assert.match(line, /--yes tabrika@\S+ install chrome/);
    assert.doesNotMatch(line, /TypeScript/);
    assert.equal(refusal(root, undefined)?.status, 1, 'and any other computer is asked about its packages');
    assert.equal(refusal(ROOT, undefined), undefined);
  });

  it("takes TypeScript's compiler from the folder's own packages, never from a folder above it", () => {
    // this checkout, as pnpm lays its packages out: each a link into node_modules/.pnpm
    assert.equal(compilerProblem(ROOT), undefined, 'this checkout');
    const inside = join(base, 'inside');
    put(inside, typescript());
    assert.equal(compilerProblem(inside), undefined);
    // the launcher's lookup goes on up, as far as C:\node_modules: a folder any account of a PC may write
    const outer = join(base, 'outer');
    const app = join(outer, 'app');
    put(outer, { [`node_modules/${COMPILER}/package.json`]: `{ "name": "${COMPILER}" }\n` });
    put(app, { 'node_modules/typescript/package.json': '{ "name": "typescript" }\n' });
    const above = compilerProblem(app) ?? '';
    assert.match(above, /is outside .*, in .*so it is not run/, 'only above it');
    assert.ok(above.includes(join('outer', 'node_modules', '@typescript')), 'names where it is');
    assert.doesNotMatch(above, /not found/);
    // a compiler that is nowhere is said as that, with the lines that put it back
    for (const missing of [
      compilerProblem(join(base, 'no-typescript')),
      compilerProblem(inside, process.platform, `${process.arch}-other`),
    ]) {
      assert.match(missing ?? '', /was not found in .*not installed whole/);
      assert.match(missing ?? '', /node_modules['"]\n.*--yes tabrika@\S+ install chrome$/);
      assert.doesNotMatch(missing ?? '', /outside/);
    }
  });

  it('runs as a program in the folder above it, whatever the current folder, with this Node and no pnpm', async () => {
    const { root, script, ran } = codeFolder('program');
    const env = bare();
    const run = (path: string) =>
      spawnSync(process.execPath, [path, '--keep-relay', '--port', '9340'], { cwd: base, env, encoding: 'utf8' });
    const done = run(script);
    assert.equal(done.status, 0, done.stderr);
    assert.deepEqual(ran(), [
      'build-id this node',
      'tsc -p extension this node',
      'tsc -p extension/page this node',
      'build-id --built this node',
      'install --keep-relay --port 9340 this node',
    ]);
    rmSync(join(root, 'ran'));
    writeFileSync(join(root, 'fails'), 'build-id');
    const failed = run(script);
    assert.equal(failed.status, 7, 'the status of the step that failed');
    assert.deepEqual(ran(), ['build-id this node']);
    rmSync(join(root, 'ran'));
    rmSync(join(root, 'node_modules', '@typescript'), { recursive: true });
    const refused = run(script);
    assert.equal(refused.status, 1);
    assert.match(refused.stderr, /TypeScript's compiler for this computer .*was not found in .*program/);
    assert.ok(!existsSync(join(root, 'ran')), 'no step ran');
    if (process.platform === 'win32') return; // a link needs an administrator there
    put(root, { ...typescript(standIn('tsc')), fails: '' });
    const link = join(base, 'setup-link.ts');
    symlinkSync(script, link);
    assert.equal(run(link).status, 0, 'a link to it runs the folder it is in');
    assert.equal(ran().length, 5);
  });

  it('stops the step at work when it is told to stop, and runs no other', posix, async () => {
    const { root, script, ran } = codeFolder('stopped');
    writeFileSync(join(root, 'sleeps'), 'tsc');
    const program = spawn(process.execPath, [script], { cwd: base, env: bare(), stdio: 'ignore' });
    const exited = once(program, 'exit') as Promise<[number | null, NodeJS.Signals | null]>;
    const pid = (): number | undefined => {
      const text = existsSync(join(root, 'pid')) ? readFileSync(join(root, 'pid'), 'utf8') : '';
      return /^\d+$/.test(text) ? Number(text) : undefined;
    };
    const step = await until(pid, 'the compile to be at work', 10_000);
    program.kill('SIGTERM');
    const [status] = await exited;
    assert.equal(status, 143, "the step's own status");
    assert.deepEqual(ran(), ['build-id this node', 'tsc -p extension this node', 'got SIGTERM']);
    await until(() => {
      try {
        process.kill(step, 0);
        return undefined;
      } catch {
        return true; // gone
      }
    }, 'the step to be gone');
  });
});
