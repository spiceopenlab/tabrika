// Site permissions a pairing sets (0.18.0): whether its sites may use the computer's location, notifications, camera,
// microphone and clipboard. Chrome gives an extension's debugger none of CDP's permission commands, so background.ts
// sets the browser's own site settings (chrome.contentSettings) from the plans here. A setting is the browser profile's,
// for the person's own tabs on that site too, so a plan never changes one the person chose, names exact origins of the
// pairing's sites and nothing under them, and is kept with the pairing, which undoes it as it ends. Plain data and no
// browser call here, so the tests run it in Node.
import type { Site, SitePermissionChange, SitePermissionSetting, SitePermissionType } from './protocol.ts';

/** Every permission a pairing may set, as chrome.contentSettings names them. */
export const PERMISSION_TYPES: readonly SitePermissionType[] = [
  'location',
  'notifications',
  'camera',
  'microphone',
  'clipboard',
];

/** A site permission set for a pairing: on one origin (`https://crm.example.com:8443`), at `at` (ms since the epoch). */
export interface SitePermission {
  type: SitePermissionType;
  origin: string;
  setting: SitePermissionSetting;
  at: number;
}

/** A held pairing as these plans read it (grant-rules.ts `HeldGrant`). */
export interface PermissionGrant {
  id: string;
  agent: string;
  sites: readonly Site[];
  permissions?: readonly SitePermission[];
}

/** What the browser says of a permission on an origin now. */
export type CurrentSetting = Pick<SitePermission, 'type' | 'origin' | 'setting'>;

/** What the extension does with the browser's site settings, in order: every setting it made of these types dropped
 * (Chrome drops them by type alone), then these set, the last of two on one origin winning. */
export interface PermissionSteps {
  clear: SitePermissionType[];
  set: SitePermission[];
}

/** Whether an address is on one of these sites (grant-rules.ts `inSites`, which background.ts gives). */
type InSites = (sites: readonly Site[], url: string) => boolean;

/** The origin of a web address on one of these sites, or undefined. */
function originOn(sites: readonly Site[], url: string, inSites: InSites): string | undefined {
  try {
    const { protocol, origin } = new URL(url);
    return (protocol === 'http:' || protocol === 'https:') && inSites(sites, url) ? origin : undefined;
  } catch {
    return undefined;
  }
}

/** The origins a change is for: the one it names, which must be on one of the pairing's sites (checked here again: the
 * extension is what holds a pairing to them); with none, each of its sites over https and http, and the origins of its
 * open tabs (`tabUrls`), which name a subdomain or a port. Undefined for an origin off its sites. */
export function changedOrigins(
  sites: readonly Site[],
  origin: string | undefined,
  tabUrls: readonly string[],
  inSites: InSites,
): string[] | undefined {
  if (origin !== undefined) {
    const named = originOn(sites, origin, inSites);
    return named === undefined ? undefined : [named];
  }
  const open = tabUrls.map((url) => originOn(sites, url, inSites)).filter((each) => each !== undefined);
  return [...new Set([...sites.flatMap(({ host }) => [`https://${host}`, `http://${host}`]), ...open])];
}

/** The pattern of an origin's site setting: that scheme, host and port alone, never a subdomain. It always names the
 * port, the scheme's own included: a pattern with none covers every port of the host (Chrome 159). */
export function patternOf(origin: string): string {
  const { protocol, hostname, port } = new URL(origin);
  return `${protocol}//${hostname}:${port || (protocol === 'https:' ? 443 : 80)}/*`;
}

const same = (a: Pick<SitePermission, 'type' | 'origin'>, b: Pick<SitePermission, 'type' | 'origin'>): boolean =>
  a.type === b.type && a.origin === b.origin;

/** Every site permission of these pairings, oldest first: set in this order, the newest on an origin wins. */
const inOrder = (grants: readonly PermissionGrant[]): SitePermission[] =>
  grants.flatMap(({ permissions = [] }) => permissions).sort((a, b) => a.at - b.at);

/** What the person's own setting is called on the browser's page. */
const WORDS: Readonly<Record<SitePermissionSetting, string>> = { allow: 'Allow', block: 'Block', ask: 'Ask' };

/** A change of pairing `id`'s site permissions, on these origins, from the browser's settings now (`current`, one for
 * each permission and origin): the pairing's permissions as kept from here on, and those to set; or why nothing changes.
 * Where the person chose a setting, Allow or Block, a change to another one is refused whole, and one that already says
 * so needs nothing. A setting an earlier change of a live pairing made is no choice of the person's: it stood at Ask. */
export function permissionPlan(
  grants: readonly PermissionGrant[],
  id: string,
  { types, setting }: Extract<SitePermissionChange, { types: unknown }>,
  origins: readonly string[],
  current: readonly CurrentSetting[],
  now: number,
): { refused: string } | { permissions: SitePermission[]; set: SitePermission[] } {
  const grant = grants.find((each) => each.id === id);
  if (grant === undefined) return { refused: 'tabrika: this browser holds no live pairing with that id' };
  const made = inOrder(grants);
  // after every setting made so far, also when the clock went back
  const at = Math.max(now, ...made.map((each) => each.at + 1));
  const set: SitePermission[] = [];
  for (const type of types) {
    for (const origin of origins) {
      const wanted: SitePermission = { type, origin, setting, at };
      if (made.some((each) => same(each, wanted))) {
        set.push(wanted);
        continue;
      }
      const held = current.find((each) => same(each, wanted))?.setting;
      if (held === setting) continue;
      if (held !== 'ask') {
        const why =
          held === undefined
            ? 'the browser does not say what it is now'
            : `the person's own setting there is ${WORDS[held]}, which Tabrika never changes`;
        return { refused: `tabrika: ${grant.agent} may not change ${type} on ${origin}: ${why}` };
      }
      set.push(wanted);
    }
  }
  const kept = (grant.permissions ?? []).filter((each) => !set.some((other) => same(each, other)));
  return { permissions: [...kept, ...set], set };
}

/** The settings of these types as the pairings held now want them: what an ended pairing set is gone, and each live
 * one's stands again. */
export function restoredPermissions(
  grants: readonly PermissionGrant[],
  types: readonly SitePermissionType[],
): PermissionSteps {
  const set = inOrder(grants).filter(({ type }) => types.includes(type));
  return {
    clear: [...types],
    set: set.filter((each, at) => !set.slice(at + 1).some((later) => same(each, later))),
  };
}
