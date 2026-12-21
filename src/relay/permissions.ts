// Site permissions (0.18.0): whether a page may use the computer's location, notifications, camera, microphone or
// clipboard. A pairing made on 0.18.0 or later sets them for its own sites, with the commands Chrome gives a browser's
// own debugger (`Browser.setPermission`, `Browser.grantPermissions`, `Browser.resetPermissions`). Chrome has none of
// them for an extension's debugger, so the relay reads the command here, and the extension sets it with the browser's
// site settings (extension/src/site-permissions.ts): it checks the sites again, never changes a setting the person
// chose, and undoes what it set as the pairing ends. Every other agent is refused them by name.
import type {
  Site,
  SitePermissionChange,
  SitePermissionSetting,
  SitePermissionType,
} from '../../extension/src/protocol.ts';
import type { Params } from './cdp.ts';
import { SITE_POWERS_SINCE } from './made-since.ts';
import { covers } from './site-names.ts';

export const PERMISSION_METHODS: ReadonlySet<string> = new Set([
  'Browser.grantPermissions',
  'Browser.setPermission',
  'Browser.resetPermissions',
]);

/** The permissions a pairing sets, by each name CDP gives them: `Browser.grantPermissions`'s own (`videoCapture`) and
 * the web's (`camera`), which `Browser.setPermission` takes. */
const TYPES: ReadonlyMap<unknown, SitePermissionType> = new Map<unknown, SitePermissionType>([
  ['geolocation', 'location'],
  ['notifications', 'notifications'],
  ['videoCapture', 'camera'],
  ['camera', 'camera'],
  ['audioCapture', 'microphone'],
  ['microphone', 'microphone'],
  ['clipboardReadWrite', 'clipboard'],
  ['clipboardSanitizedWrite', 'clipboard'],
  ['clipboard-read', 'clipboard'],
  ['clipboard-write', 'clipboard'],
]);
const TYPE_NAMES = 'geolocation, notifications, camera, microphone, clipboard-read and clipboard-write';

/** What `Browser.setPermission` sets, by CDP's name for it. */
const SETTINGS: ReadonlyMap<unknown, SitePermissionSetting> = new Map<unknown, SitePermissionSetting>([
  ['granted', 'allow'],
  ['denied', 'block'],
  ['prompt', 'ask'],
]);

/** Why an agent that sets no site's permissions is refused these methods: one with the relay token, or a pairing made
 * before 0.18.0 (`paired`). */
export const permissionsClosed = (method: string, paired: boolean): string =>
  paired
    ? `tabrika: ${method} is blocked: a pairing made before Tabrika ${SITE_POWERS_SINCE} never changes a site's permissions; ask the person for a new pairing`
    : `tabrika: ${method} is blocked: an agent with the relay token never changes a site's permissions; a paired agent does, on its own sites`;

/** What the agent is told when the browser's extension is older than the relay and knows no such change. */
export const extensionTooOld = (method: string): string =>
  `tabrika: ${method} did not run: the Tabrika extension in this browser is older than ${SITE_POWERS_SINCE}; reload it on the browser's extensions page`;

/** A pairing's permission command as the extension takes it, or why it is refused: it names the permissions Tabrika
 * sets, no other browser context, and an origin on one of the pairing's sites, or none, for each of them. */
export function permissionChange(
  { agent, sites }: { readonly agent: string; readonly sites: readonly Site[] },
  method: string,
  params: Params,
): { change: SitePermissionChange } | { refused: string } {
  const refused = (why: string) => ({ refused: `tabrika: ${agent} may not use ${method} ${why}` });
  if (params.browserContextId !== undefined) {
    return refused('with browserContextId in a pairing scoped to sites: it works in this profile alone');
  }
  if (params.embeddedOrigin !== undefined) return refused('with embeddedOrigin: name the site as origin');
  if (method === 'Browser.resetPermissions') return { change: { reset: true } };
  const { permission } = params;
  const named: unknown[] =
    method === 'Browser.setPermission'
      ? [typeof permission === 'object' && permission !== null ? (permission as { name?: unknown }).name : undefined]
      : Array.isArray(params.permissions)
        ? params.permissions
        : [];
  if (named.length === 0) return refused('without a list of permissions');
  const types = new Set<SitePermissionType>();
  for (const name of named) {
    const type = TYPES.get(name);
    if (type === undefined) {
      return refused(`for ${typeof name === 'string' ? name : 'that permission'}: Tabrika sets ${TYPE_NAMES} alone`);
    }
    types.add(type);
  }
  const setting = method === 'Browser.setPermission' ? SETTINGS.get(params.setting) : 'allow';
  if (setting === undefined) return refused('with that setting: it is granted, denied or prompt');
  const { origin } = params;
  if (origin === undefined || origin === '') return { change: { types: [...types], setting } };
  const web = webOrigin(origin);
  if (web === undefined || !sites.some(({ host }) => covers(host, web.host))) {
    const list = sites.map(({ host }) => host).join(', ');
    return refused(`for ${web?.host ?? 'that origin'}: its sites are ${list}`);
  }
  return { change: { types: [...types], setting, origin: web.origin } };
}

/** The origin of a web address and its host, as the browser reads them; undefined for any other. */
function webOrigin(value: unknown): { origin: string; host: string } | undefined {
  if (typeof value !== 'string') return undefined;
  try {
    const { protocol, origin, hostname } = new URL(value);
    if (protocol !== 'http:' && protocol !== 'https:') return undefined;
    return { origin, host: hostname.replace(/\.$/, '') };
  } catch {
    return undefined;
  }
}
