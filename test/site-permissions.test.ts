// Site permissions (0.18.0): what a pairing asks of them (src/relay/permissions.ts), and what the extension sets, keeps
// and undoes in the browser's own site settings (extension/src/site-permissions.ts).
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { heldGrantsIn, inSites } from '../extension/src/grant-rules.ts';
import type { Site, SitePermissionSetting, SitePermissionType } from '../extension/src/protocol.ts';
import {
  type CurrentSetting,
  changedOrigins,
  PERMISSION_TYPES,
  type PermissionGrant,
  patternOf,
  permissionPlan,
  restoredPermissions,
  type SitePermission,
} from '../extension/src/site-permissions.ts';
import { madeSince } from '../src/relay/made-since.ts';
import type { Pairings } from '../src/relay/pairing.ts';
import { permissionChange } from '../src/relay/permissions.ts';
import { CRM, connected, MAIL, scoped, type TestRelay, tabOf, until, withRelay } from './helpers.ts';

const SITES = [CRM, MAIL];
const NOW = Date.parse('2026-12-18T05:00:00Z');
const store = (relay: TestRelay) => (relay.relay as unknown as { pairings: Pairings }).pairings;

const asked = (method: string, params: Record<string, unknown>, sites: readonly Site[] = SITES) =>
  permissionChange({ agent: 'my-agent', sites }, method, params);
const refusedOf = (answer: ReturnType<typeof asked>): string => ('refused' in answer ? answer.refused : 'taken');

describe('what a pairing asks of its site permissions', () => {
  it('reads each permission by the names CDP and the web give it', () => {
    for (const [name, type] of [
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
    ] as const) {
      const change = { types: [type], setting: 'allow' };
      assert.deepEqual(asked('Browser.grantPermissions', { permissions: [name] }), { change }, name);
      const permission = { name };
      assert.deepEqual(asked('Browser.setPermission', { permission, setting: 'granted' }), { change }, name);
    }
    assert.deepEqual(
      asked('Browser.grantPermissions', { permissions: ['camera', 'videoCapture', 'audioCapture'] }),
      { change: { types: ['camera', 'microphone'], setting: 'allow' } },
      'each once',
    );
  });

  it('sets granted, denied and prompt, on one origin of its sites or on all of them, and undoes them all', () => {
    const permission = { name: 'notifications' };
    for (const [setting, wanted] of [
      ['granted', 'allow'],
      ['denied', 'block'],
      ['prompt', 'ask'],
    ] as const) {
      assert.deepEqual(
        asked('Browser.setPermission', { permission, setting, origin: 'https://App.crm.example.com:8443/x' }),
        { change: { types: ['notifications'], setting: wanted, origin: 'https://app.crm.example.com:8443' } },
      );
    }
    assert.deepEqual(asked('Browser.resetPermissions', {}), { change: { reset: true } });
  });

  it('refuses by name a permission it does not set, another browser context, and an origin off its sites', () => {
    const only =
      'Tabrika sets geolocation, notifications, camera, microphone, clipboard-read and clipboard-write alone';
    assert.equal(
      refusedOf(asked('Browser.grantPermissions', { permissions: ['geolocation', 'midiSysex'] })),
      `tabrika: my-agent may not use Browser.grantPermissions for midiSysex: ${only}`,
    );
    for (const method of ['Browser.grantPermissions', 'Browser.setPermission', 'Browser.resetPermissions']) {
      assert.equal(
        refusedOf(asked(method, { browserContextId: 'B1', permissions: ['geolocation'] })),
        `tabrika: my-agent may not use ${method} with browserContextId in a pairing scoped to sites: it works in this profile alone`,
      );
    }
    for (const [origin, named] of [
      ['https://news.example.org', 'news.example.org'],
      ['https://example.com', 'example.com'],
      ['https://notcrm.example.com', 'notcrm.example.com'],
      ['file:///etc', 'that origin'],
      ['*', 'that origin'],
    ] as const) {
      assert.equal(
        refusedOf(asked('Browser.grantPermissions', { permissions: ['geolocation'], origin })),
        `tabrika: my-agent may not use Browser.grantPermissions for ${named}: its sites are crm.example.com, mail.example.com`,
      );
    }
    for (const [method, params, said] of [
      ['Browser.setPermission', { permission: { name: 'camera' }, setting: 'maybe' }, /with that setting/],
      ['Browser.setPermission', { setting: 'granted' }, /for that permission/],
      ['Browser.setPermission', { permission: { name: 'camera' }, embeddedOrigin: 'https://a.example' }, /embedded/],
      ['Browser.grantPermissions', {}, /without a list of permissions/],
    ] as const) {
      assert.match(refusedOf(asked(method, params)), said);
    }
    const nas = asked('Browser.grantPermissions', { permissions: ['camera'], origin: 'http://x.nas' }, [
      { host: 'nas', write: false },
    ]);
    assert.match(refusedOf(nas), /for x\.nas: its sites are nas$/, 'a name with no dot is held exactly');
  });

  it('counts a pairing by the version it was made under', () => {
    for (const [version, open] of [
      [undefined, false],
      ['0.17.9', false],
      ['0.18.0', true],
      ['1.0.0', true],
      ['not a version', false],
    ] as const) {
      assert.equal(madeSince(version, '0.18.0'), open, String(version));
    }
  });
});

