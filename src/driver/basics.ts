// The driver's first commands, in agent-browser 0.45's words (test/driver/golden): going to pages (open, goto,
// navigate, back, forward, reload), the agent's tabs (tab new, list, a label, close, keep live), the page's dialogs,
// `get url` and `get title`, `eval`, and what Tabrika's CLI asks agent-browser itself (`session list`, `close`).
import { flagValue, has } from './args.ts';
import {
  dialogBlocking,
  dialogText,
  done,
  failed,
  NotYet,
  oneLine,
  PageError,
  printed,
  reached,
  refused,
  valueText,
} from './output.ts';
import type { AgentTabs } from './tabs.ts';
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

/** `open <url>` (and `goto`, `navigate`): the current tab goes there; it says the page's title and address. */
const OPEN: Command = {
  usage: 'open [url]',
  async run(call, session) {
    const [url] = call.words;
    if (url === undefined || url === '') return done();
    const tabs = tabsOf(session);
    const tab = await tabs.go(withScheme(url));
    const { title, url: now } = await tab.where();
    return reached(title, now);
  },
};

/** A command that moves the current tab, then says its address once it settled. */
const moving = (name: string, move: (tabs: AgentTabs) => ReturnType<AgentTabs['reload']>): Command => ({
  usage: name,
  async run(_call, session) {
    const tab = await move(tabsOf(session));
    return printed(oneLine((await tab.where()).url));
  },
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
        return printed(
          ...(await tabs.list()).map(
            ({ label, name, title, url, current, live }) =>
              `${current ? '→' : ' '} [${label}] ${name === undefined ? '' : `${oneLine(name)} `}${oneLine(title)} - ${oneLine(url)}${live ? ' (live)' : ''}`,
          ),
        );
      }
      case 'new': {
        const tab = await tabs.opened();
        const label = flagValue(call, '--label');
        if (label !== undefined) tabs.name(tab.targetId, label);
        const [url] = rest;
        if (url !== undefined) await tabs.go(withScheme(url), tab);
        const shown = printed(oneLine((await tab.where()).url));
        // a page that asks as it loads: the tab is there, and its dialog waits for the agent
        return tab.dialog === undefined ? shown : { ...shown, stderr: `${dialogBlocking(tab.dialog)}\n` };
      }
      case 'close': {
        const [which] = rest;
        const targetId = which === undefined ? (await tabs.current()).targetId : await tabs.find(which);
        if (targetId === undefined) return failed(TAB_NOT_FOUND(which ?? ''));
        const label = tabs.labelOf(targetId);
        await tabs.close(targetId);
        return printed(`✓ Tab [${label}] closed`);
      }
      case 'keep': {
        const [mode, which] = rest;
        if (mode !== 'live') return later(`tab keep ${mode ?? ''}`.trim(), '0.26.0');
        const targetId = which === undefined ? (await tabs.current()).targetId : await tabs.find(which);
        if (targetId === undefined) return failed(TAB_NOT_FOUND(which ?? ''));
        await tabs.keepLive(targetId);
        return printed(`✓ Tab [${tabs.labelOf(targetId)}] stays live in the background`);
      }
      default: {
        const targetId = await tabs.find(word);
        if (targetId === undefined) return failed(TAB_NOT_FOUND(word));
        const tab = await tabs.use(targetId);
        if (tab.dialog !== undefined) return printed(...dialogText(tab.dialog));
        const { title, url } = await tab.where();
        return reached(title, url);
      }
    }
  },
};

const DIALOG_USAGE = ['Missing arguments for: dialog', 'Usage: agent-browser dialog <accept|dismiss|status> [text]'];

