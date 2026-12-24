// The steps of a remote pairing, on the agent's own computer. While `tabrika pair <agent> --remote` runs
// (src/cli/tunnel.ts) it keeps `<token file>.steps`: where the pairing is, and only what that step needs (the link
// until it is opened, the code until it is answered, the browser's fingerprint until it is trusted). The file is the
// person's alone, replaced whole at each step and at least every 10 seconds, so one that grows old says that the
// pairing stopped. It stays after an end, with the reason. `tabrika pair next` waits for a step and says it with the
// next command; it trusts nothing. `tabrika pair typed` is the person's word that they typed the code: it alone trusts
// the pairing's browser. Both end the steps of a pairing that stopped, so that no link or code stays in a file. Neither
// needs Tabrika's folder, a relay or a browser.
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, rmSync } from 'node:fs';
import { dirname } from 'node:path';
import { powershellQuoted, shellQuoted } from '../../installer/src/checks.ts';
import { type System, systemOf } from '../platform/system.ts';
import { codeOf, held, patiently, writeWhole } from '../relay/whole-file.ts';
import { trust } from './keys.ts';
import { holdsPairing, isRemote, type RemoteTokenFile, readTokenFile, runWith } from './pair.ts';
import { othersWhoCanRead, writeSecretFile } from './windows.ts';

/** Where a remote pairing's steps are, beside its token file. */
export const stepsFileOf = (tokenFile: string): string => `${tokenFile}.steps`;

/** Where `tabrika pair --remote --token-file <p>` writes the code (or the number) alone while the person types it:
 * `<p>.check`. */
export const checkFileOf = (tokenFile: string): string => `${tokenFile}.check`;

/** A step, with what it needs and nothing else. */
export type StepNow =
  /** The link waits for the person; with none, they opened it and click Allow with no code. */
  | { step: 'link'; link?: string }
  /** The person types this code or, with a browser older than 0.12.0, compares this number. */
  | { step: 'code'; code: string; number?: true }
  /** They allowed it, and their word on the code is missing; no `browser`: one older than 0.12.0, with no key. */
  | { step: 'paired'; browser?: string }
  /** The agent may use it: on the person's word (`typed`), or because no code was asked. */
  | { step: 'ready'; typed?: true }
  | { step: 'ended'; why: string };

/** The steps file: the pairing it is of, its step, and when it was written. */
export type Steps = { v: 1; pairing: string; at: string } & StepNow;

type StepName = StepNow['step'];
const ORDER: readonly StepName[] = ['link', 'code', 'paired', 'ready', 'ended'];

/** How often a running pairing writes its step again: under 10 s, with room for a timer that comes late. */
export const STEPS_BEAT_MS = 8000;
/** How old a waiting step may be before the pairing counts as stopped. */
export const STEPS_STALE_MS = 30_000;
/** The longest file read: a link that names 20 sites is far shorter. */
const STEPS_BYTES = 64 * 1024;
const WHY_LENGTH = 400;

// ---------------------------------------------------------------------------------------------------------------------
// The file

/** Writes the file whole: a new one, the person's alone, renamed over the old one (never through a link there). */
function writeSteps(tokenFile: string, steps: Steps, system: System): void {
  const path = stepsFileOf(tokenFile);
  const text = `${JSON.stringify(steps)}\n`;
  if (system !== 'win32') writeWhole(path, text);
  // `pair next` may be reading the one there: Windows replaces it once it lets go
  else patiently(() => writeSecretFile(path, text, { system, replace: true }));
}

/** A step's own fields, each checked, and nothing else; undefined when one is not what it must be. */
function stepIn({ step, link, code, number, browser, typed, why }: Record<string, unknown>): StepNow | undefined {
  switch (step) {
    case 'link':
      if (link === undefined) return { step };
      return typeof link === 'string' && /^https:\/\/[^\s\p{Cc}]+$/u.test(link) ? { step, link } : undefined;
    case 'code':
      if (typeof code !== 'string' || !/^\d{3} \d{3}$/.test(code)) return undefined;
      return number === true ? { step, code, number } : { step, code };
    case 'paired':
      if (browser === undefined) return { step };
      return typeof browser === 'string' && /^[A-Za-z0-9_-]{43}$/.test(browser) ? { step, browser } : undefined;
    case 'ready':
      return typed === true ? { step, typed } : { step };
    case 'ended':
      return typeof why === 'string' ? { step, why: plainWhy(why) } : undefined;
    default:
      return undefined;
  }
}

