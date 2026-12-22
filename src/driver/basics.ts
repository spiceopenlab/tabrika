// The driver's first commands, in agent-browser 0.45's words (test/driver/golden): going to pages (open, goto,
// navigate, back, forward, reload), the agent's tabs (tab new, list, a label, close, keep), the page's dialogs,
// `get url` and `get title`, `eval`, and what Tabrika's CLI asks agent-browser itself (`session list`, `close`).
import { VERSION } from '../version/version.ts';
import { flagValue, has } from './args.ts';
import type { AttachedTab } from './attached-tab.ts';
import { CdpError } from './cdp.ts';
import { initScript, runFirst } from './init-scripts.ts';
import {
  DialogOpen,
  dialogBlocking,
  dialogText,
  done,
  failed,
  NotHere,
  oneLine,
  PageError,
  printed,
  reached,
  refused,
  thrown,
  valueText,
} from './output.ts';
import { chosenPlace } from './page-frames.ts';
import { type AgentTabs, KEEPS, type Keep } from './tabs.ts';
import type { Command, Session } from './types.ts';

/** The session as these commands reach it: its tabs as the driver keeps them. */
export interface BasicSession extends Session {
  readonly tabs: AgentTabs;
}

const tabsOf = (session: Session): AgentTabs => (session as BasicSession).tabs;

/** An address as `open` takes it: one with no scheme is a web site's, over https. */
export function withScheme(url: string): string {
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(url)) return url;
  if (/^(about|data|javascript|blob|view-source|chrome|mailto):/i.test(url)) return url;
  return `https://${url}`;
}

/** Goes to an address for a command that then reads or records its page. A page that asks as it loads answers nothing
 * until the agent does, so that is said at once. */
export async function pageAt(session: BasicSession, url: string): Promise<AttachedTab> {
  const tab = await session.tabs.go(withScheme(url));
  if (tab.dialog !== undefined) throw new DialogOpen(tab.dialog);
  return tab;
}

/** `open <url>` (and `goto`, `navigate`): the current tab goes there; it says the page's title and address. */
const OPEN: Command = {
  usage: 'open [url]',
  leavesPage: true,
  async run(call, session) {
    const [url] = call.words;
    const tabs = tabsOf(session);
    const first = await initScript(call);
    const said = first === undefined ? '' : await runFirst(await tabs.current({ held: true }), first);
    if (url === undefined || url === '') {
      return { ...done(), stderr: said, data: { launched: false, relaunchedBrowser: false, reused: true } };
    }
    const tab = await tabs.go(withScheme(url));
    const { title, url: now } = await tab.where();
    return { ...reached(title, now), stderr: said, data: { targetId: tab.targetId, title, url: now } };
  },
};

/** A command that moves the current tab, then says its address once it settled. */
const moving = (
  name: string,
  move: (tabs: AgentTabs) => ReturnType<AgentTabs['reload']>,
  leavesPage = false,
): Command => ({
  usage: name,
  leavesPage,
  async run(_call, session) {
    const tab = await move(tabsOf(session));
    return printed(oneLine((await tab.where()).url));
  },
});

/** What `--json` says of a tab: its number, its own name, and the browser's id of it. */
export const tabData = (tabs: AgentTabs, targetId: string) => ({
  label: tabs.nameOf(targetId) ?? null,
  tabId: tabs.labelOf(targetId),
  targetId,
});

const TAB_NOT_FOUND = (word: string) => `Tab ${word} not found; run \`agent-browser tab\` to list open tabs`;

