// `clipboard read|write|copy|paste`, in agent-browser 0.45's words (test/driver/golden/b-page.txt). The clipboard
// is the person's: `read` and `write` ask for it as the page's site would, in a world the page's scripts cannot reach
// (apart.ts) and with no gesture of the person's pretended, so the browser's own rules decide and its refusal is said. `copy` and `paste` are the page's: its selection goes to the
// clipboard, or the clipboard's text to its focused field. The keys of the system the browser runs on are pressed for
// the page's own handlers to hear, with the browser's command beside them: on a Mac the keys alone do nothing.
import { apartFrom } from './apart.ts';
import { CdpTimeout } from './cdp.ts';
import { pageText } from './events.ts';
import { acting, bits, keyEvents, keyOf, MODIFIERS } from './input.ts';
import { done, Failure, oneLine, PageError, printed, refused } from './output.ts';
import type { Command, Tab } from './types.ts';

const WORDS = ['read', 'write', 'copy', 'paste'];

/** How long the browser may take: it may ask the person first whether the site may read their clipboard. */
const ASKED_MS = 30_000;

/** Asks for the clipboard as the page's site would, but apart from the page's scripts: what the person copied is the
 * agent's to read when the browser says so, never the page's to overhear. */
async function asked(tab: Tab, expression: string): Promise<unknown> {
  const apart = await apartFrom(tab);
  try {
    return await apart(expression, ASKED_MS);
  } catch (error) {
    if (error instanceof PageError)
      throw new Failure(`Evaluation error: ${oneLine(error.message.split('\n')[0] ?? '')}`);
    if (error instanceof CdpTimeout) {
      throw new Failure(`The browser gave no answer in ${ASKED_MS / 1000} s: it may be asking the person to allow it`);
    }
    throw error;
  }
}

/** Presses the keys that copy or paste where the browser runs, with the editing command they stand for. */
async function pressed(tab: Tab, letter: 'c' | 'v', command: 'copy' | 'paste'): Promise<void> {
  const apart = await apartFrom(tab);
  const mac = await apart('/mac/i.test(navigator.userAgentData?.platform ?? navigator.platform)');
  const name = mac === true ? 'Meta' : 'Control';
  const holding = MODIFIERS[name]?.key;
  const key = keyOf(letter);
  if (holding === undefined || key === undefined) return;
  const held = bits([name]);
  const [down] = keyEvents(holding, held);
  const [press, lift] = keyEvents(key, held);
  const [, up] = keyEvents(holding, 0);
  await acting(tab, async () => {
    await tab.send('Input.dispatchKeyEvent', down ?? {});
    await tab.send('Input.dispatchKeyEvent', { ...press, commands: [command] });
    await tab.send('Input.dispatchKeyEvent', lift ?? {});
    await tab.send('Input.dispatchKeyEvent', up ?? {});
  });
}

export const CLIPBOARD: Command = {
  usage: 'clipboard <read|write|copy|paste> [text]',
  dashWords: true,
  async run(call, session) {
    const [word = 'read', ...rest] = call.words;
    if (!WORDS.includes(word)) return refused(`Unknown subcommand: ${word}`, `Valid options: ${WORDS.join(', ')}`);
    if (word === 'write' && rest.length === 0) {
      return refused('Missing arguments for: clipboard write', 'Usage: agent-browser clipboard write <text>');
    }
    const tab = await session.tabs.current();
    switch (word) {
      case 'read': {
        const text = String((await asked(tab, 'navigator.clipboard.readText()')) ?? '');
        return { ...printed(pageText(text)), data: { text } };
      }
      case 'write':
        await asked(tab, `navigator.clipboard.writeText(${JSON.stringify(rest.join(' '))})`);
        return { ...done(), data: { written: true } };
      case 'copy':
        await pressed(tab, 'c', 'copy');
        return { ...done(), data: { copied: true } };
      default:
        await pressed(tab, 'v', 'paste');
        return { ...done(), data: { pasted: true } };
    }
  },
};