describe('site permissions through the relay', () => {
  const GEO = { permissions: ['geolocation'] };

  it('asks the extension, in a pairing made from 0.18.0 on, with a tab or with none, and refuses an older one', () =>
    withRelay({}, async (ctx) => {
      const { link, token } = await scoped(ctx);
      const mine = await connected(ctx, token);
      const { sessionId, tab } = await tabOf(ctx, mine);
      assert.deepEqual(await mine.run('Browser.grantPermissions', GEO), {});
      assert.deepEqual(await mine.run('Browser.resetPermissions', {}, sessionId), {});
      const change = { types: ['location'], setting: 'allow' };
      assert.deepEqual(
        ctx.brave.sent('sitePermission').map((request) => [request.pairing, request.change]),
        [
          [link.id, change],
          [link.id, { reset: true }],
        ],
      );
      assert.deepEqual(
        ctx.brave.sent('command').filter(({ method }) => method.startsWith('Browser.')),
        [],
        'no debugger command',
      );
      const off = await mine.call('Browser.grantPermissions', { ...GEO, origin: 'https://news.example.org' });
      assert.match(String(off.error?.message), /for news\.example\.org: its sites are crm\.example\.com, mail/);
      ctx.brave.permissionAnswer = { refused: "tabrika: my-agent may not change location: the person's own" };
      assert.equal(
        (await mine.call('Browser.grantPermissions', GEO)).error?.message,
        "tabrika: my-agent may not change location: the person's own",
      );
      ctx.brave.permissionAnswer = undefined;
      assert.equal(
        (await mine.call('Browser.grantPermissions', GEO)).error?.message,
        "tabrika: Browser.grantPermissions did not run: the Tabrika extension in this browser is older than 0.18.0; reload it on the browser's extensions page",
      );
      ctx.brave.permissionAnswer = {};
      ctx.brave.send({ event: 'tabUpdated', target: { ...tab, url: 'https://news.example.org/landing' } });
      await until(
        async () =>
          (await mine.call('Browser.grantPermissions', GEO, sessionId)).error?.message.includes(
            'in a tab outside its sites (news.example.org)',
          ) || undefined,
        'refused in a tab outside its sites',
      );
      mine.close();
      const pairing = store(ctx.relay).live(link.id);
      assert.ok(pairing !== undefined);
      pairing.version = '0.17.0';
      const older = await connected(ctx, token);
      const before = ctx.brave.sent('sitePermission').length;
      for (const method of ['Browser.setPermission', 'Browser.grantPermissions', 'Browser.resetPermissions']) {
        assert.equal(
          (await older.call(method, GEO)).error?.message,
          `tabrika: ${method} is blocked: a pairing made before Tabrika 0.18.0 never changes a site's permissions; ask the person for a new pairing`,
        );
      }
      const certificates = await older.call('Security.setIgnoreCertificateErrors', { ignore: true });
      assert.match(String(certificates.error?.message), /certificate checks$/);
      assert.equal(ctx.brave.sent('sitePermission').length, before);
      older.close();
    }));
});

