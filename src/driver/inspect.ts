// `get text|html|value|attr|count` and `is visible|enabled|checked`, in agent-browser 0.45's words
// (test/driver/golden/r-get.txt, r-is.txt). An element is named by a ref or a selector, which `resolve` (refs.ts)
// finds, and read by a function called on it in the page; `count` counts what a selector matches, so a ref or a
// selector that matches nothing counts 0. `get url` and `get title` are in basics.ts.

import { onElement, type Resolve } from './element-call.ts';
import { printed, refused } from './output.ts';
import type { Command, Tab } from './types.ts';

/** What reads an element, by the word after `get`: its text as the page renders it (or all of it when none shows),
 * its markup, its value, or one of its attributes. */
const READERS = {
  text: `function () {
    const shown = this.innerText;
    return typeof shown === 'string' && shown !== '' ? shown : (this.textContent ?? '');
  }`,
  html: `function () { return this.innerHTML ?? ''; }`,
  value: `function () { return this.value === undefined || this.value === null ? '' : String(this.value); }`,
  attr: `function (name) { return this.getAttribute(name); }`,
} as const;

/** What `is` checks, by its word: an element is visible when it takes room on the page and is not hidden; enabled
 * unless it is a form control that is disabled (by itself or a disabled fieldset); checked when it is a checked
 * box or radio button, or says it is one that is checked. */
export const STATES = {
  visible: `function () {
    const box = this.getBoundingClientRect();
    return box.width > 0 && box.height > 0 && getComputedStyle(this).visibility === 'visible';
  }`,
  enabled: `function () { return !this.matches(':disabled'); }`,
  checked: `function () {
    if (this instanceof HTMLInputElement && (this.type === 'checkbox' || this.type === 'radio')) return this.checked;
    return /^(checkbox|radio|switch|menuitemcheckbox|menuitemradio)$/.test(this.getAttribute('role') ?? '')
      && this.getAttribute('aria-checked') === 'true';
  }`,
} as const;

const missing = (what: string, usage: string) =>
  refused(`Missing arguments for: get ${what}`, `Usage: agent-browser get ${what} ${usage}`);

/** `get text|html|value <target>` and `get attr <target> <name>`. */
function reading(what: keyof typeof READERS, resolve: Resolve): Command {
  return {
    async run(call, session) {
      const [, target, name] = call.words;
      if (target === undefined) return missing(what, what === 'attr' ? '<selector> <attribute>' : '<selector>');
      if (what === 'attr' && name === undefined) return missing(what, '<selector> <attribute>');
      const tab = await session.tabs.current();
      const value = await onElement(tab, await resolve(tab, target), READERS[what], name === undefined ? [] : [name]);
      // an attribute the element does not have is said as an action that went well, as agent-browser says it
      if (value === null) return printed('✓ Done');
      return printed(String(value ?? ''));
    },
  };
}

/** How many elements a selector matches; one it cannot read matches none. */
export const COUNT = `function (selector) {
  try {
    if (selector.startsWith('xpath=')) {
      return document.evaluate(selector.slice(6), document, null, XPathResult.ORDERED_NODE_SNAPSHOT_TYPE, null)
        .snapshotLength;
    }
    return document.querySelectorAll(selector).length;
  } catch {
    return 0;
  }
}`;

/** How many elements a selector matches in the tab's page. */
export async function count(tab: Tab, selector: string): Promise<number> {
  return Number(await tab.evaluate(`(${COUNT})(${JSON.stringify(selector)})`));
}

const COUNTING: Command = {
  async run(call, session) {
    const [, selector] = call.words;
    if (selector === undefined) return missing('count', '<selector>');
    return printed(String(await count(await session.tabs.current(), selector)));
  },
};

const IS_WORDS = Object.keys(STATES) as (keyof typeof STATES)[];

/** `is visible|enabled|checked <target>`: `true` or `false`. */
function checking(resolve: Resolve): Command {
  return {
    async run(call, session) {
      const [what, target] = call.words;
      if (what === undefined) {
        return refused('Missing arguments for: is', `Usage: agent-browser is <${IS_WORDS.join('|')}> <selector>`);
      }
      if (!Object.hasOwn(STATES, what)) {
        return refused(`Unknown subcommand: ${what}`, `Valid options: ${IS_WORDS.join(', ')}`);
      }
      if (target === undefined) {
        return refused(`Missing arguments for: is ${what}`, `Usage: agent-browser is ${what} <selector>`);
      }
      const tab = await session.tabs.current();
      const state = await onElement(tab, await resolve(tab, target), STATES[what as keyof typeof STATES]);
      return printed(state === true ? 'true' : 'false');
    },
  };
}

/** The commands of this module, by name, with the elements found by `resolve`. */
export function inspectCommands(resolve: Resolve): Record<string, Command> {
  return {
    'get text': reading('text', resolve),
    'get html': reading('html', resolve),
    'get value': reading('value', resolve),
    'get attr': reading('attr', resolve),
    'get count': COUNTING,
    is: checking(resolve),
  };
}
