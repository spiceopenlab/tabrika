// `open --init-script <path>`, `tab new --init-script <path>` and `removeinitscript <id>`: a script the tab runs before
// each page's own, from the next page on. agent-browser takes the flag when it starts its browser, for every tab; here
// the browser is the person's and is never started again, so a script is that tab's alone, and its id is said, which
// `removeinitscript` takes.
import { flagValue, has } from './args.ts';
import type { Message } from './attached-tab.ts';
import { fileError, load } from './files.ts';
import { DialogOpen, done, Failure, oneLine, refused } from './output.ts';
import type { Call, Command, Tab } from './types.ts';

/** The scripts this driver gave each tab, by id: the only ones it takes away, as the ids a browser gives are plain
 * numbers and others put scripts in the tab too. */
const added = new WeakMap<Tab, Set<string>>();

/** The script `--init-script` names, read before anything is done; undefined when none was named. */
export async function initScript(call: Call): Promise<string | undefined> {
  if (!has(call, '--init-script')) return undefined;
  const path = flagValue(call, '--init-script') ?? '';
  try {
    return (await load(path, call.cwd)).toString('utf8');
  } catch (error) {
    throw new Failure(`Failed to read init script ${path}: ${fileError(error)}`);
  }
}

/** Gives the tab a script to run before each page it goes to, and the note that says its id: '' for no script.
 * agent-browser says on stderr too that it took one. */
export async function runFirst(tab: Tab, source: string | undefined): Promise<string> {
  if (source === undefined) return '';
  // a page held by a dialog of before takes no script
  if (tab.dialog !== undefined) throw new DialogOpen(tab.dialog);
  const given = await tab.send('Page.addScriptToEvaluateOnNewDocument', { source });
  const identifier = oneLine(String(given.identifier ?? ''));
  added.set(tab, (added.get(tab) ?? new Set()).add(identifier));
  return `⚠ init script ${identifier} runs before each page of this tab: removeinitscript ${identifier} ends it\n`;
}

/** What takes this driver's scripts away from a tab. */
export const scriptsOf = (tab: Tab): Message[] =>
  [...(added.get(tab) ?? [])].map((identifier) => ['Page.removeScriptToEvaluateOnNewDocument', { identifier }]);

export const REMOVE_INIT_SCRIPT: Command = {
  usage: 'removeinitscript <identifier>',
  async run(call, session) {
    const [identifier] = call.words;
    if (!identifier) {
      return refused('Missing arguments for: removeinitscript', 'Usage: agent-browser removeinitscript <identifier>');
    }
    const tab = await session.tabs.current();
    // in the browser's words for an id it does not know
    if (added.get(tab)?.has(identifier) !== true) {
      throw new Failure('CDP error (Page.removeScriptToEvaluateOnNewDocument): Script not found');
    }
    await tab.send('Page.removeScriptToEvaluateOnNewDocument', { identifier });
    added.get(tab)?.delete(identifier);
    return { ...done(), data: { identifier, removed: true } };
  },
};