describe("what the extension sets in the browser's site settings", () => {
  const ID = 'P'.repeat(22);
  const OTHER = 'Q'.repeat(22);
  const pairing = (over: Partial<PermissionGrant> = {}): PermissionGrant => ({
    id: ID,
    agent: 'my-agent',
    sites: SITES,
    ...over,
  });
  const CRM_ORIGIN = 'https://crm.example.com';
  const made = (
    type: SitePermissionType,
    origin: string,
    setting: SitePermissionSetting,
    at: number,
  ): SitePermission => ({ type, origin, setting, at });
  const saying = (setting: SitePermissionSetting, origin = CRM_ORIGIN): CurrentSetting => ({
    type: 'location',
    origin,
    setting,
  });
  const allow = { types: ['location'] as SitePermissionType[], setting: 'allow' as const };

  it('names the origin it was given on its sites, or each site and its open pages there, never a subdomain pattern', () => {
    assert.deepEqual(changedOrigins(SITES, 'https://app.crm.example.com', [], inSites), [
      'https://app.crm.example.com',
    ]);
    for (const origin of ['https://news.example.org', 'https://example.com', 'chrome://settings', 'crm.example.com']) {
      assert.equal(changedOrigins(SITES, origin, [], inSites), undefined, origin);
    }
    const tabs = ['https://app.crm.example.com:8443/x', 'about:blank', 'https://news.example.org/', '', CRM_ORIGIN];
    const sites = [CRM, { host: '[fd00::1]', write: false }];
    assert.deepEqual(changedOrigins(sites, undefined, tabs, inSites), [
      CRM_ORIGIN,
      'http://crm.example.com',
      'https://[fd00::1]',
      'http://[fd00::1]',
      'https://app.crm.example.com:8443',
    ]);
    // a pattern with no port covers every port of the host
    assert.equal(patternOf(CRM_ORIGIN), 'https://crm.example.com:443/*');
    assert.equal(patternOf('http://nas'), 'http://nas:80/*');
    assert.equal(patternOf('http://192.168.1.10:8080'), 'http://192.168.1.10:8080/*');
    assert.equal(patternOf('https://[fd00::1]'), 'https://[fd00::1]:443/*');
  });

  it('sets what stands at Ask and keeps it with the pairing', () => {
    const grant = pairing();
    const set = [made('location', CRM_ORIGIN, 'allow', NOW)];
    assert.deepEqual(permissionPlan([grant], ID, allow, [CRM_ORIGIN], [saying('ask')], NOW), {
      permissions: set,
      set,
    });
    assert.deepEqual(permissionPlan([grant], ID, allow, [CRM_ORIGIN], [saying('allow')], NOW), {
      permissions: [],
      set: [],
    });
  });

  it('never changes a setting the person chose, and then changes nothing of the ask', () => {
    const http = 'http://crm.example.com';
    for (const [current, setting, word] of [
      ['block', 'allow', 'Block'],
      ['allow', 'block', 'Allow'],
      ['block', 'ask', 'Block'],
    ] as const) {
      const now = [saying('ask', http), saying(current)];
      assert.deepEqual(
        permissionPlan([pairing()], ID, { ...allow, setting }, [http, CRM_ORIGIN], now, NOW),
        {
          refused: `tabrika: my-agent may not change location on https://crm.example.com: the person's own setting there is ${word}, which Tabrika never changes`,
        },
        `${current} to ${setting}`,
      );
    }
    assert.match(JSON.stringify(permissionPlan([pairing()], ID, allow, [CRM_ORIGIN], [], NOW)), /does not say/);
    assert.ok('refused' in permissionPlan([], ID, allow, [CRM_ORIGIN], [saying('ask')], NOW), 'no live pairing');
  });

  it("changes again what a live pairing set, its own or another's, the newest winning", () => {
    const first = pairing({ permissions: [made('location', CRM_ORIGIN, 'allow', NOW)] });
    const block = { ...allow, setting: 'block' as const };
    // what it set reads Allow in the browser: not the person's choice
    const again = permissionPlan([first], ID, block, [CRM_ORIGIN], [saying('allow')], NOW);
    const set = [made('location', CRM_ORIGIN, 'block', NOW + 1)];
    assert.deepEqual(again, { permissions: set, set }, 'in place of the one before');
    const second = pairing({ id: OTHER, agent: 'other-agent' });
    const theirs = permissionPlan([first, second], OTHER, allow, [CRM_ORIGIN], [saying('allow')], NOW - 60_000);
    const kept = [made('location', CRM_ORIGIN, 'allow', NOW + 1)];
    assert.deepEqual(theirs, { permissions: kept, set: kept }, 'kept as its own, also when the clock went back');
  });

  it('undoes what an ended pairing set, and sets the others again', () => {
    const live = pairing({
      id: OTHER,
      permissions: [
        made('location', CRM_ORIGIN, 'block', NOW),
        made('location', CRM_ORIGIN, 'allow', NOW + 5),
        made('camera', CRM_ORIGIN, 'allow', NOW + 1),
      ],
    });
    assert.deepEqual(restoredPermissions([live], ['location', 'microphone']), {
      clear: ['location', 'microphone'],
      set: [made('location', CRM_ORIGIN, 'allow', NOW + 5)],
    });
    assert.deepEqual(restoredPermissions([], PERMISSION_TYPES), {
      clear: ['location', 'notifications', 'camera', 'microphone', 'clipboard'],
      set: [],
    });
  });

  it('keeps with a pairing only the permissions it reads as its own, as the worker starts', () => {
    const good = made('location', CRM_ORIGIN, 'allow', NOW);
    const stored = {
      id: ID,
      agent: 'my-agent',
      sites: SITES,
      until: '2026-12-18T06:45:00.000Z',
      firstId: 1000,
      tabIds: [],
      permissions: [
        good,
        { ...good, origin: 'https://news.example.org' },
        { ...good, origin: 'about:blank' },
        { ...good, type: 'cookies' },
        { ...good, setting: 'always' },
        { ...good, at: 'now' },
        'nothing',
      ],
    };
    assert.deepEqual(heldGrantsIn([stored])[0]?.permissions, [good]);
    assert.equal(heldGrantsIn([{ ...stored, permissions: 'x' }])[0]?.permissions, undefined);
  });
});
