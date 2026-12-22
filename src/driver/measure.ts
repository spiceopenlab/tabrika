// `get box <target>` and `get styles <target>`, in agent-browser 0.45's words (test/driver/golden/b-get.txt): where an
// element is in the view, and every style it is drawn with, by name.
import { onElement } from './element-call.ts';
import { oneLine, printed, refused } from './output.ts';
import { resolve } from './refs.ts';
import type { Command } from './types.ts';

interface Box {
  x: number;
  y: number;
  width: number;
  height: number;
}

const BOX = `function () {
  const { x, y, width, height } = this.getBoundingClientRect();
  return { x, y, width, height };
}`;

const STYLES = `function () {
  const style = getComputedStyle(this);
  return Object.fromEntries([...style].sort().map((name) => [name, style.getPropertyValue(name)]));
}`;

/** A reading of one element: `get box` or `get styles`. What the page answers is `held` to its shape before it is
 * said: its scripts may have replaced what is asked. */
const reading = <T>(what: string, script: string, held: (value: T) => T, said: (value: T) => string[]): Command => ({
  async run(call, session) {
    const [, target] = call.words;
    if (target === undefined) {
      return refused(`Missing arguments for: get ${what}`, `Usage: agent-browser get ${what} <selector>`);
    }
    const tab = await session.tabs.current();
    const value = held((await onElement(tab, await resolve(tab, target), script)) as T);
    return { ...printed(...said(value)), data: value };
  },
});

export const MEASURES: Readonly<Record<string, Command>> = {
  'get box': reading<Box>(
    'box',
    BOX,
    (box) => ({ x: Number(box?.x), y: Number(box?.y), width: Number(box?.width), height: Number(box?.height) }),
    ({ x, y, width, height }) => [`x:      ${x}`, `y:      ${y}`, `width:  ${width}`, `height: ${height}`],
  ),
  'get styles': reading<Record<string, string>>(
    'styles',
    STYLES,
    (styles) => Object.fromEntries(Object.entries(styles ?? {}).map(([name, value]) => [oneLine(name), String(value)])),
    (styles) => Object.entries(styles).map(([name, value]) => `${name}: ${oneLine(value)}`),
  ),
};
