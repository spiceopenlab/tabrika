// A copy of the extension from the store (0.29.0), or that a policy or another program put in the browser: one the browser
// updates, never the folder (extension/src/store-copy.ts). So it is of another version than the relay for days on end, is asked for no reload, and is served for as long as both speak the same messages. The
// number of those, `PROTOCOL` (extension/src/protocol.ts), says so; the version says nothing.
import { PROTOCOL } from '../../extension/src/protocol.ts';

/** The protocols this relay speaks. When `PROTOCOL` goes up, the older number stays here for as long as the relay still
 * reads and sends its messages: the store takes days to bring a new copy to everyone. */
export const SPOKEN: readonly number[] = [PROTOCOL];

/** A copy from the store, as the relay and `/status` hold it. `update`: what must be updated before the two speak the
 * same messages again, the extension or Tabrika on its computer; absent while they do, and the browser is then served. */
export interface StoreCopy {
  update?: 'extension' | 'tabrika';
}

/** What a hello says of the store: undefined for the folder's copy, which reloads itself, and for one that does not say.
 * A store copy that names no protocol is served, as every extension was before there was one. */
export function storeCopyIn({ store, protocol }: { store?: unknown; protocol?: unknown }): StoreCopy | undefined {
  if (store !== true) return undefined;
  if (typeof protocol !== 'number' || SPOKEN.includes(protocol)) return {};
  return { update: protocol > Math.max(...SPOKEN) ? 'tabrika' : 'extension' };
}

/** What the person waits for, or does, in a browser whose store copy the relay does not speak with. */
export function storeAsk(browser: string, update: NonNullable<StoreCopy['update']>): string {
  const copy = `Tabrika in ${browser} came from the store, or from who manages that browser,`;
  return update === 'extension'
    ? `${copy} and is older than Tabrika on its computer can work with. It works again once the browser has its update: ` +
        'the browser fetches that by itself, and may put it in place only when it restarts.'
    : `${copy} and is newer than Tabrika on its computer can work with: run \`tabrika update\` there.`;
}
