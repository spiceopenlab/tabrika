// Whether agents work through the relay now: an update restarts an idle relay at once instead of waiting for an agent to
// leave (the relay's own way to take newer code, `restartIfStale` in src/relay/relay.ts).
import { randomBytes } from 'node:crypto';
import { type Config, proofOf } from '../relay/config.ts';

/** How many agents are connected to the relay on this port, or undefined when nothing answers there as Tabrika's relay
 * (the token goes only to a relay that proves it holds it). */
export async function agentsAtWork(config: Config): Promise<number | undefined> {
  const base = `http://127.0.0.1:${config.port}`;
  try {
    const nonce = randomBytes(16).toString('hex');
    const proven = await fetch(`${base}/proof/${nonce}`, { signal: AbortSignal.timeout(2000) });
    const { proof } = (await proven.json().catch(() => ({}))) as { proof?: unknown };
    if (!proven.ok || proof !== proofOf(config.token, nonce)) return undefined;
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
