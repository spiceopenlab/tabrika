// The Tabrika version a pairing was made under, and what it opens. The person allows a pairing on the rules of that day,
// so one made earlier keeps them until it ends: a power a later version adds is for pairings made from it on.
import { compare } from '../version/version.ts';

/** The first version whose pairings get a sign-in cookie's value on a site they may change (cookies.ts), use the copy,
 * cut and paste keys (grant.ts), set their sites' permissions (permissions.ts), and open a local address they keep
 * (pairing.ts ends an earlier one that names one). */
export const SITE_POWERS_SINCE = '0.18.0';

/** Whether a pairing made under this Tabrika version was made under `since` or later. A record with no version, or one
 * that cannot be read, was made earlier. */
export function madeSince(version: string | undefined, since: string): boolean {
  if (version === undefined) return false;
  try {
    return compare(version, since) >= 0;
  } catch {
    return false;
  }
}
