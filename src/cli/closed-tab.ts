// What a command says when a tab of its agent's closed though neither the agent nor Tabrika closed it: the person did,
// or the page closed itself. An agent left with no tab would get a new empty one, and take about:blank for the site's
// page: its next command says so instead, and does not run. The relay counts those tabs (src/relay/closed-tabs.ts), and
// `agents/<agent>.closed` keeps the last one told, so that each is said once.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { commandName } from '../driver/args.ts';
import type { RelayStatus } from '../relay/relay.ts';

const CLOSED = 'was closed in the browser, perhaps by the person.';
const ONE = `tabrika: your tab ${CLOSED}`;
const ONE_OF = `tabrika: one of your tabs ${CLOSED}`;
const OPEN_AGAIN = '`tabrika open <url>` opens a page again.';

/** The line of these in what a command wrote beside its answer: `tabrika mcp` gives an agent the answer alone. */
export function closedTabLine(stderr: string): string | undefined {
  return stderr.split('\n').find((line) => line.startsWith(ONE) || line.startsWith(ONE_OF));
}

/** Commands that go to an address. */
const OPENS = new Set(['open', 'goto', 'navigate']);
/** Commands on the agent's session, or on Tabrika's own words: no page is read or changed. */
const APART = new Set(['session', 'skills', 'close', 'quit', 'exit']);
/** Commands that are one or the other by their words. */
const BY_WORDS = new Set(['tab', 'read', 'batch']);

type Kind = 'opens' | 'drives' | 'apart';

/** What a command is to the agent's page: it `opens` one, it `drives` the one there, or it needs none (`apart`). The
 * driver's commands, which know the flags that take a value, are loaded for this alone. */
export async function kindOf(argv: readonly string[]): Promise<Kind> {
  const name = commandName(argv) ?? '';
  if (OPENS.has(name)) return 'opens';
  if (APART.has(name)) return 'apart';
  if (!BY_WORDS.has(name)) return 'drives';
  const { wordsOf } = await import('../driver/commands.ts');
  const { words } = wordsOf(argv);
  const [first] = words;
  if (name === 'batch') return kindOfBatch(words);
  if (name === 'read') return first === undefined ? 'drives' : 'apart'; // of an address: the tab stays as it is
  if (first === 'new') return 'opens';
  return first === undefined || first === 'list' ? 'apart' : 'drives';
}

/** A batch is what the first of its commands that opens a page or drives it is. One that has its commands on stdin, which
 * is the driver's to read, may drive it. */
async function kindOfBatch(commands: readonly string[]): Promise<Kind> {
  if (commands.length === 0) return 'drives';
  const { shellWords } = await import('../driver/batch-json.ts');
  for (const command of commands.map(shellWords)) {
    const kind = command.length === 0 ? 'apart' : await kindOf(command);
    if (kind !== 'apart') return kind;
  }
  return 'apart';
}

/** What to say of the closed tab, and whether the command stops there. */
export interface ClosedTab {
  line: string;
  stops: boolean;
}

/** What an agent was told, as `agents/<agent>.closed` keeps it. */
interface Told {
  /** The relay's run and the agent's pairing, if any: the numbers begin again with either. */
  of: string;
  /** The number of the last closed tab it was told of. */
  last: number;
  /** When, by this computer's clock. */
  at: number;
}

export interface ClosedTabsOptions {
  home: string;
  agent: string;
  /** The pairing the agent works by, if any. */
  pairing: string | undefined;
  argv: readonly string[];
}

export class ClosedTabs {
  private readonly file: string;
  private readonly options: ClosedTabsOptions;
  /** What this command told of itself. */
  private told: Told | undefined;

  constructor(options: ClosedTabsOptions) {
    this.options = options;
    this.file = join(options.home, 'agents', `${options.agent}.closed`);
  }

  /** What the relay's answer says of a tab that closed, once: nothing when it was told, by this command or an earlier
   * one, and nothing from a relay older than 0.28.2. `during`: the command had begun when it closed. */
  async heard({ started, agent }: RelayStatus, during = false): Promise<ClosedTab | undefined> {
    const closed = agent?.closed;
    if (closed === undefined) return undefined;
    const now: Told = { of: `${started ?? ''} ${this.options.pairing ?? ''}`, last: closed.last, at: Date.now() };
    if (covers(this.told, now) || covers(this.earlier(), now)) return undefined;
    const said = await this.lineOf(closed.left, during);
    this.told = now;
    mkdirSync(dirname(this.file), { recursive: true, mode: 0o700 });
    writeFileSync(this.file, JSON.stringify(now));
    return said;
  }

  /** The line for an agent with so many tabs left, or for one whose browser did not say in time. */
  private async lineOf(left: number | undefined, during: boolean): Promise<ClosedTab> {
    if (left === undefined) return { line: ONE, stops: false };
    if (left > 0) return { line: `${ONE_OF} \`tabrika tab list\` shows the others.`, stops: false };
    const kind = await kindOf(this.options.argv);
    if (kind === 'opens') return { line: ONE, stops: false };
    // said here though it needs no page: it may leave an empty tab, which the next command would take for the page
    if (kind === 'apart') return { line: `${ONE} ${OPEN_AGAIN}`, stops: false };
    return { line: `${ONE} ${during ? 'This command was cut off.' : 'Nothing ran.'} ${OPEN_AGAIN}`, stops: true };
  }

  /** What an earlier command told. One of since this command began is another's of the same moment: this one's agent may
   * read its answer alone, so it says it too. */
  private earlier(): Told | undefined {
    try {
      const told = JSON.parse(readFileSync(this.file, 'utf8')) as Told;
      return told.at >= performance.timeOrigin && told.at <= Date.now() ? undefined : told;
    } catch {
      return undefined; // none, or not one
    }
  }
}

/** Whether what was told covers a closed tab: the numbers of an agent only grow while the relay runs. */
const covers = (told: Told | undefined, { of, last }: Told): boolean =>
  told !== undefined && told.of === of && told.last >= last;