/** `dialog accept [text]`, `dialog dismiss` and `dialog status`: the page's confirm or prompt. */
const DIALOG: Command = {
  whileDialog: true,
  async run(call, session) {
    const [word, text] = call.words;
    const tab = await tabsOf(session).current();
    switch (word) {
      case 'status':
        return tab.dialog === undefined ? printed('✓ No dialog is currently open') : printed(...dialogText(tab.dialog));
      case 'accept':
      case 'dismiss':
        await tab.send('Page.handleJavaScriptDialog', {
          accept: word === 'accept',
          ...(word === 'accept' && text !== undefined ? { promptText: text } : {}),
        });
        return done();
      case undefined:
        return refused(...DIALOG_USAGE);
      default:
        return refused(`Unknown subcommand: ${word}`, 'Valid options: accept, dismiss, status');
    }
  },
};

/** What `get` reads, as agent-browser lists it, and the release of Tabrika's driver that reads each. */
const GET_WHAT: Readonly<Record<string, string>> = {
  text: '0.25.0',
  html: '0.25.0',
  value: '0.25.0',
  attr: '0.25.0',
  url: '0.25.0',
  title: '0.25.0',
  count: '0.25.0',
  box: '0.26.0',
  styles: '0.26.0',
  'cdp-url': '0.26.0',
};

/** `get` with nothing it reads yet: what agent-browser says to a word it does not know, or that it comes later. */
const GET: Command = {
  async run(call) {
    const [what] = call.words;
    const options = Object.keys(GET_WHAT).join(', ');
    if (what === undefined) {
      return refused(
        'Missing arguments for: get',
        `Usage: agent-browser get <${Object.keys(GET_WHAT).join('|')}> [args...]`,
      );
    }
    const release = Object.hasOwn(GET_WHAT, what) ? GET_WHAT[what] : undefined;
    if (release === undefined) return refused(`Unknown subcommand: ${what}`, `Valid options: ${options}`);
    return later(`get ${what}`, release);
  },
};

/** `eval <js>` (`-b`: the script in base64; `--stdin`: read from stdin): its value as JSON. */
const EVAL: Command = {
  flags: { '-b': 'switch', '--base64': 'switch', '--stdin': 'switch' },
  async run(call, session) {
    const given = has(call, '--stdin') ? (call.stdin ?? '') : call.words.join(' ');
    const script = has(call, '-b', '--base64') ? Buffer.from(given, 'base64').toString('utf8') : given;
    if (script.trim() === '') return printed('undefined');
    const tab = await tabsOf(session).current();
    try {
      return printed(valueText(await tab.evaluate(script)));
    } catch (error) {
      if (error instanceof PageError) return failed(`Evaluation error: ${error.message}`);
      throw error;
    }
  },
};

/** `session` and `session list`: this agent's session, the one Tabrika runs for it. */
const SESSION: Command = {
  whileDialog: true,
  async run(call, session) {
    const [word] = call.words;
    if (word === undefined) return printed(session.agent);
    if (word === 'list') return printed('Active sessions:', `→ ${session.agent}`);
    return later(`session ${word}`, '0.26.0');
  },
};

/** `close`: the session ends; the agent's tabs stay open, for `tabrika done` to close. */
const CLOSE: Command = {
  whileDialog: true,
  async run(_call, session) {
    session.end();
    return printed('✓ Browser closed');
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
    return printed(`tabrika: closed your ${own.length} tab(s) and ended your session (${session.agent})`);
  },
};

/** `get url` and `get title`. */
const where = (part: 'url' | 'title'): Command => ({
  async run(_call, session) {
    const tab = await tabsOf(session).current();
    return printed(oneLine((await tab.where())[part]));
  },
});

/** A command of agent-browser's this driver does not have yet: the dispatcher says so, with what it has. */
const later = (command: string, release: string): never => {
  throw new NotYet(command, release);
};

export const BASIC_COMMANDS: Readonly<Record<string, Command>> = {
  open: OPEN,
  goto: OPEN,
  navigate: OPEN,
  back: moving('back', (tabs) => tabs.step('back')),
  forward: moving('forward', (tabs) => tabs.step('forward')),
  reload: moving('reload', (tabs) => tabs.reload()),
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