/** The steps a file's text holds, or undefined when it is not one of this form. */
function stepsIn(text: string): Steps | undefined {
  let kept: unknown;
  try {
    kept = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (typeof kept !== 'object' || kept === null) return undefined;
  const { v, pairing, at, ...rest } = kept as Record<string, unknown>;
  if (v !== 1 || typeof pairing !== 'string' || !/^[A-Za-z0-9_-]{22}$/.test(pairing)) return undefined;
  if (typeof at !== 'string' || Number.isNaN(Date.parse(at))) return undefined;
  const step = stepIn(rest);
  return step === undefined ? undefined : { v, pairing, at, ...step };
}

/** A reason as one short line: no control character, and neither the command's name before it nor a full stop after. */
const plainWhy = (why: string): string =>
  why
    .replace(/\p{Cc}+/gu, ' ')
    .replace(/^tabrika: /, '')
    .replace(/\.$/, '')
    .slice(0, WHY_LENGTH);

const NOT_STEPS = "is not a pairing's steps";
const refused = (path: string, why: string): Error => new Error(`tabrika: ${path} ${why}: nothing was read from it`);

/** The text of a file beside a token file; undefined when there is none. Read only from a plain file that is the
 * person's alone, never through a link: anything else throws the line that says so, with nothing of what it holds. */
function textAlone(path: string, system: System): string | undefined {
  const alone = 'is not yours alone, others can read or change it';
  const windows = system === 'win32';
  const there = lstatSync(path, { throwIfNoEntry: false });
  if (there === undefined) return undefined;
  if (!there.isFile()) throw refused(path, 'is not a plain file');
  // Windows: its list, read before the file is opened, as an open one cannot be replaced
  const others = windows ? othersWhoCanRead(path) : undefined;
  if (others !== undefined) throw refused(path, `${alone} (${others})`);
  let file: number;
  try {
    // never through a link put there meanwhile: from here on, what was opened is what is checked and read
    file = openSync(path, constants.O_RDONLY | (windows ? 0 : constants.O_NOFOLLOW | constants.O_NONBLOCK));
  } catch (error) {
    // replaced right now, on Windows: there again a moment later
    if (codeOf(error) === 'ENOENT' || (windows && held(codeOf(error)))) return undefined;
    throw refused(path, `cannot be opened (${codeOf(error)})`);
  }
  try {
    const stat = fstatSync(file);
    if (!stat.isFile()) throw refused(path, 'is not a plain file');
    const own = process.getuid?.();
    if (!windows && ((stat.mode & 0o077) !== 0 || stat.uid !== own)) throw refused(path, alone);
    if (stat.size > STEPS_BYTES) throw refused(path, NOT_STEPS);
    return readFileSync(file, 'utf8');
  } finally {
    closeSync(file);
  }
}

/** The steps beside a token file (`textAlone`); undefined when there are none. */
export function readSteps(tokenFile: string, system: System = systemOf()): Steps | undefined {
  const path = stepsFileOf(tokenFile);
  const text = textAlone(path, system);
  if (text === undefined) return undefined;
  const steps = stepsIn(text);
  if (steps === undefined) throw refused(path, NOT_STEPS);
  return steps;
}

/** Removes the steps an earlier pairing left at a path where no token file is, so that nobody reads its end as the end
 * of the one that starts now. */
export function dropSteps(tokenFile: string): void {
  try {
    rmSync(stepsFileOf(tokenFile), { force: true });
  } catch {
    // not a file: the first step says that it cannot be written
  }
}

/** Whether a step waits for the person: it holds the link or the code, and grows old when the pairing stops. */
const waits = (step: StepNow | undefined): boolean => step?.step === 'link' || step?.step === 'code';

/** Whether a pairing may write its steps beside this token file: while the file names it or, once the file is gone,
 * while the steps there are its own. Never where another pairing holds the path. */
function mayWrite(tokenFile: string, pairing: string, system: System): boolean {
  if (holdsPairing(tokenFile, pairing)) return true;
  if (lstatSync(tokenFile, { throwIfNoEntry: false }) !== undefined) return false;
  return readSteps(tokenFile, system)?.pairing === pairing;
}

/** Removes a pairing's steps while they hold its link or its code, once the step after it cannot be written: neither
 * stays when it is over. */
function dropWaiting(tokenFile: string, pairing: string, system: System): void {
  try {
    const kept = readSteps(tokenFile, system);
    if (kept?.pairing !== pairing || !waits(kept) || !mayWrite(tokenFile, pairing, system)) return;
    patiently(() => rmSync(stepsFileOf(tokenFile), { force: true }));
  } catch {
    // not this pairing's to read, or not to be removed: that it could not be written is said already
  }
}

const cannotWrite = (tokenFile: string, error: unknown): string =>
  `tabrika: cannot write ${stepsFileOf(tokenFile)}: ${(error as Error).message}`;

/** How often a last step is written again when its write fails, and how long it waits between two tries. */
const LAST_TRIES = 5;
const LAST_WAIT_MS = 200;

/** A running pairing's own steps file. */
export interface RunSteps {
  /** The pairing is at this step now: false when the file does not say so. The first write is made before anything
   * else runs. */
  to(step: StepNow): Promise<boolean>;
  /** Writes a waiting step again, as only a pairing that still runs does: over an end too, when `pair next` took a run
   * that only slept for one that stopped. */
  beat(): void;
}

/** The steps of one pairing run, written beside its token file while that file names this pairing: never over another
 * pairing's. An end is the last step. A write that fails never stops the pairing. A step that waits is written again at
 * the next beat; one that no beat writes again (`paired`, `ready`, `ended`) is tried a few times at once, and when it
 * still fails the link or the code before it is removed. */
export function stepsOf(
  tokenFile: string,
  pairing: string,
  io: { now: () => number; sleep: (ms: number) => Promise<void>; err: (line: string) => void; system?: System },
): RunSteps {
  const system = io.system ?? systemOf();
  let last: StepNow | undefined;
  let said = false;
  /** Whether the file says this step now; throws when it could not be written. */
  const write = (step: StepNow): boolean => {
    // with no token file any more, an end alone still takes the place of the link or the code
    const mine = step.step === 'ended' ? mayWrite(tokenFile, pairing, system) : holdsPairing(tokenFile, pairing);
    if (mine) writeSteps(tokenFile, { v: 1, pairing, at: new Date(io.now()).toISOString(), ...step }, system);
    return mine;
  };
  const failed = (error: unknown): void => {
    if (!said) io.err(cannotWrite(tokenFile, error));
    said = true;
  };
  return {
    to: async (step) => {
      if (last?.step === 'ended') return false;
      const now: StepNow = step.step === 'ended' ? { step: 'ended', why: plainWhy(step.why) } : step;
      last = now;
      for (let tries = 1; ; tries++) {
        try {
          return write(now);
        } catch (error) {
          if (waits(now) || tries === LAST_TRIES) {
            failed(error);
            if (!waits(now)) dropWaiting(tokenFile, pairing, system);
            return false;
          }
        }
        await io.sleep(LAST_WAIT_MS);
        // the pairing went on meanwhile, to its end: that step writes itself
        if (last !== now) return false;
      }
    },
    beat: () => {
      if (last === undefined || !waits(last)) return;
      try {
        write(last);
      } catch (error) {
        failed(error);
      }
    },
  };
}

// ---------------------------------------------------------------------------------------------------------------------
// tabrika pair next, tabrika pair typed

/** What the two commands use of the computer: the clock and the wait are the tests' own there. */
export interface PairStepIo {
  /** Tabrika's folder, where a key signer's browsers' list is. */
  home: string;
  sleep: (ms: number) => Promise<void>;
  now: () => number;
  out: (line: string) => void;
  err: (line: string) => void;
  system?: System;
}

export const NEXT_USAGE = 'usage: tabrika pair next --token-file <path> [--after <link|code|paired>] [--json]';
export const TYPED_USAGE = 'usage: tabrika pair typed --token-file <path>';

/** What `pair next` says when nothing came: on stdout with exit 7, as an agent reads another status as a failure. */
export const NOTHING_YET = 'nothing yet: run the same command again';

/** How long `pair next` waits: with its own start it ends within 90 seconds, as an agent's program may stop a longer
 * command. */
const NEXT_WAIT_MS = 85_000;
const READ_EVERY_MS = 500;
/** How long it waits for the files of a pairing that is being started: the meeting point may take 15 s to answer. */
const START_MS = 20_000;

/** The exit statuses of the two commands, besides 0 and the 2 of a file or an option to fix. */
const NOT_NOW = 1;
const ENDED = 3;
const NOTHING = 7;

/** A line that runs Tabrika with the token file, for this computer's terminal. */
function line(system: System, before: string, tokenFile: string, rest = ''): string {
  const windows = system === 'win32';
  const path = windows ? powershellQuoted(tokenFile) : shellQuoted(tokenFile);
  return `${windows ? 'tabrika.cmd' : 'tabrika'} ${before}--token-file ${path}${rest}`;
}

/** The line that records the person's word. */
export const typedLine = (tokenFile: string, system: System = systemOf()): string =>
  line(system, 'pair typed ', tokenFile);

/** The options of the two commands, or undefined when one is not theirs. */
function stepArgs(
  args: readonly string[],
  command: string | undefined,
): { tokenFile?: string; after?: StepName; json?: true } | undefined {
  const found: { tokenFile?: string; after?: StepName; json?: true } = {};
  for (let at = 0; at < args.length; at++) {
    const arg = args[at];
    const value = args[at + 1];
    if (arg === '--token-file' && value !== undefined && value !== '' && !value.startsWith('--')) {
      found.tokenFile = value;
      at++;
    } else if (arg === '--after' && command === 'next') {
      const after = ORDER.find((step) => step === value);
      if (after === undefined) return undefined;
      found.after = after;
      at++;
    } else if (arg === '--json' && command === 'next') found.json = true;
    else return undefined;
  }
  return found;
}

/** `tabrika pair next` and `tabrika pair typed` (`args` from that word on): the exit status. `given` is the token file
 * of `--token-file` before the command or of TABRIKA_TOKEN_FILE, taken when the command names none. */
export async function pairStepCommand(args: readonly string[], io: PairStepIo, given?: string): Promise<number> {
  const [command, ...rest] = args;
  const options = stepArgs(rest, command);
  const tokenFile = options?.tokenFile ?? given;
  if (options === undefined || tokenFile === undefined) {
    io.err(command === 'next' ? NEXT_USAGE : TYPED_USAGE);
    return 2;
  }
  try {
    if (command === 'next') return await next(tokenFile, options.after, options.json === true, io);
    return await typed(tokenFile, io);
  } catch (error) {
    // a file that is not to be read, or a list that could not be written: its own line says which
    io.err((error as Error).message);
    return 2;
  }
}

/** A pairing as its two files show it; or, in `wait`, what is missing: they may be on their way. */
type Look = { steps: Steps; token: RemoteTokenFile | undefined } | { wait: string };

/** Reads a pairing's steps, taken only when the token file names the same pairing; an end is taken with no token file
 * too. Throws the line that says why a file is refused. */
function look(tokenFile: string, now: number, system: System): Look {
  const path = stepsFileOf(tokenFile);
  const steps = readSteps(tokenFile, system);
  if (lstatSync(tokenFile, { throwIfNoEntry: false }) === undefined) {
    if (steps !== undefined && (steps.step === 'ended' || stopped(steps, now))) return { steps, token: undefined };
    if (steps !== undefined) {
      return { wait: `tabrika: there is no token file at ${tokenFile} any more: ask for a new pairing` };
    }
    return {
      wait: `tabrika: no pairing with --remote is being made at ${tokenFile}: start \`tabrika pair\` in the background with that --token-file first; if you did, what it printed says why it ended`,
    };
  }
  let token: ReturnType<typeof readTokenFile>;
  try {
    token = readTokenFile(tokenFile, system);
  } catch (error) {
    return { wait: (error as Error).message }; // it may be half written
  }
  if (!isRemote(token)) {
    throw new Error(`tabrika: ${tokenFile} pairs with this computer's own Tabrika: it has no steps, use it as it is`);
  }
  if (steps === undefined) {
    return { wait: `tabrika: ${path} is not there: what \`tabrika pair\` printed says where this pairing is` };
  }
  if (steps.pairing !== token.pairing) {
    return { wait: `tabrika: ${path} is another pairing's than ${tokenFile}: nothing was read from it` };
  }
  return { steps, token };
}

/** Whether a pairing's command stopped without a word: its link or code still waits in a file nobody writes any more. */
const stopped = (steps: Steps, now: number): boolean => waits(steps) && now - Date.parse(steps.at) > STEPS_STALE_MS;

const STOPPED =
  'its command stopped, as it wrote nothing for 30 seconds (this computer slept or restarted, or the command was killed). Stop that `tabrika pair` command if it still runs';

/** Ends the steps a run left when it stopped without a word, and removes its `.check`, so that its link and its code
 * stay in neither. Read again right before: undefined, with nothing changed, when they are another run's now, or this
 * run wrote since and so runs after all. */
function endStopped(tokenFile: string, left: Steps, io: PairStepIo, system: System): Steps | undefined {
  const { pairing } = left;
  const now = readSteps(tokenFile, system);
  if (now?.pairing !== pairing || now.at !== left.at || !mayWrite(tokenFile, pairing, system)) return undefined;
  const ended: Steps = { v: 1, pairing, at: new Date(io.now()).toISOString(), step: 'ended', why: STOPPED };
  try {
    writeSteps(tokenFile, ended, system);
  } catch (error) {
    io.err(cannotWrite(tokenFile, error));
    dropWaiting(tokenFile, pairing, system);
  }
  if (now.step === 'code') dropCheck(tokenFile, now.code, system);
  return ended;
}

/** Removes the `.check` a stopped run left. The file names no pairing: it is that run's when it holds the code of its
 * steps, and any other stays. */
function dropCheck(tokenFile: string, code: string, system: System): void {
  const path = checkFileOf(tokenFile);
  try {
    if (textAlone(path, system) === `${code}\n`) rmSync(path, { force: true });
  } catch {
    // not a file to read, or to remove
  }
}

/** What the two commands go by: `look`, with a pairing that stopped without a word ended first. */
function lookNow(tokenFile: string, io: PairStepIo, system: System): Look {
  const found = look(tokenFile, io.now(), system);
  if ('wait' in found || !stopped(found.steps, io.now())) return found;
  const steps = endStopped(tokenFile, found.steps, io, system);
  return steps === undefined ? lookNow(tokenFile, io, system) : { steps, token: found.token };
}

const endedText = (why: string): string =>
  `The pairing ended: ${why}. To ask again, run \`tabrika pair\` with a new --token-file path and send the person the new link; if they refused, ask them in the conversation first.`;

/** A step as `pair next` says it: what to do in plain words, the next command, and the link or the code. */
interface Told {
  step: StepName | 'none';
  say: string;
  run: string;
  link?: string;
  code?: string;
}

/** What a step asks of the agent, and the command that goes on from it. */
function tell({ steps, token }: { steps: Steps; token: RemoteTokenFile | undefined }, of: Asked): Told {
  const { tokenFile, system } = of;
  const agent = token?.agent ?? 'the agent';
  const ended = (say: string): Told => ({
    step: 'ended',
    say,
    run: `${system === 'win32' ? 'tabrika.cmd' : 'tabrika'} pair <agent> --remote <meeting point> [--read <site,…>] [--write <site,…>] --token-file <a new path>`,
  });
  switch (steps.step) {
    case 'link': {
      const run = nextLine(of, 'link');
      if (steps.link === undefined) {
        const say = `The person opened the link. They click Allow there with no code, as ${agent} and that browser know each other.`;
        return { step: 'link', say, run };
      }
      const say = `End your turn with this link in your message to the person: what you write between two commands may not reach them. Start the next command in the background first if you can, else run it once they answer. A private message, never a channel. They open it in the browser ${agent} may use and click Allow; the first time, they also type a code you get here. It works once, for 10 minutes.`;
      return { step: 'link', say, run, link: steps.link };
    }
    case 'code': {
      const say =
        steps.number === true
          ? 'End your turn with this number in your message to the person, in the same conversation, the next command in the background as before. They confirm it only if their page shows the same one.'
          : 'End your turn with this code in your message to the person, in the same conversation, the next command in the background as before. They type it where they opened the link, then click Allow.';
      return { step: 'code', say, run: nextLine(of, 'code'), code: steps.code };
    }
    case 'paired': {
      const asked =
        steps.browser === undefined ? 'their page showed the same number' : 'they typed the code you gave them';
      return {
        step: 'paired',
        say: `The link was allowed. Ask the person now, in the conversation, whether ${asked}: someone else who opened the link first would have paired ${agent} with their own browser. Do not use the pairing before they say yes, and only then run the next command. If they say no, remove the token file and ask again with a new link.`,
        run: typedLine(tokenFile, system),
      };
    }
    case 'ready':
      return { step: 'ready', say: `${agent} is paired and ready.`, run: line(system, '', tokenFile, ' <command>') };
    case 'ended':
      return ended(endedText(steps.why));
  }
}

/** What `pair next` was asked. */
interface Asked {
  tokenFile: string;
  json: boolean;
  system: System;
}

const nextLine = ({ tokenFile, json, system }: Asked, after?: StepName): string =>
  line(system, 'pair next ', tokenFile, `${after === undefined ? '' : ` --after ${after}`}${json ? ' --json' : ''}`);

/** `tabrika pair next`: waits for the step after `after` (none: the one there is), says it, and ends: 0 for a step, 3
 * for an end, 7 when nothing came in time. `ready` and an end are the last ones, given whatever `after` is. */
async function next(tokenFile: string, after: StepName | undefined, json: boolean, io: PairStepIo): Promise<number> {
  const system = io.system ?? systemOf();
  const started = io.now();
  let missingSince: number | undefined;
  const say = (told: Told): void => {
    if (json) {
      io.out(JSON.stringify(told));
      return;
    }
    io.out(told.say);
    const value = told.link ?? told.code;
    if (value !== undefined) io.out(value);
    io.out(told.step === 'ready' ? runWith(tokenFile, system) : `Next: ${told.run}`);
  };
  const asked: Asked = { tokenFile, json, system };
  for (;;) {
    const found = lookNow(tokenFile, io, system);
    const now = io.now();
    let waitsForWord = false;
    if ('wait' in found) {
      missingSince ??= now;
      if (now - missingSince >= START_MS) throw new Error(found.wait);
    } else {
      missingSince = undefined;
      const told = tell(found, asked);
      const isLast = told.step === 'ready' || told.step === 'ended';
      if (isLast || after === undefined || ORDER.indexOf(found.steps.step) > ORDER.indexOf(after)) {
        say(told);
        return told.step === 'ended' ? ENDED : 0;
      }
      waitsForWord = told.step === 'paired';
    }
    if (now - started >= NEXT_WAIT_MS) {
      const word = `\nThe pairing waits for the person's word: once they say yes, run ${typedLine(tokenFile, system)}`;
      say({ step: 'none', say: `${NOTHING_YET}${waitsForWord ? word : ''}`, run: nextLine(asked, after) });
      return NOTHING;
    }
    await io.sleep(READ_EVERY_MS);
  }
}

/** `tabrika pair typed`, once the person said in the conversation that they typed the code: trusts the browser of this
 * pairing alone, then marks the pairing ready. Refused unless they allowed it and a code was shown. */
async function typed(tokenFile: string, io: PairStepIo): Promise<number> {
  const system = io.system ?? systemOf();
  const no = (status: number, why: string): number => {
    io.err(why);
    return status;
  };
  const found = lookNow(tokenFile, io, system);
  if ('wait' in found) return no(2, found.wait);
  const { steps, token } = found;
  if (steps.step === 'ended') return no(ENDED, `tabrika: nothing was trusted. ${endedText(steps.why)}`);
  if (steps.step === 'link' || steps.step === 'code') {
    return no(
      NOT_NOW,
      `tabrika: the person has not allowed it yet: nothing was trusted. Run ${line(system, 'pair next ', tokenFile, ` --after ${steps.step}`)} first`,
    );
  }
  if (steps.step === 'ready') {
    if (steps.typed !== true) {
      return no(NOT_NOW, 'tabrika: no code was asked for this pairing: there is nothing to confirm, it is ready');
    }
    io.out("tabrika: the person's word is recorded already");
    io.out(runWith(tokenFile, system));
    return 0;
  }
  // a pairing made with a key proof names its browser, and one made with none does not
  if ((token?.keyRef === undefined) !== (steps.browser === undefined)) {
    return no(2, `tabrika: ${stepsFileOf(tokenFile)} does not fit ${tokenFile}: nothing was trusted`);
  }
  if (steps.browser !== undefined && token?.keyRef !== undefined) {
    const folder = 'file' in token.keyRef ? dirname(token.keyRef.file) : io.home;
    if (!trust(folder, steps.browser, system)) {
      return no(
        NOT_NOW,
        `tabrika: this agent has not paired with a browser of that fingerprint (${folder}): nothing was trusted, ask for a new pairing`,
      );
    }
  }
  const ready = stepsOf(tokenFile, steps.pairing, { now: io.now, sleep: io.sleep, err: io.err, system });
  if (!(await ready.to({ step: 'ready', typed: true }))) {
    return no(2, `tabrika: the pairing at ${tokenFile} could not be marked ready: run the same command again`);
  }
  io.out(
    steps.browser === undefined
      ? "tabrika: the person's word is recorded; this pairing is bound to no key, so no browser is trusted"
      : "tabrika: the person's word is recorded: this agent trusts that browser now",
  );
  io.out(runWith(tokenFile, system));
  return 0;
}
