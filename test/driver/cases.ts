// The cases agent-browser's text is recorded from (scripts/driver-golden.ts) and the driver's tests replay: each a list
// of steps on one agent's session, from a fresh rig. A step runs a command, waits, or restarts the relay. Each
// module's own list (cases-elements.ts, cases-read.ts) is spread in at the end.

/** `restartAfterMs`: the relay restarts while the command runs, that long after it starts; `stdin`: what it reads. */
export type Step = { run: string[]; restartAfterMs?: number; stdin?: string } | { sleep: number } | { restart: true };

import { SURROUNDING_CASES } from './cases-a.ts';
import { FILE_CASES } from './cases-b.ts';
import { ELEMENT_CASES } from './cases-elements.ts';
import { READ_CASES } from './cases-read.ts';

export interface Case {
  /** The golden's name: `test/driver/golden/<name>.txt`. */
  name: string;
  steps: Step[];
  /** How the person answers a new agent name in the browser (the fake extension's `localAnswer`): Allow by default;
   * `wait` leaves the ask open. */
  allow?: boolean | 'wait';
  /** The relay is not running: the commands find nothing on its port. */
  noRelay?: boolean;
  /** Files that are in the folder the commands run in (`{cwd}`), by name. */
  files?: Readonly<Record<string, string>>;
}

export const run = (...args: string[]): Step => ({ run: args });

/** This wave's commands, and how a connection is refused. */
export const CASES: readonly Case[] = [
  { name: 'open-form', steps: [run('open', '{origin}/form'), run('get', 'title'), run('get', 'url')] },
  {
    name: 'navigate',
    steps: [
      run('goto', '{origin}/form'),
      run('navigate', '{origin}/next'),
      run('back'),
      run('get', 'title'),
      run('forward'),
      run('get', 'title'),
      run('reload'),
      run('open'),
      run('get', 'url'),
    ],
  },
  {
    name: 'tabs',
    steps: [
      run('open', '{origin}/form'),
      run('tab', 'new', '{origin}/next'),
      run('tab', 't1'),
      run('tab', 't2'),
      run('tab', 'list'),
      run('tab', 't1'),
      run('get', 'title'),
      run('tab', 'close', 't2'),
      run('tab', 'list'),
      run('tab', 'new'),
      run('tab'),
      run('tab', 'close'),
      run('tab', 'list'),
      run('tab', 't9'),
      run('tab', '2'),
      run('tab', 'keep', 'live'),
      run('tab', 'list'),
      run('tab', 'new', '--label', 'docs', '{origin}/next'),
      run('tab', 't1'),
      run('tab', 'docs'),
      run('tab', 'list'),
      run('tab', 'close', 'docs'),
      run('tab', 'list'),
    ],
  },
  {
    name: 'eval',
    steps: [
      run('open', '{origin}/form'),
      run('eval', '1+1'),
      run('eval', 'document.title'),
      run('eval', '({a: 1, b: [1, "x"], c: null})'),
      run('eval', 'undefined'),
      run('eval', 'null'),
      run('eval', '"two\\nlines"'),
      run('eval', '[]'),
      run('eval', 'Promise.resolve(7)'),
      run('eval', '1+'),
      run('eval', 'nothing.here'),
      run('eval', '-b', Buffer.from('document.title.length').toString('base64')),
    ],
  },
  {
    name: 'dialog',
    steps: [
      run('open', '{origin}/confirm'),
      run('dialog', 'status'),
      run('eval', 'setTimeout(() => document.getElementById("ask").click(), 50); 1'),
      { sleep: 400 },
      run('dialog', 'status'),
      run('dialog', 'accept'),
      run('get', 'title'),
      run('eval', 'setTimeout(() => document.getElementById("ask").click(), 50); 2'),
      { sleep: 400 },
      run('dialog', 'dismiss'),
      run('get', 'title'),
      run('dialog', 'accept'),
      run('eval', 'setTimeout(() => document.getElementById("tell").click(), 50); 3'),
      { sleep: 400 },
      run('get', 'title'),
    ],
  },
  {
    name: 'words',
    steps: [
      run('open', '{origin}/form'),
      run('frobnicate'),
      run('get', 'bogus'),
      run('get'),
      run('eval'),
      run('tab', 'close', 't7'),
      run('dialog'),
      run('open', '{host}/form'),
      run('open', '--bogus', '{origin}/next'),
      run('back', '--bogus'),
      run('session', 'list'),
      run('close'),
    ],
  },
  {
    name: 'relay-restarts',
    steps: [
      run('open', '{origin}/form'),
      { restart: true },
      run('get', 'title'),
      run('get', 'title'),
      { run: ['eval', 'new Promise((done) => setTimeout(() => done(document.title), 1500))'], restartAfterMs: 300 },
      run('get', 'title'),
    ],
  },
  { name: 'connect-waits', allow: 'wait', steps: [run('get', 'url')] },
  { name: 'connect-refused', allow: false, steps: [run('get', 'url')] },
  { name: 'connect-nothing', noRelay: true, steps: [run('get', 'url')] },
  ...ELEMENT_CASES,
  ...READ_CASES,
  ...SURROUNDING_CASES,
  ...FILE_CASES,
];
