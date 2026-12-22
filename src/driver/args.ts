// A command's words as agent-browser 0.45 reads them: the command's name first; its flags anywhere before `--`, each a
// switch or one that takes a value (the next word, or after `=`); `--` ends the flags and every word after it is one;
// a negative number (`-100`) is a word, never a flag. The flags agent-browser takes for every command (`--json`, the
// session and connection ones Tabrika sets) are read the same way, so no word is taken for a value it is not.
import type { Call } from './types.ts';

/** The flags of every command that take a value: the session and connection ones, and the output ones. */
const GLOBAL_VALUES = new Set([
  '--session',
  '--cdp',
  '--cdp-headers',
  '--headers',
  '--max-output',
  '--namespace',
  '--config',
  '--provider',
  '-p',
  '--device',
  '--screenshot-dir',
  '--screenshot-quality',
  '--screenshot-format',
  '--input-mode',
  '--idle-timeout',
  '--engine',
  '--color-scheme',
  '--download-path',
  '--allowed-domains',
  '--action-policy',
  '--confirm-actions',
  '--model',
  '--user-agent',
  '--proxy',
  '--proxy-bypass',
  '--profile',
  '--state',
  '--executable-path',
  '--extension',
  '--init-script',
  '--enable',
  '--args',
  '--ca-cert',
  '--capture',
]);

/** The switches of every command: output and launch settings, which a command never refuses as its own. */
const GLOBAL_SWITCHES = new Set([
  '--json',
  '--headed',
  '--debug',
  '--annotate',
  '--content-boundaries',
  '--ignore-https-errors',
  '--allow-file-access',
  '--auto-connect',
  '--no-auto-connect',
  '--pin-tab',
  '--no-pin-tab',
  '--no-auto-dialog',
  '--relaunch',
  '--webgpu',
  '--no-webmcp',
  '--use-system-ca',
  '--no-ca-cert',
  '--confirm-interactive',
  '--verbose',
  '-v',
  '--quiet',
  '-q',
]);

/** The flags that ask for help, whatever the command. */
const HELP = new Set(['--help', '-h']);

/** A flag a command neither takes nor shares with every command, if any. */
export function strange(call: Call, own: Readonly<Record<string, 'switch' | 'value'>> = {}): string | undefined {
  return [...call.flags.keys()].find(
    (flag) => !Object.hasOwn(own, flag) && !GLOBAL_VALUES.has(flag) && !GLOBAL_SWITCHES.has(flag),
  );
}

/** A word that is a negative number, never a flag. */
const NUMBER = /^-\d+(\.\d+)?$/;

/** The command's name: its first word that is no flag, past the values of the flags before it. */
export function commandName(argv: readonly string[]): string | undefined {
  for (let at = 0; at < argv.length; at++) {
    const word = argv[at] ?? '';
    if (word === '--') return argv[at + 1];
    if (!word.startsWith('-') || NUMBER.test(word)) return word;
    if (!word.includes('=') && GLOBAL_VALUES.has(word)) at++;
  }
  return undefined;
}

/** The words and flags of a command, read with its own flags (`own`) and the global ones; with `dashWords`, any other
 * word that starts with a dash is a word (types.ts `Command.dashWords`). */
export function parse(
  argv: readonly string[],
  own: Readonly<Record<string, 'switch' | 'value'>> = {},
  cwd = process.cwd(),
  dashWords = false,
): Call {
  const flags = new Map<string, string | true>();
  const words: string[] = [];
  let ended = false;
  for (let at = 0; at < argv.length; at++) {
    const word = argv[at] ?? '';
    if (ended || !word.startsWith('-') || word === '-' || NUMBER.test(word)) {
      words.push(word);
      continue;
    }
    if (word === '--') {
      ended = true;
      continue;
    }
    const equals = word.startsWith('--') ? word.indexOf('=') : -1;
    const flag = equals === -1 ? word : word.slice(0, equals);
    const known = Object.hasOwn(own, flag) || GLOBAL_VALUES.has(flag) || GLOBAL_SWITCHES.has(flag) || HELP.has(flag);
    if (dashWords && !known) {
      words.push(word);
      continue;
    }
    const kind = Object.hasOwn(own, flag) ? own[flag] : GLOBAL_VALUES.has(flag) ? 'value' : 'switch';
    if (equals !== -1) flags.set(flag, word.slice(equals + 1));
    else if (kind === 'value') {
      flags.set(flag, argv[at + 1] ?? '');
      at++;
    } else flags.set(flag, true);
  }
  const [name = '', ...rest] = words;
  return { name, words: rest, flags, cwd };
}

/** Whether a flag was given, as a switch or with a value. */
export const has = (call: Call, ...names: string[]): boolean => names.some((name) => call.flags.has(name));

/** A flag's value, by any of its names; undefined when none was given or it was given as a switch. */
export function flagValue(call: Call, ...names: string[]): string | undefined {
  for (const name of names) {
    const value = call.flags.get(name);
    if (typeof value === 'string') return value;
  }
  return undefined;
}

/** Whether a command reads its caller's stdin: `--stdin`, or a `batch` given no command of its own. */
export function readsStdin(argv: readonly string[]): boolean {
  if (argv.includes('--stdin')) return true;
  return commandName(argv) === 'batch' && parse(argv).words.length === 0;
}
