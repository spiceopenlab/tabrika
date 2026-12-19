// Whether agents work through the relay now: an update restarts an idle relay at once instead of waiting for an agent to
// leave (the relay's own way to take newer code, `restartIfStale` in src/relay/relay.ts).
import { randomBytes } from 'node:crypto';
import { type Config, proofOf } from '../relay/config.ts';

/** What answers on the relay's port: the number of agents connected to a relay that proves it holds the token (the
 * token goes only to such a relay); `unproven` when something answers but proves nothing (a relay older than 0.11.0,
 * whose proof this code refuses, or another program); undefined when nothing answers in time, or the relay's status
 * cannot be read. */
export async function relayAtWork(config: Config): Promise<number | 'unproven' | undefined> {
  const base = `http://127.0.0.1:${config.port}`;
  try {
    const nonce = randomBytes(16).toString('hex');
    const proven = await fetch(`${base}/proof/${nonce}`, { signal: AbortSignal.timeout(2000) });
    const { proof } = (await proven.json().catch(() => ({}))) as { proof?: unknown };
    if (!proven.ok || proof !== proofOf(config.token, nonce)) return 'unproven';
    const response = await fetch(`${base}/status`, {
      headers: { authorization: `Bearer ${config.token}` },
      signal: AbortSignal.timeout(2000),
    });
    if (!response.ok) return undefined;
    const { agents } = (await response.json()) as { agents?: unknown };
    return typeof agents === 'number' ? agents : undefined;
  } catch {
    return undefined;
  }
}

/** How many agents are connected to the relay on this port, or undefined when nothing answers there as Tabrika's relay
 * (the token goes only to a relay that proves it holds it). */
export async function agentsAtWork(config: Config): Promise<number | undefined> {
  const atWork = await relayAtWork(config);
  return typeof atWork === 'number' ? atWork : undefined;
}

/** Whether an update leaves the relay running until its agents leave (`relayAtWork`): while it says agents are
 * connected, and while it does not answer in time, as a relay at work may answer late. A relay that answers but proves
 * nothing (one older than 0.11.0) restarts at once: this code cannot reach it, so its agents are cut off already, and
 * waiting would keep it on its old code until an agent leaves, which on an idle computer may be never. */
export function relayBusy(atWork: number | 'unproven' | undefined): boolean {
  return atWork === undefined || (atWork !== 'unproven' && atWork > 0);
}
