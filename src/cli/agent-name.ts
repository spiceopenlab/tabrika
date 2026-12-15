import { createHash } from 'node:crypto';

/**
 * Each caller is one agent, with its own browser session and tabs: the Claude Code session, else the herdr pane, else
 * the folder it runs in. TABRIKA_AGENT overrides it, e.g. one per parallel subagent.
 */
export function agentName(env: NodeJS.ProcessEnv, cwd: string): string {
  const short = (text: string) => createHash('sha256').update(text).digest('hex').slice(0, 8);
  const id =
    env.TABRIKA_AGENT ||
    env.CLAUDE_CODE_SESSION_ID?.slice(0, 8) ||
    (env.HERDR_PANE_ID ? short(`${env.HERDR_SOCKET_PATH ?? ''}${env.HERDR_PANE_ID}`) : short(cwd));
  return `tabrika-${id}`.replace(/[^A-Za-z0-9_-]/g, '-').slice(0, 64);
}