/** `tab` and its words: list (also bare), new, close, keep, or a tab to switch to. */
const TAB: Command = {
  flags: { '--label': 'value' },
  whileDialog: true,
  async run(call, session) {
    const tabs = tabsOf(session);
    const [word = 'list', ...rest] = call.words;
    switch (word) {
      case 'list': {
        const all = await tabs.list();
        return {
          ...printed(
            ...all.map(
              ({ label, name, title, url, current, live, frozen }) =>
                `${current ? '→' : ' '} [${label}] ${name === undefined ? '' : `${oneLine(name)} `}${oneLine(title)} - ${oneLine(url)}${live ? ' (live)' : frozen ? ' (frozen)' : ''}`,
            ),
          ),
          data: {
            tabs: all.map(({ label, name, title, url, current, live, frozen, targetId }) => ({
              active: current,
              keep: live ? 'live' : frozen ? 'frozen' : 'throttled',
              label: name ?? null,
              tabId: label,
              targetId,
              title,
              type: 'page',
              url,
            })),
          },
        };
      }
      case 'new': {
        const label = flagValue(call, '--label');
        if (label === '') {
          return refused('Missing arguments for: tab new --label', 'Usage: agent-browser tab new --label <name> [url]');
        }
        const first = await initScript(call);
        const tab = await tabs.opened();
        const said = await runFirst(tab, first);
        if (label !== undefined) tabs.name(tab.targetId, label);
        const [url] = rest;
        if (url !== undefined) await tabs.go(withScheme(url), tab);
        const shown = printed(oneLine((await tab.where()).url));
        // a page that asks as it loads: the tab is there, and its dialog waits for the agent
        const asks = tab.dialog === undefined ? '' : `${dialogBlocking(tab.dialog)}\n`;
        return { ...shown, stderr: `${said}${asks}` };
      }
      case 'close': {
        const [which] = rest;
        const targetId = which === undefined ? (await tabs.current({ held: true })).targetId : await tabs.find(which);
        if (targetId === undefined) return failed(TAB_NOT_FOUND(which ?? ''));
        const label = tabs.labelOf(targetId);
        const data = { closed: true, ...tabData(tabs, targetId) };
        await tabs.close(targetId);
        return { ...printed(`✓ Tab [${label}] closed`), data };
      }
      case 'keep': {
        const [mode, which] = rest;
        if (mode === undefined) {
          return refused(
            'Missing arguments for: tab keep',
            'Usage: agent-browser tab keep <live|throttled|frozen> [t<N>|label|target]',
          );
        }
        if (!Object.hasOwn(KEEPS, mode)) {
          return refused(`Unknown subcommand: ${mode}`, `Valid options: ${Object.keys(KEEPS).join(', ')}`);
        }
        const targetId = which === undefined ? (await tabs.current({ held: true })).targetId : await tabs.find(which);
        if (targetId === undefined) return failed(TAB_NOT_FOUND(which ?? ''));
        const keep = mode as Keep;
        await tabs.keepAt(targetId, keep);
        const { label, tabId } = tabData(tabs, targetId);
        return { ...printed(`✓ Tab [${tabId}] ${KEEPS[keep]}`), data: { keep, label, tabId } };
      }
      default: {
        const targetId = await tabs.find(word);
        if (targetId === undefined) return failed(TAB_NOT_FOUND(word));
        const tab = await tabs.use(targetId);
        const data = tabData(tabs, targetId);
        if (tab.dialog !== undefined) return { ...printed(...dialogText(tab.dialog)), data };
        const { title, url } = await tab.where();
        return { ...reached(title, url), data: { ...data, title, url } };
      }
    }
  },
};

/** How long the browser may take to pass on the answer to a dialog. */
const DIALOG_MS = 5000;

const DIALOG_USAGE = ['Missing arguments for: dialog', 'Usage: agent-browser dialog <accept|dismiss|status> [text]'];

/** `dialog accept [text]`, `dialog dismiss` and `dialog status`: the page's confirm or prompt. */
const DIALOG: Command = {
  whileDialog: true,
  async run(call, session) {
    const [word, text] = call.words;
    const tab = await tabsOf(session).current({ held: true });
    switch (word) {
      case 'status':
        return tab.dialog === undefined
          ? { ...printed('✓ No dialog is currently open'), data: { hasDialog: false } }
          : { ...printed(...dialogText(tab.dialog)), data: { hasDialog: true, ...tab.dialog } };
      case 'accept':
      case 'dismiss':
        try {
          await tab.send(
            'Page.handleJavaScriptDialog',
            {
              accept: word === 'accept',
              ...(word === 'accept' && text !== undefined ? { promptText: text } : {}),
            },
            DIALOG_MS,
          );
        } catch (error) {
          // a dialog of before the driver came: the browser may still take the answer, when another session holds it
          if (tab.dialog?.earlier === true && error instanceof CdpError) throw new DialogOpen(tab.dialog);
          throw error;
        }
        return { ...done(), data: { accepted: word === 'accept', handled: true } };
      case undefined:
        return refused(...DIALOG_USAGE);
      default:
        return refused(`Unknown subcommand: ${word}`, 'Valid options: accept, dismiss, status');
    }
  },
};

