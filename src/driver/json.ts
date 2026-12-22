// `--json`: a command's answer as one line of JSON on stdout, in agent-browser 0.45's shape, whether it went well or
// not: `{"success":true,"data":{…},"error":null}`, or `{"success":false,"data":null,"error":"…"}` with exit 1, and a
// command it refuses before it runs (an unknown command, a missing word) as `{"error":"…","success":false,"type":"…"}`.
// What `data` holds is the command's own `data`, or what batch-json.ts makes of what it printed. agent-browser adds a
// `lifecycle` to each, on the browser it started for the session; this driver starts none, so it has none.
import { parse } from './args.ts';
import { asJson } from './output.ts';
import type { Output } from './types.ts';

/** Whether the caller asked for JSON: `--json`, before any `--`, as a switch alone (`--json=true` is none). */
export const wantsJson = (flags: ReadonlyMap<string, string | true>): boolean => flags.get('--json') === true;

/** A value with the keys of each object of it in order, as agent-browser writes them. */
export function sorted(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sorted);
  if (typeof value !== 'object' || value === null) return value;
  return Object.fromEntries(
    Object.entries(value)
      .filter(([, each]) => each !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : 1))
      .map(([key, each]) => [key, sorted(each)]),
  );
}

/** One line of JSON, whole: a page's text in it holds no character that would act in what the agent reads. */
export const jsonLine = (value: unknown): string => `${asJson(value)}\n`;

/** The errors that have a code of their own, which their message begins with (`not_editable: …`). */
const CODES = new Set([
  'ambiguous',
  'disabled',
  'no_baseline',
  'no_har_recording',
  'not_checkable',
  'not_editable',
  'not_multiple',
  'option_not_found',
  'read_only',
]);

/** What a command that failed or was refused says: its message, with its code when it has one, or the kind of the
 * refusal when agent-browser would not run it at all. */
export function errorOf({ stderr }: Output): { error: string; code?: string; type?: string } {
  const text = stderr.replace(/\n$/, '');
  if (text.startsWith('✗ ')) {
    const error = text.slice(2);
    const code = /^([a-z_]+): /.exec(error)?.[1] ?? '';
    return { error, ...(CODES.has(code) ? { code } : {}) };
  }
  const type = /^Missing /.test(text)
    ? 'missing_arguments'
    : /^Unknown subcommand/.test(text)
      ? 'unknown_subcommand'
      : /^Unknown command/.test(text)
        ? 'unknown_command'
        : 'invalid_value';
  return { error: text, type };
}

/** The note a command that went well left on stderr (a dialog that now holds the page), without its mark. */
export const noteOf = ({ stderr }: Output): string | undefined =>
  stderr === '' ? undefined : stderr.replace(/^⚠ /, '').replace(/\n$/, '');

/** A command's answer as JSON, with the `data` it gave; `bare`: without `error` when it went well, as `session` has it. */
export function asAnswer(output: Output, bare = false): Output {
  const { status, data } = output;
  if (status !== 0) {
    const { error, type, code } = errorOf(output);
    const coded = code === undefined ? {} : { code };
    const answer =
      type === undefined ? { success: false, data: null, error, ...coded } : { error, success: false, type };
    return { status, stdout: jsonLine(answer), stderr: '' };
  }
  if (bare) return { status, stdout: jsonLine({ data: sorted(data ?? {}), success: true }), stderr: '' };
  const warning = noteOf(output);
  const answer = {
    success: true,
    data: sorted(data ?? {}),
    error: null,
    ...(warning === undefined ? {} : { warning }),
  };
  return { status, stdout: jsonLine(answer), stderr: '' };
}

/** An answer made before the command was read (no connection), as the caller asked for it. */
export const inJson = (args: readonly string[], output: Output): Output =>
  wantsJson(parse(args).flags) ? asAnswer(output) : output;
