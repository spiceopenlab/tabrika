// An agent's command that survives a lost connection: the relay restarting, the browser reloading its extension, a tab's
// debugging cut. The command reconnects up to ten times, each waiting longer (as Claude Code reconnects), about 30
// seconds in all; the agent's tabs stay open in the browser and the relay gives back their look (memory.ts), so the agent
// resumes where it was without knowing.

/** agent-browser's errors when the relay, the browser or the tab's debugging went away. */
export const CONNECTION_LOST =
  /CDP connection|connection (closed|reset|refused)|not connected|no browser is connected|Target closed|detached|no response came back|server response: 503/i;
/** The errors that say the command never reached the page: it may then run again. A connection that closed or was lost
 * is not one of them: it may have closed after the click reached the page. Read at the start of the error alone
 * (`errorOf`): further on it may give a page's words, and a page can say "not connected" too. */
const NOT_SENT =
  /^(?:Auto-launch failed: )?(?:CDP connection failed: .*(?:connection refused|server response: 503)|connection refused|(?:browser )?not connected|no browser is connected|server response: 503)/i;
/** The extension's words on a page another extension keeps putting its frame into (extension/src/background.ts
 * `keepsPutting`), after the browser's when a command was dropped there: the connection is there, and no other try gets
 * past the frame. Read at the start of the error alone, like NOT_SENT. */
const HELD =
  /^(?:Auto-launch failed: )?(?:CDP connection failed: )?(?:CDP error \([\w.]+\): )?(Detached while handling command\. )?tabrika: another extension \([^)]*\) keeps putting its frame into this page/;
/** Never run again by itself: some of its steps may have reached the page before one failed. */
const BATCH = 'batch';
/** How long each try waits before reconnecting. */
export const RECONNECT_WAITS_MS = [250, 500, 1000, 2000, 3000, 4000, 5000, 5000, 5000, 5000];
/** Commands that only read the page or go to an address: safe to run again once the connection is back. */
const REPEATABLE = new Set(['open', 'goto', 'navigate', 'read', 'snapshot', 'screenshot', 'pdf', 'get', 'is', 'wait']);

export interface Result {
  status: number;
  stdout: string;
  stderr: string;
}

export interface Connection {
  /** Runs one agent-browser command in the agent's session. */
  run(args: string[]): Result | Promise<Result>;
  /** Whether the relay answers with a browser connected, after asking launchd to start it. */
  relayUp(): Promise<boolean>;
  /** What to say when the agent's last tab closed during the command (closed-tab.ts): it would run again on a new, empty
   * one. */
  tabClosed?(): Promise<string | undefined>;
  /** Drops the session's connection and opens a new one; the agent's tabs stay open. */
  reconnect(): void | Promise<void>;
  /** What to say when the connection waits for the person's word, which no other try gets past (not-allowed.ts); after
   * how many tries. */
  notAllowed?(said: string, tries: number): Promise<string | undefined>;
  /** A line of Tabrika's own as this terminal takes it. What agent-browser said, which may hold a page's words, is
   * given on as it is. */
  own?(line: string): string;
  sleep(ms: number): Promise<void>;
}

/** What the driver itself says went wrong: the first line it marks as an error, or the `error` of its `--json`. */
function errorOf({ stdout, stderr }: Result): string {
  const lines = stderr.split('\n');
  const line = lines.find((each) => each.startsWith('✗ ')) ?? lines.find((each) => each.trim() !== '');
  if (line !== undefined) return line.replace(/^✗ /, '');
  try {
    const { error } = JSON.parse(stdout) as { error?: unknown };
    return typeof error === 'string' ? error : '';
  } catch {
    return '';
  }
}

const lost = ({ status, stdout, stderr }: Result): boolean => status !== 0 && CONNECTION_LOST.test(stdout + stderr);

/** Runs the command, and on a lost connection reconnects and runs it again when that is safe: a command that only
 * reads or goes to an address, or one that never reached the page. A click or a key that may have reached it, and a
 * batch, is not repeated blindly: the agent gets its connection back and a word to check the page. A name the person
 * has not allowed is told so at once, and so is a page another extension holds, or an agent whose last tab closed. */
export async function runResuming(argv: string[], connection: Connection): Promise<Result> {
  const command = argv.find((arg) => !arg.startsWith('-')) ?? '';
  const own = (line: string): string => connection.own?.(line) ?? line;
  let result = await connection.run(argv);
  for (const [tries, wait] of RECONNECT_WAITS_MS.entries()) {
    if (!lost(result)) return result;
    const why = await connection.notAllowed?.(result.stdout + result.stderr, tries + 1);
    if (why !== undefined) return { ...result, stderr: `${own(why)}\n` };
    const again = !argv.includes(BATCH) && (REPEATABLE.has(command) || NOT_SENT.test(errorOf(result)));
    const held = HELD.exec(errorOf(result));
    if (held !== null && (again || held[1] === undefined)) return result;
    await connection.sleep(wait);
    if (!(await connection.relayUp())) continue; // the relay is restarting: wait longer
    const closed = await connection.tabClosed?.();
    if (closed !== undefined) return { status: 3, stdout: '', stderr: `${own(closed)}\n` };
    await connection.reconnect();
    if (!again) {
      return {
        ...result,
        stderr: `${result.stderr}tabrika: the connection dropped during the command and is back. Check the page before trying again.\n`,
      };
    }
    result = await connection.run(argv);
  }
  if (!lost(result)) return result;
  return {
    ...result,
    stderr: `${result.stderr}${own(`tabrika: the browser did not come back after ${RECONNECT_WAITS_MS.length} tries (about 30 s). Run \`tabrika status\`.`)}\n`,
  };
}