/** What `get` reads, as agent-browser lists it: each but the last is a command of its own (`get url`). */
const GET_WHAT = ['text', 'html', 'value', 'attr', 'url', 'title', 'count', 'box', 'styles', 'cdp-url'];

/** `get` with nothing it reads: what agent-browser says to a word it does not know. */
const GET: Command = {
  async run(call) {
    const [what] = call.words;
    if (what === undefined) {
      return refused('Missing arguments for: get', `Usage: agent-browser get <${GET_WHAT.join('|')}> [args...]`);
    }
    if (what === 'cdp-url') throw new NotHere('get cdp-url', 'it keeps its one connection to the browser to itself');
    return refused(`Unknown subcommand: ${what}`, `Valid options: ${GET_WHAT.join(', ')}`);
  },
};

/** `eval <js>` (`-b`: the script in base64; `--stdin`: read from stdin): its value as JSON. */
const EVAL: Command = {
  flags: { '-b': 'switch', '--base64': 'switch', '--stdin': 'switch' },
  async run(call, session) {
    const given = has(call, '--stdin') ? (call.stdin ?? '') : call.words.join(' ');
    const script = has(call, '-b', '--base64') ? Buffer.from(given, 'base64').toString('utf8') : given;
    const tab = await tabsOf(session).current();
    try {
      // in the frame `frame` chose, when it chose one
      const value = script.trim() === '' ? undefined : await tab.evaluate(script, undefined, await chosenPlace(tab));
      return printed(valueText(value));
    } catch (error) {
      if (error instanceof PageError) return failed(`Evaluation error: ${thrown(error.message)}`);
      throw error;
    }
  },
};

/** `session`, `session list` and `session info`: this agent's session, the one Tabrika runs for it. */
const SESSION: Command = {
  whileDialog: true,
  async run(call, session) {
    const [word] = call.words;
    if (word === 'list') {
      return { ...printed('Active sessions:', `→ ${session.agent}`), data: { sessions: [session.agent] } };
    }
    if (word === 'info') {
      const { pid } = process;
      return {
        ...printed(`Session: ${session.agent}`, `Daemon: running (pid ${pid})`, `Version: ${VERSION}`),
        data: { session: session.agent, pid, version: VERSION },
      };
    }
    if (word === 'id') throw new NotHere('session id', "Tabrika names each agent's session; `session` says its name");
    return { ...printed(session.agent), data: { session: session.agent } };
  },
};

/** `close`: the session ends; the agent's tabs stay open, for `tabrika done` to close. */
const CLOSE: Command = {
  whileDialog: true,
  async run(_call, session) {
    session.end();
    return {
      ...printed('✓ Browser closed'),
      data: { closed: true, restoreStatus: 'not_configured', saveStatus: 'not_configured' },
    };
  },
};

/** `done`: the agent's own tabs close, and the session ends. */
const DONE: Command = {
  whileDialog: true,
  async run(_call, session) {
    const tabs = tabsOf(session);
    const own = await tabs.own();
    for (const targetId of own) await tabs.close(targetId).catch(() => {});
    session.end();
    return {
      ...printed(`tabrika: closed your ${own.length} tab(s) and ended your session (${session.agent})`),
      data: { closed: own.length, session: session.agent },
    };
  },
};

/** `get url` and `get title`. */
const where = (part: 'url' | 'title'): Command => ({
  async run(_call, session) {
    const tab = await tabsOf(session).current();
    return printed(oneLine((await tab.where())[part]));
  },
});

export const BASIC_COMMANDS: Readonly<Record<string, Command>> = {
  open: OPEN,
  goto: OPEN,
  navigate: OPEN,
  back: moving('back', (tabs) => tabs.step('back')),
  forward: moving('forward', (tabs) => tabs.step('forward')),
  reload: moving('reload', (tabs) => tabs.reload(), true),
  tab: TAB,
  dialog: DIALOG,
  get: GET,
  'get url': where('url'),
  'get title': where('title'),
  eval: EVAL,
  session: SESSION,
  close: CLOSE,
  done: DONE,
};
