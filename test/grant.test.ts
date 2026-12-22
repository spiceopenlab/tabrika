// The sites of a pairing (0.11.0): what an agent asks for, what the person keeps, and what the relay holds it to.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import type { PairGrant, Site } from '../extension/src/protocol.ts';
import { type PairIo, type PairOptions, pair, parsePairArgs, relayTooOld } from '../src/cli/pair.ts';
import { pairRemote } from '../src/cli/tunnel.ts';
import type { Config } from '../src/relay/config.ts';
import {
  checkCommand,
  cleanSite,
  covers,
  grantText,
  parseSites,
  redactEvent,
  SCOPED_DROPS,
  SCOPED_METHODS,
  sitesFromText,
  sitesText,
  takeSites,
  Worlds,
} from '../src/relay/grant.ts';
import { GUARD_BINDING } from '../src/relay/guard.ts';
import { LOCAL_BEFORE, type Pairing, Pairings, UNSCOPED } from '../src/relay/pairing.ts';
import { ALLOWED_METHODS, DROPPED_METHODS, verdict } from '../src/relay/policy.ts';
import { CLOSE_TABS_MS, NOT_HELD, Relay } from '../src/relay/relay.ts';
import { randomId, randomSecret, seatHash } from '../src/relay/remote.ts';
import { SessionState } from '../src/relay/session-state.ts';
import { VERSION } from '../src/version/version.ts';
import {
  AgentClient,
  AUTH,
  answer,
  ask,
  bearer,
  CRM,
  call,
  claimState,
  connected,
  FakeExtension,
  freePort,
  HOUR,
  INSTALL,
  MAIL,
  NO_OS_CHECK,
  opened,
  post,
  refusal,
  scoped,
  type TestRelay,
  TOKEN,
  tabOf,
  taken,
  until,
  withRelay,
} from './helpers.ts';
import { MemoryMeetingPoint } from './meeting-point.ts';

const CRM_READ: Site = { host: 'crm.example.com', write: false };
const BRAVE = 'Brave Browser (someone)';
const FILE = ['--token-file', '/tmp/never-written.json'];
const NAME_THE_SITES = 'tabrika: name the sites my-agent needs: --read <site> or --write <site>';
const NEWS_REFUSED =
  'tabrika: my-agent may not open news.example.org: its sites are crm.example.com, mail.example.com; ask the person for a new pairing that names it';

const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const store = (relay: TestRelay | Relay) =>
  ((relay instanceof Relay ? relay : relay.relay) as unknown as { pairings: Pairings }).pairings;

const sentWith = (brave: FakeExtension, method: string) =>
  brave.sent('command').filter((request) => request.method === method);

/** `tabrika pair` with a quick clock, reading and writing nothing outside `out` and `err`. */
function cliIo(lines: string[], errors: string[], now: () => number = Date.now, fetcher: typeof fetch = fetch): PairIo {
  return {
    fetch: fetcher,
    sleep: (ms) => pause(Math.min(ms, 10)),
    now,
    out: (line) => lines.push(line),
    err: (line) => errors.push(line),
  };
}

describe('the sites an agent asks for', () => {
  it('takes --read and --write as sites, cleaned, sorted by host, and a host in both as Write', () => {
    const asked = parsePairArgs(['my-agent', '--read', 'mail.example.com', '--write', 'CRM.Example.com', ...FILE], {});
    assert.ok(typeof asked !== 'string', String(asked));
    assert.deepEqual(asked.sites, [CRM, MAIL]);
    for (const [value, host] of [
      ['crm.example.com.', 'crm.example.com'],
      ['https://crm.example.com:8443/x', 'crm.example.com'],
      ['bücher.example', 'xn--bcher-kva.example'],
    ] as const) {
      const notes: string[] = [];
      assert.deepEqual(parseSites([value], [], notes), [{ host, write: false }]);
      assert.deepEqual(notes, [`tabrika: took ${host} from ${value}`], 'the CLI prints each change');
    }
    const both = parsePairArgs(['my-agent', '--read', 'crm.example.com', '--write', 'crm.example.com', ...FILE], {});
    assert.ok(typeof both !== 'string');
    assert.deepEqual(both.sites, [CRM]);
    assert.deepEqual(both.notes, ['tabrika: crm.example.com is in --read and --write; asking Write']);
    assert.deepEqual(parseSites(['mail.example.com,crm.example.com'], []), [CRM_READ, MAIL], 'a comma list');
  });

  it('takes an address of this computer or a private network as a site, held exactly, and shows it so (AT20)', () => {
    const asked = '192.168.1.10,[fd00::1],localhost,nas,nas.local,printer.lan,router.home.arpa,db.internal';
    const box = parsePairArgs(['box', '--read', asked, ...FILE], {});
    assert.ok(typeof box !== 'string', String(box));
    assert.deepEqual(
      box.sites?.map(({ host }) => host),
      ['192.168.1.10', '[fd00::1]', 'db.internal', 'localhost', 'nas', 'nas.local', 'printer.lan', 'router.home.arpa'],
    );
    assert.deepEqual(box.notes ?? [], []);
    const sites = parseSites([asked], []);
    assert.deepEqual(sitesFromText(sitesText(sites)), sites, "a remote link's sites part carries them");
    assert.deepEqual(takeSites(sites), sites, 'POST /pair takes them');
    for (const [value, host] of [
      ['http://192.168.1.10:8080/login', '192.168.1.10'],
      ['0xC0A8010A', '192.168.1.10'],
      ['http://[FD00:0:0::1]:3000/', '[fd00::1]'],
      ['http://localhost:3000/', 'localhost'],
      ['NAS', 'nas'],
      ['8.8.8.8', '8.8.8.8'],
    ] as const) {
      const notes: string[] = [];
      assert.deepEqual(parseSites([value], [], notes), [{ host, write: false }]);
      assert.deepEqual(notes, value === host ? [] : [`tabrika: took ${host} from ${value}`], value);
    }
  });

  it('covers an IP address and a name with no dot exactly, and localhost and other names with their subdomains', () => {
    for (const [site, host, covered] of [
      ['192.168.1.10', '192.168.1.10', true],
      ['192.168.1.10', '192.168.1.11', false],
      ['192.168.1.10', 'x.192.168.1.10', false],
      ['[fd00::1]', '[fd00::1]', true],
      ['[fd00::1]', '[fd00::2]', false],
      ['nas', 'nas', true],
      ['nas', 'x.nas', false],
      ['nas', 'nas2', false],
      ['nas.local', 'x.nas.local', true],
      ['localhost', 'app.localhost', true],
      ['crm.example.com', 'app.crm.example.com', true],
      ['crm.example.com', 'notcrm.example.com', false],
    ] as const) {
      assert.equal(covers(site, host), covered, `${site} and ${host}`);
    }
  });

  it('refuses what is not one site, each with its own line', () => {
    const long = (n: number, length: number) => {
      const tail = `.s${n}.example`;
      const body = Array.from({ length: length - tail.length }, (_, at) => (at % 50 === 49 ? '.' : 'x')).join('');
      return `${body}${tail}`;
    };
    const chars = [...Array.from({ length: 9 }, (_, n) => long(n, 200)), long(9, 201)];
    assert.equal(chars.join('').length, 2001);
    const cases: [string[], string][] = [
      ...['local', 'lan', 'internal', 'home.arpa'].map((host): [string[], string] => [
        [host],
        `tabrika: ${host} cannot be asked: it is every computer of a local network; ask the exact one, such as nas.${host}`,
      ]),
      [
        ['app.localhost'],
        'tabrika: app.localhost cannot be asked: it is this computer; ask localhost, which covers it',
      ],
      [['fd00::1'], 'tabrika: fd00::1 cannot be asked: write an IPv6 address in brackets, such as [fd00::1]'],
      [
        ['192.168.1.300'],
        'tabrika: 192.168.1.300 cannot be asked: it is not a site name; give a host such as crm.example.com',
      ],
      [['nas', 'x.nas'], 'tabrika: x.nas cannot be asked: it is under nas, also asked; ask only the one you need'],
      [
        ['exa mple.com'],
        'tabrika: exa mple.com cannot be asked: it is not a site name; give a host such as crm.example.com',
      ],
      [
        ['github.io'],
        'tabrika: github.io cannot be asked: strangers hold sites under it; ask the exact site, such as app.github.io',
      ],
      [
        ['co.uk'],
        'tabrika: co.uk cannot be asked: strangers hold sites under it; ask the exact site, such as app.co.uk',
      ],
      [
        ['or.mu'],
        'tabrika: or.mu cannot be asked: strangers hold sites under it; ask the exact site, such as app.or.mu',
      ],
      [['com'], 'tabrika: com cannot be asked: strangers hold sites under it; ask the exact site, such as app.com'],
      [
        ['*.example.com'],
        'tabrika: *.example.com cannot be asked: a * names no one site; name each site this task needs',
      ],
      [
        ['example.com', 'crm.example.com'],
        'tabrika: crm.example.com cannot be asked: it is under example.com, also asked; ask only the one you need',
      ],
      [
        Array.from({ length: 21 }, (_, n) => `s${n}.example.com`),
        'tabrika: at most 20 sites; ask for the ones this task needs',
      ],
      [chars, 'tabrika: at most 20 sites; ask for the ones this task needs'],
      [[','], NAME_THE_SITES],
    ];
    for (const [values, message] of cases) {
      const args = ['my-agent', ...values.flatMap((value) => ['--read', value]), ...FILE];
      assert.equal(parsePairArgs(args, {}), message, values.join(' '));
    }
    assert.deepEqual(cleanSite('file:///etc/hosts'), {
      refused:
        'tabrika: file:///etc/hosts cannot be asked: it is not a web address; give a host such as crm.example.com',
    });
  });

  it('refuses the common shared hosting names and the names that point at any address, but not a site under them', () => {
    const shared = (host: string) =>
      `tabrika: ${host} cannot be asked: strangers hold sites under it; ask the exact site, such as app.${host}`;
    for (const host of [
      's3.amazonaws.com',
      's3.us-east-1.amazonaws.com',
      's3-website-us-east-1.amazonaws.com',
      'execute-api.eu-west-1.amazonaws.com',
      'us-east-1.elb.amazonaws.com',
      'sqs.amazonaws.com',
      'onrender.com',
      'gitlab.io',
      'myshopify.com',
      'ngrok-free.app',
      'ngrok.io',
      'fly.dev',
      'glitch.me',
      'repl.co',
      'surge.sh',
      'now.sh',
    ]) {
      assert.deepEqual(cleanSite(host), { refused: shared(host) }, host);
    }
    for (const host of ['nip.io', '127.0.0.1.nip.io', '10-0-0-1.sslip.io', 'xip.io', 'app.localtest.me', 'lvh.me']) {
      assert.deepEqual(
        cleanSite(host),
        {
          refused: `tabrika: ${host} cannot be asked: it can point at any address of this computer or a private network; ask that address itself`,
        },
        host,
      );
    }
    for (const host of [
      'my-bucket.s3.amazonaws.com',
      'my-bucket.s3.us-east-1.amazonaws.com',
      'abc123.execute-api.eu-west-1.amazonaws.com',
      'ec2-54-1-2-3.compute-1.amazonaws.com',
      'app.onrender.com',
      'shop.myshopify.com',
      'team.gitlab.io',
      'notnip.io',
    ]) {
      assert.deepEqual(cleanSite(host), { host }, host);
    }
  });

  it('asks the length --for names, at most 7 days, and a remote link carries it in seconds', async () => {
    for (const [given, ms, seconds] of [
      ['15m', 900_000, 900],
      ['90m', 5_400_000, 5400],
      ['1h', 3_600_000, 3600],
      ['2d', 172_800_000, 172_800],
    ] as const) {
      const asked = parsePairArgs(['my-agent', '--read', 'crm.example.com', '--for', given, ...FILE], {});
      assert.ok(typeof asked !== 'string', String(asked));
      assert.equal(asked.forMs, ms, given);
      const link = await remoteLink({ ...asked, remote: 'meeting.test' });
      const fragment = new URL(link).hash.slice(1).split('.');
      assert.equal(fragment[2], String(seconds), given);
      assert.equal(fragment.slice(3).join('.'), 'r:crm.example.com', 'with its sites part');
    }
    assert.equal(
      parsePairArgs(['my-agent', '--read', 'crm.example.com', '--for', '8d', ...FILE], {}),
      'tabrika: at most 7 days',
    );
  });

  it('holds an ask that names no sites as 0.10 held it, while sites are not required', () =>
    // `sitesRequired: false` is the option's off side: the default is required since 0.11.0.
    withRelay({ sitesRequired: false }, async ({ relay }) => {
      const asked = parsePairArgs(['my-agent', ...FILE], {}, { sitesRequired: false });
      assert.ok(typeof asked !== 'string' && !('sites' in asked) && !('notes' in asked), 'the options of 0.10');
      const link = await ask(relay, { agent: 'my-agent' });
      assert.equal(link.body.sites, undefined);
      const [waiting] = store(relay).waiting();
      assert.equal(waiting?.forMs, 8 * HOUR, 'the length of 0.10');
      assert.equal(waiting?.sites, undefined);
    }));

  it('requires sites by default: a relay and the CLI built without the option refuse an ask that names none', () =>
    withRelay({}, async ({ relay }) => {
      assert.equal(parsePairArgs(['my-agent', ...FILE], {}), NAME_THE_SITES);
      const refused = await post(relay, '/pair', { agent: 'my-agent' });
      assert.equal(refused.status, 400);
      assert.equal(refused.body.error, NAME_THE_SITES);
      assert.deepEqual(store(relay).waiting(), [], 'no ask held');
    }));

  it('refuses an ask that names no sites at each door once sites are required, and pairs nothing', () => {
    const meetingPoint = new MemoryMeetingPoint();
    return withRelay({ sitesRequired: true, meetingPoint }, async ({ relay, brave }) => {
      assert.equal(parsePairArgs(['my-agent', ...FILE], {}, { sitesRequired: true }), NAME_THE_SITES);
      const refused = await post(relay, '/pair', { agent: 'my-agent' });
      assert.equal(refused.status, 400);
      assert.equal(refused.body.error, NAME_THE_SITES);
      assert.deepEqual(store(relay).waiting(), [], 'no ask held');
      // A remote link of the older form, with no sites part.
      writeFileSync(join(relay.config.home, 'meeting-point'), `${meetingPoint.host}\n`);
      const id = randomId();
      brave.send({
        event: 'pairOpened',
        tabId: 7,
        id,
        code: randomSecret(),
        remote: { agent: 'my-agent', forMs: HOUR, host: meetingPoint.host },
      });
      const shown = await until(() => brave.sent('pairPrompt').find((prompt) => prompt.link === id), 'the page');
      assert.equal(shown.state, 'no-sites');
      assert.deepEqual(store(relay).waiting(), [], 'nothing pairs');
    });
  });

  it("gives no link when this computer's relay does not hold the sites asked: it is older than 0.11.0", async () => {
    const folder = mkdtempSync(join(tmpdir(), 'tabrika-grant-'));
    try {
      const asked = parsePairArgs(
        ['my-agent', '--write', 'crm.example.com', '--token-file', join(folder, 't.json')],
        {},
      );
      assert.ok(typeof asked !== 'string');
      const answering = (body: Record<string, unknown>): typeof fetch =>
        (async () =>
          new Response(
            JSON.stringify({
              id: 'x'.repeat(22),
              link: 'http://127.0.0.1:1/pair/x#y',
              claim: 'c',
              codeUntil: new Date(Date.now() + 600_000).toISOString(),
              ...body,
            }),
            { status: 201 },
          )) as typeof fetch;
      for (const [body, message] of [
        [{}, relayTooOld('my-agent')],
        [{ sites: [MAIL] }, /did not take the sites my-agent asked for; no link was given/],
      ] as const) {
        const lines: string[] = [];
        const errors: string[] = [];
        assert.equal(await pair(asked, 1, cliIo(lines, errors, Date.now, answering(body))), 1);
        if (typeof message === 'string') assert.deepEqual(errors, [message]);
        else assert.match(errors.join('\n'), message);
        assert.ok(!lines.some((line) => line.includes('/pair/')), 'no link printed');
      }
      assert.equal(
        relayTooOld('my-agent'),
        "tabrika: this computer's Tabrika is older than 0.11.0 and cannot hold my-agent to its sites: run tabrika update",
      );
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  });
});

describe('the answer the person gives', () => {
  it('holds the sites and the hour an agent asks, and echoes the sites; refuses a site that is not clean', () =>
    withRelay({}, async ({ relay }) => {
      const link = await ask(relay, { agent: 'my-agent', sites: [MAIL, CRM] });
      assert.deepEqual(link.body.sites, [CRM, MAIL], 'echoed, sorted by host');
      const [waiting] = store(relay).waiting();
      assert.deepEqual(waiting?.sites, [CRM, MAIL]);
      assert.equal(waiting?.forMs, 3_600_000);
      const unclean = await post(relay, '/pair', { agent: 'other', sites: [{ host: 'CRM.example.com', write: true }] });
      assert.equal(unclean.status, 400);
      assert.match(String(unclean.body.error), /is not a site as Tabrika writes it/);
    }));

  it('takes an answer that keeps the same or less, and says why it takes no other, the pairing still waiting', () => {
    const now = Date.parse('2026-12-18T05:00:00Z');
    return withRelay({ clock: () => now }, async ({ relay, brave }) => {
      const link = await ask(relay, { agent: 'my-agent', sites: [CRM, MAIL] });
      const page = await opened(brave, link);
      assert.deepEqual(page.sites, [CRM, MAIL], 'the page shows the sites asked');
      assert.equal(page.askedForMs, HOUR, 'and the length asked');
      const refusedWith = async (grant: PairGrant, why: string) => {
        const before = brave.sent('pairPrompt').length;
        answer(brave, link, grant);
        const shown = await until(
          () =>
            brave
              .sent('pairPrompt')
              .slice(before)
              .find((prompt) => prompt.state === 'answer-refused'),
          why,
        );
        assert.equal(shown.why, why);
        assert.equal((await claimState(relay, link)).body.state, 'waiting', `${why}: still waiting`);
      };
      await refusedWith(
        { sites: [{ host: 'evil.example.com', write: false }], forMs: HOUR },
        'a site that was not asked: evil.example.com',
      );
      await refusedWith(
        { sites: [{ host: 'app.crm.example.com', write: true }], forMs: HOUR },
        'a site that was not asked: app.crm.example.com',
      );
      await refusedWith(
        { sites: [CRM, { host: 'mail.example.com', write: true }], forMs: HOUR },
        'Change on a site asked Read: mail.example.com',
      );
      await refusedWith({ sites: [], forMs: HOUR }, 'no site kept');
      await refusedWith({ sites: [CRM], forMs: 1_234_567 }, 'a length not on the menu');
      answer(brave, link, { sites: [CRM_READ, MAIL], forMs: 900_000 });
      const allowed = await taken(relay, link);
      assert.deepEqual(allowed.sites, [CRM_READ, MAIL], 'both Read');
      assert.equal(allowed.until, new Date(now + 900_000).toISOString(), 'until Allow plus 15 minutes');
      const listed = await call(relay, '/pairings', { headers: AUTH });
      assert.deepEqual((listed.body.pairings as { sites?: Site[] }[])[0]?.sites, [CRM_READ, MAIL]);
    });
  });

  it("counts a remote pairing's length from Allow, and ends a short one at its time", () => {
    let now = Date.parse('2026-12-18T05:00:00Z');
    const remotePairing = (store: Pairings, forMs: number) => {
      const id = randomId();
      const code = randomSecret();
      store.remoteAsk(id, code, 'my-agent', forMs, { host: 'meet.example.org', seat: randomSecret() }, [CRM, MAIL]);
      const answered = store.answer(id, code, true, INSTALL, BRAVE, { sites: [CRM_READ, MAIL], forMs });
      assert.equal(answered.state, 'allowed');
      const pairing = answered.pairing as Pairing;
      if (pairing.remote !== undefined) pairing.remote.key = 'k'.repeat(43); // the agent connected
      return { id, code, pairing };
    };
    const store = new Pairings(undefined, () => now);
    const { id, pairing } = remotePairing(store, HOUR);
    assert.equal(pairing.until, '2026-12-18T06:00:00.000Z', 'Allow plus the hour');
    now += 4 * 60_000;
    assert.equal(store.live(id)?.until, '2026-12-18T06:00:00.000Z', 'still Allow plus the hour');
    now = Date.parse('2026-12-18T06:00:00Z');
    assert.equal(store.live(id), undefined, 'over at Allow plus the hour');
    assert.equal(pairing.why, 'its time ran out');
    // Allowed for 5 minutes: it ends at its time.
    now = Date.parse('2026-12-18T07:00:00Z');
    const short = new Pairings(undefined, () => now);
    const unconfirmed = remotePairing(short, 5 * 60_000);
    now += 5 * 60_000 - 1;
    assert.ok(short.live(unconfirmed.id) !== undefined, 'live a moment before its time');
    now += 1;
    assert.equal(short.live(unconfirmed.id), undefined);
    assert.equal(unconfirmed.pairing.why, 'its time ran out');
  });

  it('prints what the person kept, until when in this zone, from tabrika pair and tabrika status, and refuses a second ask', async () => {
    const zone = process.env.TZ;
    process.env.TZ = 'Asia/Dubai'; // +04:00, no summer time
    const now = Date.parse('2026-12-18T05:45:00Z');
    const folder = mkdtempSync(join(tmpdir(), 'tabrika-grant-'));
    try {
      await withRelay({ clock: () => now }, async ({ relay, brave }) => {
        const tokenFile = join(folder, 'token.json');
        const asked = parsePairArgs(
          ['my-agent', '--read', 'https://crm.example.com/x', '--read', 'mail.example.com', '--token-file', tokenFile],
          {},
        );
        assert.ok(typeof asked !== 'string', String(asked));
        const lines: string[] = [];
        const errors: string[] = [];
        const run = pair(
          asked,
          relay.config.port,
          cliIo(lines, errors, () => now),
        );
        const printed = await until(() => lines.find((line) => line.includes('/pair/')), 'the link');
        const [, id = '', code = ''] = /\/pair\/([^#]+)#(.+)$/.exec(printed) ?? [];
        await opened(brave, { id, code });
        answer(brave, { id, code }, { sites: [CRM_READ, MAIL], forMs: HOUR });
        assert.equal(await run, 0, errors.join('\n'));
        const line = 'Allowed until 2026-12-18 10:45 +04:00: crm.example.com (read), mail.example.com (read)';
        assert.ok(lines.includes('tabrika: took crm.example.com from https://crm.example.com/x'), lines.join('\n'));
        assert.ok(lines.includes(line), lines.join('\n'));
        // `tabrika status` with the token file prints the relay's grant with the same words.
        const { token } = JSON.parse(readFileSync(tokenFile, 'utf8')) as { token: string };
        const status = await call(relay, '/status', { headers: bearer(token) });
        const grant = status.body.grant as { sites: Site[]; until: string };
        assert.deepEqual(grant, { sites: [CRM_READ, MAIL], until: '2026-12-18T06:45:00.000Z' });
        assert.equal(grantText(grant.sites, grant.until), line);
        assert.equal(grantText(grant.sites, grant.until, 240), line);
        // `tabrika status` itself (src/cli/main.ts) with the token file prints the same line in this zone.
        const cli = join(import.meta.dirname, '..', 'src', 'cli', 'main.ts');
        const printedStatus = await new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve) => {
          // async: the relay answers from this process, so a blocking spawn would starve it
          execFile(
            process.execPath,
            [cli, 'status'],
            {
              encoding: 'utf8',
              env: { ...process.env, TZ: 'Asia/Dubai', TABRIKA_TOKEN_FILE: tokenFile, TABRIKA_HOME: join(folder, 'x') },
              timeout: 20_000,
            },
            (error, stdout, stderr) =>
              resolve({ code: error === null ? 0 : (error.code as number | null), stdout, stderr }),
          );
        });
        assert.equal(printedStatus.code, 0, printedStatus.stderr);
        assert.ok(printedStatus.stdout.split('\n').includes(line), printedStatus.stdout);
        const again = await post(relay, '/pair', { agent: 'my-agent', sites: [MAIL] });
        assert.equal(again.status, 409);
        assert.equal(
          again.body.error,
          'tabrika: my-agent already has a pairing: ask the person to end it (right-click the Tabrika icon, End), then ask again',
        );
      });
    } finally {
      if (zone === undefined) delete process.env.TZ;
      else process.env.TZ = zone;
      rmSync(folder, { recursive: true, force: true });
    }
  });
});

/** The methods each of tabrika's verbs sends through agent-browser, as the relay's allow list (src/relay/policy.ts)
 * records them: each runs in a scoped pairing on a kept site. */
const VERBS: Record<string, string[]> = {
  connect: [
    'Browser.getVersion',
    'Target.setDiscoverTargets',
    'Target.getTargets',
    'Target.setAutoAttach',
    'Target.attachToTarget',
    'Target.getTargetInfo',
    'Runtime.runIfWaitingForDebugger',
  ],
  open: ['Target.createTarget', 'Page.enable', 'Page.navigate', 'Page.getFrameTree', 'Runtime.enable'],
  snapshot: [
    'Accessibility.enable',
    'Accessibility.getFullAXTree',
    'DOM.enable',
    'DOM.describeNode',
    'DOM.resolveNode',
  ],
  click: [
    'DOM.getBoxModel',
    'DOM.getContentQuads',
    'DOM.getNodeForLocation',
    'Runtime.callFunctionOn',
    'Input.dispatchMouseEvent',
  ],
  fill: ['Runtime.callFunctionOn', 'Input.insertText', 'Input.dispatchKeyEvent'],
  read: ['Runtime.evaluate', 'Runtime.getProperties', 'Runtime.releaseObject', 'Runtime.releaseObjectGroup'],
  screenshot: ['Page.getLayoutMetrics', 'Page.captureScreenshot'],
  pdf: ['Page.printToPDF'],
  scroll: ['Input.dispatchMouseEvent'],
  viewport: ['Emulation.setDeviceMetricsOverride', 'Emulation.setEmulatedMedia'],
  dialog: ['Page.handleJavaScriptDialog'],
  network: ['Network.enable', 'Network.getResponseBody', 'Network.disable'],
  tab: ['Target.activateTarget', 'Target.closeTarget', 'Target.detachFromTarget'],
  reload: ['Page.reload'],
};

describe('what a scoped pairing runs', () => {
  const grant = {
    agent: 'my-agent',
    sites: [CRM, MAIL],
    requestUrl: () => 'https://app.crm.example.com/a.js',
    context: () => true,
    worldName: () => true,
  };
  const params: Record<string, Record<string, unknown>> = {
    'Page.navigate': { url: 'https://crm.example.com/' },
    'Target.createTarget': { url: 'about:blank' },
    'Target.attachToTarget': { targetId: 'T1', flatten: true },
    'Target.setAutoAttach': { autoAttach: true, waitForDebuggerOnStart: false, flatten: true },
    'Network.setBypassServiceWorker': { bypass: true },
    'Network.getResponseBody': { requestId: 'R1' },
  };

  it('runs each method of its list, and each of the verbs, on a kept site, all on the relay allow list too', () => {
    // a paused request it was shown, a stream it was given, and a cookie command its rules take (cookies.ts, agent.ts)
    const shown = { ...grant, fetch: () => undefined, stream: () => true, siteData: () => undefined };
    for (const method of SCOPED_METHODS) {
      if (method === 'DOM.setFileInputFiles') continue; // only the files it sent (files.test.ts)
      assert.equal(checkCommand(shown, method, params[method] ?? {}, 'crm.example.com'), undefined, method);
      assert.equal(verdict(method), 'run', `${method} is on the relay's own list`);
    }
    for (const [verb, methods] of Object.entries(VERBS)) {
      for (const method of methods) {
        if (SCOPED_DROPS.has(method)) {
          assert.equal(verdict(method), 'drop', `${verb}: ${method} is answered {} before its list`);
          continue;
        }
        assert.equal(
          checkCommand(grant, method, params[method] ?? {}, 'crm.example.com'),
          undefined,
          `${verb}: ${method}`,
        );
      }
    }
    assert.match(String(checkCommand(grant, 'Page.reload', {}, 'news.example.org')), /may not open news\.example\.org/);
    // a pairing made before 0.16.0 has no cookie rules: it is refused every cookie and storage method, as then
    assert.match(
      String(checkCommand(grant, 'Storage.getCookies', {})),
      /^tabrika: Storage\.getCookies is blocked: agents never touch cookies, site data or browser settings in a pairing made before Tabrika 0\.16\.0; /,
    );
  });

  it('lets a local agent holding the relay token, with no pairing, run all of them and what a scoped pairing is refused', () =>
    withRelay({}, async (ctx) => {
      const local = await AgentClient.connect(ctx.relay.url('/devtools/browser/local-agent'));
      const { targetId } = await local.run('Target.createTarget', { url: 'https://news.example.org/' });
      const sessionId = await local.attach(String(targetId));
      /** Sent to the whole browser; the rest go to the tab. */
      const browserWide = new Set([
        'Browser.getVersion',
        'Target.activateTarget',
        'Target.createTarget',
        'Target.getTargets',
        'Target.setDiscoverTargets',
      ]);
      /** Their own steps below; and Browser.getWindowForTarget, which the relay answers for no agent. */
      const apart = new Set([
        'Browser.getWindowForTarget',
        'Target.attachToTarget',
        'Target.closeTarget',
        'Target.detachFromTarget',
      ]);
      const methods = new Set([...SCOPED_METHODS, ...Object.values(VERBS).flat()]);
      for (const method of methods) {
        if (apart.has(method)) continue;
        const reply = await local.call(method, params[method] ?? {}, browserWide.has(method) ? undefined : sessionId);
        assert.equal(reply.error, undefined, `${method}: ${reply.error?.message ?? ''}`);
      }
      const second = await local.attach(String(targetId));
      assert.deepEqual(await local.run('Target.detachFromTarget', { sessionId: second }), {});
      const { targetId: spare } = await local.run('Target.createTarget', { url: 'about:blank' });
      assert.deepEqual(await local.run('Target.closeTarget', { targetId: spare }), { success: true });
      // What a scoped pairing is refused, outside any site list.
      for (const [method, methodParams] of [
        ['Page.navigate', { url: 'https://other.example.org/' }],
        ['Input.dispatchKeyEvent', { type: 'keyDown', commands: ['paste'] }],
        ['Input.dispatchKeyEvent', { type: 'keyDown', key: 'v', code: 'KeyV', modifiers: 2 }],
        ['Network.setBypassServiceWorker', { bypass: false }],
        ['Network.setExtraHTTPHeaders', { headers: { 'X-HTTP-Method-Override': 'DELETE' } }],
        ['Fetch.continueRequest', { requestId: 'never-shown' }],
        ['IO.read', { handle: 'never-given' }],
        ['DOM.setFileInputFiles', { files: ['/tmp/report.pdf'], nodeId: 1 }],
        ['Tracing.start', {}],
      ] as const) {
        const reply = await local.call(method, methodParams, sessionId);
        assert.equal(reply.error, undefined, `${method}: ${reply.error?.message ?? ''}`);
      }
      const opened = await local.call('Target.createTarget', { url: 'https://other.example.org/', newWindow: true });
      assert.equal(opened.error, undefined, opened.error?.message);
      local.close();
    }));

  it("leaves each method of the relay's own list in its list, dropped, or refused by name", () => {
    // What the relay runs or drops for every agent and a scoped pairing is refused, each for its reason.
    const refused = new Set([
      'Tracing.start', // a trace taken from a tab records the browser's other tabs
      'Tracing.end',
      'Browser.close',
      'Browser.crash',
      'Browser.crashGpuProcess',
    ]);
    for (const method of [...ALLOWED_METHODS, ...DROPPED_METHODS]) {
      const places = [SCOPED_METHODS.has(method), SCOPED_DROPS.has(method), refused.has(method)];
      assert.ok(places.some(Boolean), `${method}: in SCOPED_METHODS, SCOPED_DROPS or the refused list`);
      if (refused.has(method)) assert.ok(!SCOPED_METHODS.has(method), `${method} is refused, so not in the list`);
    }
    for (const method of SCOPED_DROPS) assert.equal(verdict(method), 'drop', `${method}: dropped for every agent`);
    for (const method of ['Browser.getWindowForTarget', 'Network.emulateNetworkConditions']) {
      assert.equal(checkCommand(grant, method, {}, 'crm.example.com'), undefined, method);
    }
    for (const method of ALLOWED_METHODS) {
      if (!method.startsWith('Tracing.')) assert.ok(SCOPED_METHODS.has(method), `${method}: what a local agent runs`);
    }
  });

  it('takes nothing but a way out in a tab outside its sites, and no copy, cut or paste key', () => {
    const offSite =
      'tabrika: my-agent may not use Runtime.evaluate in a tab outside its sites (news.example.org): its sites are crm.example.com, mail.example.com; navigate the tab to one of them, or close it';
    assert.equal(checkCommand(grant, 'Runtime.evaluate', { expression: '1' }, 'news.example.org'), offSite);
    for (const [method, methodParams, host] of [
      ['Input.dispatchMouseEvent', { type: 'mousePressed', x: 1, y: 1 }, 'news.example.org'],
      ['Page.captureScreenshot', {}, 'chrome:'],
      ['DOM.describeNode', { nodeId: 1 }, 'data:'],
    ] as const) {
      assert.match(String(checkCommand(grant, method, methodParams, host)), /in a tab outside its sites/, method);
    }
    assert.equal(
      checkCommand(grant, 'Page.navigate', { url: 'https://crm.example.com/' }, 'news.example.org'),
      undefined,
    );
    for (const url of ['about:blank', 'about:blank#top', 'about:blank?x'])
      assert.equal(checkCommand(grant, 'Page.navigate', { url }, 'news.example.org'), undefined, url);
    assert.equal(
      checkCommand(grant, 'Page.navigate', { url: 'https://other.example.org/' }, 'news.example.org'),
      NEWS_REFUSED.replace('news.example.org', 'other.example.org'),
    );
    assert.match(String(checkCommand(grant, 'Page.reload', {}, 'news.example.org')), /may not open news\.example\.org/);
    assert.equal(checkCommand(grant, 'Target.closeTarget', { targetId: 'T1' }, 'news.example.org'), undefined);
    assert.equal(checkCommand(grant, 'Runtime.evaluate', { expression: '1' }, ''), undefined, 'about:blank');
    assert.equal(checkCommand(grant, 'Runtime.evaluate', { expression: '1' }, 'app.crm.example.com'), undefined);
    // The clipboard, whatever `commands` holds: Ctrl (2) or Meta (4) with C, V or X, Shift (8) with Insert or Delete.
    for (const key of [
      { type: 'keyDown', key: 'v', code: 'KeyV', modifiers: 2 },
      { type: 'rawKeyDown', key: 'V', modifiers: 4 },
      { type: 'keyDown', code: 'KeyC', modifiers: 2 },
      { type: 'keyDown', windowsVirtualKeyCode: 88, modifiers: 4 },
      { type: 'keyDown', key: 'x', modifiers: 2 | 8 },
      { type: 'keyDown', key: 'Insert', code: 'Insert', modifiers: 8 },
      { type: 'keyDown', windowsVirtualKeyCode: 45, modifiers: 2 },
      { type: 'keyDown', key: 'Delete', modifiers: 8 },
      { type: 'keyDown', key: 'Paste' },
      { type: 'keyDown', key: 'v', modifiers: 2, commands: [] },
    ]) {
      assert.match(
        String(checkCommand(grant, 'Input.dispatchKeyEvent', key, 'crm.example.com')),
        /^tabrika: my-agent may not use Input\.dispatchKeyEvent with a copy, cut or paste key in a pairing made before Tabrika 0\.18\.0: /,
        JSON.stringify(key),
      );
      const since = { ...grant, clipboard: true };
      assert.equal(checkCommand(since, 'Input.dispatchKeyEvent', key, 'crm.example.com'), undefined, 'from 0.18.0');
      assert.match(
        String(checkCommand(since, 'Input.dispatchKeyEvent', key, 'news.example.org')),
        /in a tab outside its sites \(news\.example\.org\)/,
      );
    }
    for (const key of [
      { type: 'keyDown', key: 'v', code: 'KeyV', text: 'v' },
      { type: 'keyDown', key: 'V', code: 'KeyV', text: 'V', modifiers: 8 },
      { type: 'keyDown', key: 'a', code: 'KeyA', modifiers: 2 },
      { type: 'keyDown', key: 'Delete', code: 'Delete' },
      { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 },
    ]) {
      assert.equal(
        checkCommand(grant, 'Input.dispatchKeyEvent', key, 'crm.example.com'),
        undefined,
        JSON.stringify(key),
      );
    }
    // Its own tabs only: never a window of its own, nor another tab's opener.
    for (const extra of [{ newWindow: true }, { forTab: true }, { browserContextId: 'B1' }]) {
      assert.match(
        String(checkCommand(grant, 'Target.createTarget', { url: 'https://crm.example.com/', ...extra })),
        new RegExp(`may not use Target\\.createTarget with ${Object.keys(extra)[0]} in a pairing scoped to sites`),
      );
    }
  });

  it('opens its sites alone, refuses by name what reads another world, and passes Fetch.disable', () =>
    withRelay({}, async (ctx) => {
      const { token } = await scoped(ctx);
      const mine = await connected(ctx, token);
      const { sessionId, tab } = await tabOf(ctx, mine);
      const navigate = async (url: string) => (await mine.call('Page.navigate', { url }, sessionId)).error?.message;
      assert.equal(await navigate('https://news.example.org/'), NEWS_REFUSED);
      assert.equal(
        (await mine.call('Target.createTarget', { url: 'https://news.example.org/' })).error?.message,
        NEWS_REFUSED,
      );
      for (const url of ['https://app.crm.example.com/x', 'about:blank'])
        assert.equal(await navigate(url), undefined, url);
      for (const url of [
        'https://notcrm.example.com/',
        'https://crm.example.com@evil.example.org/',
        'data:text/html,x',
        'file:///etc/hosts',
        'javascript:1',
        'chrome-extension://abcdefghijklmnopabcdefghijklmnop/page/pair.html',
      ]) {
        assert.match(String(await navigate(url)), /^tabrika: /, url);
      }
      assert.deepEqual(
        sentWith(ctx.brave, 'Page.navigate').map((request) => request.params?.url),
        ['https://app.crm.example.com/x', 'about:blank'],
        'only what was allowed reached the browser',
      );
      // A page of the agent's asks for a new tab: never outside the sites.
      const guarded = (payload: string) =>
        ctx.brave.event({
          tabId: tab.tabId,
          method: 'Runtime.bindingCalled',
          params: { name: GUARD_BINDING, payload },
        });
      const opensBefore = ctx.brave.sent('openTab').length;
      guarded('https://news.example.org/');
      guarded('https://app.crm.example.com/next');
      await until(() => ctx.brave.sent('openTab').length > opensBefore || undefined, 'the guarded tab on a kept site');
      await pause(50);
      assert.deepEqual(
        ctx.brave
          .sent('openTab')
          .slice(opensBefore)
          .map(({ url }) => url),
        ['https://app.crm.example.com/next'],
      );
      // Its events name a request outside the sites, and another extension's world.
      const event = (method: string, eventParams: Record<string, unknown>) =>
        ctx.brave.event({ tabId: tab.tabId, method, params: eventParams });
      event('Network.requestWillBeSent', {
        requestId: 'R1',
        request: { url: 'https://news.example.org/a.js', headers: {} },
      });
      event('Network.requestWillBeSent', {
        requestId: 'R2',
        request: { url: 'https://crm.example.com/b.js', headers: {} },
      });
      event('Runtime.executionContextCreated', {
        context: {
          id: 9,
          uniqueId: 'u9',
          origin: 'chrome-extension://abcdefghijklmnopabcdefghijklmnop',
          name: 'Password manager',
          auxData: { isDefault: false, type: 'isolated', frameId: 'F1' },
        },
      });
      event('Page.loadEventFired', {});
      await until(() => mine.events.find(({ method }) => method === 'Page.loadEventFired'), 'the events');
      const commandsBefore = ctx.brave.sent('command').length;
      const byName: [string, Record<string, unknown>, string?][] = [
        ['Network.setRequestInterception', { patterns: [] }],
        ['Network.loadNetworkResource', { url: 'https://crm.example.com/', options: {} }],
        ['Network.setBypassServiceWorker', { bypass: false }],
        ['Page.navigateToHistoryEntry', { entryId: 1 }],
        ['Input.dispatchDragEvent', { type: 'drop', x: 1, y: 1, data: { items: [], dragOperationsMask: 1 } }],
        ['Runtime.getIsolatedWorld', {}],
        ['Runtime.evaluate', { expression: 'document.cookie', contextId: 9 }],
        ['Runtime.evaluate', { expression: 'document.cookie', uniqueContextId: 'u9' }],
        ['Network.getResponseBody', { requestId: 'R1' }],
      ];
      for (const [method, methodParams] of byName) {
        const reply = await mine.call(method, methodParams, sessionId);
        assert.ok(reply.error?.message.includes(method), `${method}: ${reply.error?.message ?? 'ran'}`);
      }
      for (const [method, methodParams] of [
        ['Target.attachToTarget', { targetId: tab.targetId, flatten: false }],
        ['Target.createTarget', { url: 'https://crm.example.com/', browserContextId: 'other' }],
        ['Target.createTarget', { url: 'https://crm.example.com/', newWindow: true }],
        ['Target.createTarget', { url: 'https://crm.example.com/', forTab: true }],
      ] as const) {
        const reply = await mine.call(method, methodParams);
        assert.ok(reply.error?.message.includes(method), `${method}: ${reply.error?.message ?? 'ran'}`);
      }
      assert.equal(ctx.brave.sent('command').length, commandsBefore, 'none of them reached the browser');
      assert.equal((await mine.call('Fetch.disable', {}, sessionId)).error, undefined, 'Fetch.disable runs');
      assert.equal(
        (await mine.call('Network.getResponseBody', { requestId: 'R2' }, sessionId)).error,
        undefined,
        'a kept site',
      );
      assert.equal(
        (await mine.call('Browser.getVersion')).error,
        undefined,
        'agent-browser reads the version to connect',
      );
      // What the relay drops for every agent, bringing the browser forward or moving its windows, it drops here too.
      const beforeDrops = ctx.brave.sent('command').length;
      assert.deepEqual(await mine.run('Page.bringToFront', {}, sessionId), {});
      assert.deepEqual(await mine.run('Target.activateTarget', { targetId: tab.targetId }), {});
      assert.deepEqual(await mine.run('Browser.setWindowBounds', { windowId: 1, bounds: { width: 10 } }), {});
      assert.equal(ctx.brave.sent('command').length, beforeDrops, 'none of them reached the browser');
      // Its tab's page went outside the sites (a redirect): only a way out runs there.
      ctx.brave.send({ event: 'tabUpdated', target: { ...tab, url: 'https://news.example.org/landing' } });
      await until(
        async () =>
          (await mine.call('Runtime.evaluate', { expression: '1' }, sessionId)).error?.message.includes(
            'in a tab outside its sites (news.example.org)',
          ) || undefined,
        'the tab outside its sites',
      );
      assert.equal(await navigate('https://crm.example.com/back'), undefined, 'back to a kept site');
      mine.close();
    }));

  it('copies and pastes in a tab on its sites in a pairing made from 0.18.0 on, and in no older one', () =>
    withRelay({}, async (ctx) => {
      const { link, token } = await scoped(ctx);
      const keys = [
        { type: 'keyDown', commands: ['paste'] },
        { type: 'keyDown', key: 'c', code: 'KeyC', modifiers: 2 },
        { type: 'keyDown', key: 'x', code: 'KeyX', modifiers: 4 },
        { type: 'keyDown', key: 'v', code: 'KeyV', modifiers: 4 },
      ];
      const press = async (mine: AgentClient, session: string) => {
        const said: (string | undefined)[] = [];
        for (const key of keys) said.push((await mine.call('Input.dispatchKeyEvent', key, session)).error?.message);
        return said;
      };
      const mine = await connected(ctx, token);
      const { sessionId, tab } = await tabOf(ctx, mine);
      assert.deepEqual(await press(mine, sessionId), [undefined, undefined, undefined, undefined]);
      assert.deepEqual(
        sentWith(ctx.brave, 'Input.dispatchKeyEvent').map(({ params }) => params),
        keys,
        'as the agent sent them',
      );
      ctx.brave.send({ event: 'tabUpdated', target: { ...tab, url: 'https://news.example.org/landing' } });
      await until(
        async () => (await press(mine, sessionId)).every((said) => said?.includes('in a tab outside its sites')),
        'the tab outside its sites',
      );
      mine.close();
      const pairing = store(ctx.relay).live(link.id);
      assert.ok(pairing !== undefined);
      pairing.version = '0.17.0';
      const older = await connected(ctx, token);
      const { sessionId: session } = await tabOf(ctx, older);
      const before = ctx.brave.sent('command').length;
      const [commands, ...rest] = await press(older, session);
      assert.equal(
        commands,
        "tabrika: my-agent may not use Input.dispatchKeyEvent with commands in a pairing made before Tabrika 0.18.0: a paste reads the person's clipboard",
      );
      for (const said of rest) assert.match(String(said), /with a copy, cut or paste key in a pairing made before/);
      assert.equal(ctx.brave.sent('command').length, before, 'none of them reached the browser');
      older.close();
    }));

  it("opens the local addresses the person kept alone, and never Tabrika's own port (AT20)", () =>
    withRelay({}, async (ctx) => {
      const hosts = ['192.168.1.10', '[fd00::1]', 'localhost', 'nas', 'nas.local', 'printer.lan', 'router.home.arpa'];
      const sites = hosts.map((host) => ({ host, write: false }));
      const link = await ask(ctx.relay, { agent: 'my-agent', sites });
      await opened(ctx.brave, link);
      answer(ctx.brave, link, { sites, forMs: HOUR });
      const mine = await connected(ctx, String((await taken(ctx.relay, link)).token));
      const { targetId } = await mine.run('Target.createTarget', { url: 'http://192.168.1.10/' });
      const sessionId = await mine.attach(String(targetId));
      const navigate = async (url: string) => (await mine.call('Page.navigate', { url }, sessionId)).error?.message;
      for (const host of [...hosts, 'app.localhost', 'x.nas.local']) {
        assert.equal(await navigate(`http://${host}:8080/`), undefined, host);
      }
      for (const host of ['192.168.1.11', '[fd00::2]', '127.0.0.1', 'nas2', 'x.printer', 'router2.home.arpa']) {
        assert.match(String(await navigate(`http://${host}/`)), /^tabrika: my-agent may not open /, host);
      }
      const { port } = ctx.relay.config;
      const own = `tabrika: my-agent may not open port ${port}: it is Tabrika's own`;
      assert.equal(await navigate(`http://localhost:${port}/`), own);
      assert.equal(await navigate(`https://nas.local:${port}/x`), own);
      const created = await mine.call('Target.createTarget', { url: `http://localhost:${port}/` });
      assert.equal(created.error?.message, own);
      // the page's own ask for a new tab, through the relay's guard
      const tab = [...ctx.brave.tabs.values()].find((each) => each.targetId === targetId);
      const opensBefore = ctx.brave.sent('openTab').length;
      for (const payload of [`http://localhost:${port}/`, 'http://192.168.1.11/', 'http://nas/next']) {
        ctx.brave.event({
          tabId: tab?.tabId ?? 0,
          method: 'Runtime.bindingCalled',
          params: { name: GUARD_BINDING, payload },
        });
      }
      await until(() => ctx.brave.sent('openTab').length > opensBefore || undefined, 'the guarded tab');
      await pause(50);
      assert.deepEqual(
        ctx.brave
          .sent('openTab')
          .slice(opensBefore)
          .map(({ url }) => url),
        ['http://nas/next'],
      );
      mine.close();
    }));
});

describe("a scoped pairing's tabs and events", () => {
  it('readies each tab: no service worker, at every attach, and never replays a bypass off', () =>
    withRelay({}, async (ctx) => {
      const { token } = await scoped(ctx);
      const mine = await connected(ctx, token);
      const { sessionId, tab } = await tabOf(ctx, mine);
      const readied = () =>
        ctx.brave
          .sent('command')
          .filter(({ method, params }) => method === 'Network.setBypassServiceWorker' && params?.bypass === true)
          .length;
      await until(() => readied() >= 1 || undefined, 'readied at attach');
      const atAttach = readied();
      ctx.brave.send({ event: 'reattached', tabId: tab.tabId });
      await mine.run('Runtime.evaluate', { expression: '1' }, sessionId);
      await until(() => readied() === atAttach + 1 || undefined, 'readied again after a reattach');
      mine.close();
    }).then(async () => {
      const state = new SessionState();
      state.record('Network.setBypassServiceWorker', { bypass: true }, {});
      state.record('Network.setBypassServiceWorker', { bypass: false }, {});
      const replayed: string[] = [];
      await state.replay(async (method) => {
        replayed.push(method);
        return {};
      });
      assert.deepEqual(replayed, [], 'a bypass turned off is never set again');
    }));

  it('leaves a tab whose service worker the browser does not turn off, and the agent hears why', () =>
    withRelay({ ownCommandMs: 1000 }, async (ctx) => {
      const { token } = await scoped(ctx);
      const mine = await connected(ctx, token);
      const { targetId } = await mine.run('Target.createTarget', { url: 'https://crm.example.com/' });
      const tab = [...ctx.brave.tabs.values()].find((each) => each.targetId === targetId);
      assert.ok(tab !== undefined);
      const why = (reason: string) =>
        `tabrika: my-agent may not use tab ${tab.tabId}: the browser did not turn off its service worker, which a pairing scoped to sites needs (${reason})`;
      const detaches = () => ctx.brave.sent('detach').filter(({ tabId }) => tabId === tab.tabId).length;
      // The browser refuses the bypass: the attach fails, the tab is left.
      ctx.brave.answers.set('Network.setBypassServiceWorker', 'Not allowed');
      const refused = await mine.call('Target.attachToTarget', { targetId, flatten: true });
      assert.equal(refused.error?.message, why('Network.setBypassServiceWorker: Not allowed'));
      await until(() => detaches() === 1 || undefined, 'the tab left');
      // It does not answer: the same, once ownCommandMs pass.
      ctx.brave.answers.delete('Network.setBypassServiceWorker');
      ctx.brave.unanswered.add('Network.setBypassServiceWorker');
      const silent = await mine.call('Target.attachToTarget', { targetId, flatten: true });
      assert.equal(silent.error?.message, why('Network.setBypassServiceWorker: no answer in 1 s'));
      await until(() => detaches() === 2 || undefined, 'the tab left again');
      // The bypass answers: it attaches.
      ctx.brave.unanswered.delete('Network.setBypassServiceWorker');
      const sessionId = await mine.attach(String(targetId));
      assert.equal(detaches(), 2);
      // A reattach the browser does not ready again: the tab is left, its session ends, and a command that waited for
      // it hears why.
      ctx.brave.unanswered.add('Network.setBypassServiceWorker');
      const asked = sentWith(ctx.brave, 'Network.setBypassServiceWorker').length;
      ctx.brave.send({ event: 'reattached', tabId: tab.tabId });
      await until(
        () => sentWith(ctx.brave, 'Network.setBypassServiceWorker').length > asked || undefined,
        'readying again',
      );
      const waited = await mine.call('Runtime.evaluate', { expression: '1' }, sessionId);
      assert.equal(waited.error?.message, why('Network.setBypassServiceWorker: no answer in 1 s'));
      await until(
        () =>
          mine.events.find(
            ({ method, params }) => method === 'Target.detachedFromTarget' && params.sessionId === sessionId,
          ),
        'its session ended',
      );
      await until(() => detaches() === 3 || undefined, 'the tab left after the reattach');
      assert.equal(
        sentWith(ctx.brave, 'Runtime.evaluate').filter(({ params }) => params?.expression === '1').length,
        0,
      );
      mine.close();
    }));

  it("gives it no frame or worker session the relay did not keep for it, nor another agent's (0.17.0)", () =>
    withRelay({}, async (ctx) => {
      const { token } = await scoped(ctx);
      const mine = await connected(ctx, token);
      const { sessionId, tab } = await tabOf(ctx, mine);
      const autoAttach = { autoAttach: true, waitForDebuggerOnStart: true, flatten: true };
      assert.deepEqual(
        sentWith(ctx.brave, 'Target.setAutoAttach').map(({ params }) => params),
        [autoAttach],
        "the relay's own, in its tab (frames.test.ts)",
      );
      assert.deepEqual(await mine.run('Target.setAutoAttach', autoAttach, sessionId), {});
      assert.deepEqual(await mine.run('Target.setAutoAttach', autoAttach), {});
      assert.equal(sentWith(ctx.brave, 'Target.setAutoAttach').length, 1, 'its own is never asked of the browser');
      // A local agent that sees every tab works in the same tab and has its frames attached, each held at its start: a
      // frame with no address yet reaches it alone, and waits for it.
      const local = await AgentClient.connect(ctx.relay.url('/devtools/browser/local-agent?tabs=all'));
      await local.run('Target.setAutoAttach', autoAttach, await local.attach(tab.targetId));
      ctx.brave.event({
        tabId: tab.tabId,
        method: 'Target.attachedToTarget',
        params: { sessionId: 'child-1', targetInfo: { type: 'iframe' }, waitingForDebugger: true },
      });
      ctx.brave.event({ tabId: tab.tabId, sessionId: 'child-1', method: 'Page.frameNavigated', params: {} });
      ctx.brave.event({ tabId: tab.tabId, method: 'Page.loadEventFired', params: {} });
      await until(() => mine.events.find(({ method }) => method === 'Page.loadEventFired'), 'the last event');
      await until(() => local.events.find(({ sessionId: child }) => child === 'child-1'), "the local agent's frame");
      assert.deepEqual(
        mine.events.filter(
          (event) => event.sessionId === 'child-1' || JSON.stringify(event.params).includes('child-1'),
        ),
        [],
        'nothing of the frame reaches my-agent',
      );
      await local.run('Runtime.runIfWaitingForDebugger', {}, 'child-1');
      assert.deepEqual(
        ctx.brave
          .sent('command')
          .filter(({ sessionId: child }) => child === 'child-1')
          .map(({ method }) => method),
        ['Runtime.runIfWaitingForDebugger'],
        "the local agent's alone: the relay leaves it held and attached for it",
      );
      const commands = ctx.brave.sent('command').length;
      const reply = await mine.call('Runtime.runIfWaitingForDebugger', {}, 'child-1');
      assert.equal(reply.error?.message, 'Session with given id not found.');
      assert.equal(ctx.brave.sent('command').length, commands, 'it reached no browser');
      local.close();
      mine.close();
    }));

  it('drops what lies deeper in an event than it reads, never passing it on unread', () => {
    let deep: Record<string, unknown> = { headers: { Cookie: 'sid=deep', Accept: '*/*' } };
    for (let level = 0; level < 8; level++) deep = { inner: deep, level };
    const heard = redactEvent({
      method: 'Network.requestWillBeSent',
      params: { requestId: 'R1', request: { url: 'https://crm.example.com/', headers: { Cookie: 'sid=1' } }, deep },
    });
    assert.ok(heard !== undefined);
    assert.doesNotMatch(JSON.stringify(heard), /sid=/);
    const params = heard.params as unknown as {
      requestId: string;
      request: { headers: unknown };
      deep: { level: number };
    };
    assert.equal(params.requestId, 'R1');
    assert.deepEqual(params.request.headers, {});
    assert.equal(params.deep.level, 7, 'what it reads stays');
  });

  it('hears no sign-in header or cookie field, no other world and no Network event it does not list', () =>
    withRelay({}, async (ctx) => {
      const { token } = await scoped(ctx);
      const mine = await connected(ctx, token);
      const { tab } = await tabOf(ctx, mine);
      const event = (method: string, params: Record<string, unknown>) =>
        ctx.brave.event({ tabId: tab.tabId, method, params });
      event('Network.requestWillBeSentExtraInfo', {
        requestId: 'R1',
        associatedCookies: [{ cookie: { name: 'sid' }, blockedReasons: [] }],
        headers: { Cookie: 'sid=1', authorization: 'Bearer x', Accept: 'text/html' },
      });
      event('Network.responseReceivedExtraInfo', {
        requestId: 'R1',
        blockedCookies: [],
        headers: { 'Set-Cookie': 'sid=2', 'Content-Type': 'text/html' },
        headersText: 'HTTP/1.1 200 OK\r\nSet-Cookie: sid=2\r\n',
      });
      event('Network.webSocketWillSendHandshakeRequest', {
        requestId: 'W1',
        request: { headers: { cookie: 'sid=1', Origin: 'https://crm.example.com' } },
      });
      event('Runtime.executionContextCreated', {
        context: {
          id: 9,
          origin: 'chrome-extension://abcdefghijklmnopabcdefghijklmnop',
          name: 'Password manager',
          auxData: { isDefault: false, type: 'isolated', frameId: 'F1' },
        },
      });
      event('Runtime.executionContextCreated', {
        context: {
          id: 1,
          origin: 'https://crm.example.com',
          name: '',
          auxData: { isDefault: true, type: 'default', frameId: 'F1' },
        },
      });
      event('Network.dataReceived', { requestId: 'R1', dataLength: 10, encodedDataLength: 10 });
      event('Network.requestServedFromCache', { requestId: 'R1' });
      event('Fetch.requestPaused', { requestId: 'P1', request: { url: 'https://cdn.other.example/x.js' } });
      event('Page.loadEventFired', {});
      await until(() => mine.events.find(({ method }) => method === 'Page.loadEventFired'), 'the last event');
      const heard = (method: string) =>
        mine.events.filter((each) => each.method === method).map(({ params }) => params);
      const names = (value: unknown): string[] =>
        typeof value !== 'object' || value === null
          ? []
          : Object.entries(value).flatMap(([key, field]) => [key.toLowerCase(), ...names(field)]);
      for (const method of [
        'Network.requestWillBeSentExtraInfo',
        'Network.responseReceivedExtraInfo',
        'Network.webSocketWillSendHandshakeRequest',
      ]) {
        const [params] = heard(method);
        assert.ok(params !== undefined, `${method} reaches the agent`);
        for (const name of [
          'cookie',
          'authorization',
          'set-cookie',
          'associatedcookies',
          'blockedcookies',
          'headerstext',
        ]) {
          assert.ok(!names(params).includes(name), `${method} without ${name}`);
        }
      }
      assert.deepEqual(heard('Network.requestWillBeSentExtraInfo')[0]?.headers, { Accept: 'text/html' });
      assert.deepEqual(
        heard('Runtime.executionContextCreated').map((params) => (params.context as { id: number }).id),
        [1],
        "the page's main world alone",
      );
      for (const method of ['Network.dataReceived', 'Network.requestServedFromCache', 'Fetch.requestPaused']) {
        assert.deepEqual(heard(method), [], `${method} never reaches it`);
      }
      mine.close();
    }));

  it('keeps the worlds an agent may name: main worlds and its own, never an extension page', () => {
    const worlds = new Worlds();
    const created = (id: number, name: string, isDefault: boolean, origin = 'https://crm.example.com') =>
      worlds.event('S1', 'Runtime.executionContextCreated', {
        context: { id, name, origin, auxData: { isDefault, type: isDefault ? 'default' : 'isolated' } },
      });
    assert.equal(created(1, '', true), true);
    assert.equal(created(2, 'tabrika-world', false), false, 'not made by the agent');
    worlds.made('tabrika-world');
    assert.equal(created(3, 'tabrika-world', false), true);
    assert.equal(created(4, '', true, 'chrome-extension://abcdefghijklmnopabcdefghijklmnop'), false);
    assert.equal(worlds.allows('S1', 1) && worlds.allows('S1', 3) && !worlds.allows('S1', 2), true);
    assert.equal(worlds.event('S1', 'Runtime.consoleAPICalled', { executionContextId: 2, args: [] }), false);
    assert.equal(worlds.event('S1', 'Runtime.executionContextsCleared', {}), true);
    assert.equal(worlds.allows('S1', 1), false);
    assert.deepEqual(
      redactEvent({
        method: 'Fetch.requestPaused',
        params: { requestId: 'P1', request: { url: 'https://crm.example.com/', headers: { Cookie: 'sid=1', A: 'b' } } },
      })?.params,
      { requestId: 'P1', request: { url: 'https://crm.example.com/', headers: { A: 'b' } } },
      'a pause it is shown, without its sign-in headers',
    );
    assert.equal(redactEvent({ method: 'Fetch.somethingElse', params: {} }), undefined);
    assert.equal(sitesText([MAIL, CRM]), 'w:crm.example.com,r:mail.example.com');
  });
});

describe('what a pairing runs on its sites, as a local agent does (0.14.0)', () => {
  const UPLOAD = 'tabrika: my-agent uploads only files it sent: run tabrika upload, which sends them';

  it('is no longer held to the web only: an upload gets the upload refusal, a file: page and a local address stay refused (AT1)', () =>
    withRelay({}, async (ctx) => {
      const { token } = await scoped(ctx);
      const mine = await connected(ctx, token);
      const { sessionId } = await tabOf(ctx, mine);
      const upload = await mine.call('DOM.setFileInputFiles', { files: ['/etc/hosts'], nodeId: 1 }, sessionId);
      assert.equal(upload.error?.message, UPLOAD);
      assert.doesNotMatch(UPLOAD, /web only/);
      const navigate = async (url: string) => (await mine.call('Page.navigate', { url }, sessionId)).error?.message;
      assert.equal(
        await navigate('file:///etc/hosts'),
        'tabrika: my-agent may not open file:: its sites are crm.example.com, mail.example.com; ask the person for a new pairing that names it',
      );
      assert.equal(
        await navigate('http://192.168.1.10/'),
        'tabrika: my-agent may not open local or private network addresses the person did not allow; ask them for a new pairing that names 192.168.1.10',
      );
      assert.deepEqual(sentWith(ctx.brave, 'DOM.setFileInputFiles'), [], 'no upload reached the browser');
      // The MCP server's agents still work with the web only.
      const web = await AgentClient.connect(ctx.relay.url('/devtools/browser/web-agent?web=only'));
      const { targetId } = await web.run('Target.createTarget', { url: 'https://news.example.org/' });
      const webSession = await web.attach(String(targetId));
      const refused = await web.call('DOM.setFileInputFiles', { files: ['/etc/hosts'], nodeId: 1 }, webSession);
      assert.equal(
        refused.error?.message,
        'tabrika: DOM.setFileInputFiles is not for this agent: it works with the web only',
      );
      web.close();
      mine.close();
    }));

  it('hears a pause of its sites alone, the relay lets the others go on in their session, and its answers run on what it was shown (AT2)', () =>
    withRelay({}, async (ctx) => {
      const { link, token } = await scoped(ctx);
      const mine = await connected(ctx, token);
      const { sessionId, tab } = await tabOf(ctx, mine);
      await mine.run('Fetch.enable', { patterns: [{ urlPattern: '*' }] }, sessionId);
      const event = (method: string, params: Record<string, unknown>) =>
        ctx.brave.event({ tabId: tab.tabId, method, params });
      const request = (url: string) => ({ url, method: 'GET', headers: { Accept: '*/*' } });
      event('Fetch.requestPaused', { requestId: 'P1', request: request('https://crm.example.com/api') });
      event('Fetch.requestPaused', { requestId: 'P2', request: request('https://cdn.other.example/x.js') });
      event('Fetch.requestPaused', {
        requestId: 'P3',
        request: request('https://cdn.other.example/y'),
        responseStatusCode: 200,
      });
      event('Page.loadEventFired', {});
      await until(() => mine.events.find(({ method }) => method === 'Page.loadEventFired'), 'the events');
      await until(() => sentWith(ctx.brave, 'Fetch.continueResponse').length === 1 || undefined, 'the relay answers');
      assert.deepEqual(
        mine.events.filter(({ method }) => method === 'Fetch.requestPaused').map(({ params }) => params.requestId),
        ['P1'],
      );
      const continued = sentWith(ctx.brave, 'Fetch.continueRequest');
      assert.deepEqual(
        continued.map(({ params }) => params),
        [{ requestId: 'P2' }],
      );
      assert.deepEqual(
        sentWith(ctx.brave, 'Fetch.continueResponse').map(({ params }) => params),
        [{ requestId: 'P3' }],
      );
      for (const sent of [...continued, ...sentWith(ctx.brave, 'Fetch.continueResponse')]) {
        assert.equal(sent.tabId, tab.tabId, 'in the session it paused in');
        assert.equal(sent.sessionId, undefined);
      }
      const fulfil = { responseCode: 200, responseHeaders: [{ name: 'Content-Type', value: 'text/plain' }], body: '' };
      const other = await mine.call('Fetch.fulfillRequest', { requestId: 'P2', ...fulfil }, sessionId);
      assert.match(String(other.error?.message), /only on a request Tabrika showed it in this tab/);
      assert.equal(
        (await mine.call('Fetch.fulfillRequest', { requestId: 'P1', ...fulfil }, sessionId)).error,
        undefined,
      );
      assert.deepEqual(
        sentWith(ctx.brave, 'Fetch.fulfillRequest').map(({ params }) => params?.requestId),
        ['P1'],
      );
      // crm.example.com is Write: a POST only once the person allowed its first change there
      event('Fetch.requestPaused', { requestId: 'P4', request: request('https://crm.example.com/save') });
      await until(() => mine.events.find(({ params }) => params.requestId === 'P4'), 'the pause');
      const post = { requestId: 'P4', method: 'POST', postData: 'eA==' };
      assert.match(
        String((await mine.call('Fetch.continueRequest', post, sessionId)).error?.message),
        /the person has not allowed its first change on crm\.example\.com yet/,
      );
      ctx.brave.send({ event: 'firstWriteAnswer', pairing: link.id, site: 'crm.example.com', allow: true });
      await until(() => mine.events.find(({ method }) => method === 'Tabrika.firstWriteAllowed'), 'the Allow');
      assert.equal((await mine.call('Fetch.continueRequest', post, sessionId)).error, undefined);
      mine.close();
    }));

  it('lets the browser answer a sign-in ask off its sites, unheard, and turns Fetch off as it leaves or its pairing ends (AT4)', () =>
    withRelay({}, async (ctx) => {
      const { link, token } = await scoped(ctx);
      const first = await connected(ctx, token);
      const { sessionId, tab } = await tabOf(ctx, first);
      await first.run('Fetch.enable', { patterns: [{ urlPattern: '*' }], handleAuthRequests: true }, sessionId);
      ctx.brave.event({
        tabId: tab.tabId,
        method: 'Fetch.authRequired',
        params: {
          requestId: 'A1',
          request: { url: 'https://cdn.other.example/', method: 'GET', headers: {} },
          authChallenge: { source: 'Server', origin: 'https://cdn.other.example', scheme: 'basic', realm: 'x' },
        },
      });
      const answered = await until(() => sentWith(ctx.brave, 'Fetch.continueWithAuth')[0], 'the browser answers');
      assert.deepEqual(answered.params, { requestId: 'A1', authChallengeResponse: { response: 'Default' } });
      assert.equal(answered.tabId, tab.tabId);
      ctx.brave.event({ tabId: tab.tabId, method: 'Page.loadEventFired', params: {} });
      await until(() => first.events.find(({ method }) => method === 'Page.loadEventFired'), 'the last event');
      assert.deepEqual(
        first.events.filter(({ method }) => method.startsWith('Fetch.')),
        [],
        'the agent heard nothing',
      );
      // It leaves: Fetch goes off in its tab before the tab is let go.
      first.close();
      await until(() => sentWith(ctx.brave, 'Fetch.disable').length === 1 || undefined, 'Fetch off as it left');
      const off = ctx.brave.requests.findIndex((each) => each.op === 'command' && each.method === 'Fetch.disable');
      const detached = ctx.brave.requests.findIndex((each) => each.op === 'detach' && each.tabId === tab.tabId);
      assert.ok(detached === -1 || off < detached, 'before the tab is detached');
      // Its pairing ends: the same.
      const second = await connected(ctx, token);
      const again = await second.attach(tab.targetId);
      await second.run('Fetch.enable', { patterns: [{ urlPattern: '*' }] }, again);
      ctx.brave.send({ event: 'pairEnd', id: link.id });
      await until(
        () => sentWith(ctx.brave, 'Fetch.disable').length === 2 || undefined,
        'Fetch off as its pairing ended',
      );
    }));

  it('turns Fetch off as it leaves a tab it held twice, while another agent stays on the tab (AT4)', () =>
    withRelay({}, async (ctx) => {
      const { token } = await scoped(ctx);
      const mine = await connected(ctx, token);
      const { sessionId, tab } = await tabOf(ctx, mine);
      const twice = await mine.attach(tab.targetId);
      await mine.run('Fetch.enable', { patterns: [{ urlPattern: '*' }] }, sessionId);
      await mine.run('Fetch.enable', { patterns: [{ urlPattern: '*' }] }, twice);
      // Another agent holds the tab without Fetch.
      const local = await AgentClient.connect(ctx.relay.url('/devtools/browser/local-agent?tabs=all'));
      await local.attach(tab.targetId);
      mine.close();
      await until(() => sentWith(ctx.brave, 'Fetch.disable').length > 0 || undefined, 'Fetch off as it left');
      local.close();
    }));

  it("hears no pause of another agent's Fetch on its tab, answers none, and leaves that Fetch on as it goes (AT4)", () =>
    withRelay({}, async (ctx) => {
      const { token } = await scoped(ctx);
      const mine = await connected(ctx, token);
      const { sessionId, tab } = await tabOf(ctx, mine);
      const local = await AgentClient.connect(ctx.relay.url('/devtools/browser/local-agent?tabs=all'));
      const localSession = await local.attach(tab.targetId);
      await local.run('Fetch.enable', { patterns: [{ urlPattern: '*' }], handleAuthRequests: true }, localSession);
      const event = (method: string, params: Record<string, unknown>) =>
        ctx.brave.event({ tabId: tab.tabId, method, params });
      const request = (url: string) => ({ url, method: 'GET', headers: {} });
      const settled = async (marker: number) => {
        event('Page.loadEventFired', { timestamp: marker });
        for (const agent of [mine, local]) {
          await until(() => agent.events.find(({ params }) => params.timestamp === marker), 'the last event');
        }
      };
      const answers = () =>
        ['Fetch.continueRequest', 'Fetch.continueResponse', 'Fetch.continueWithAuth', 'Fetch.failRequest'].flatMap(
          (method) => sentWith(ctx.brave, method),
        );
      event('Fetch.requestPaused', { requestId: 'L1', request: request('https://crm.example.com/api') });
      event('Fetch.requestPaused', { requestId: 'L2', request: request('https://cdn.other.example/x.js') });
      event('Fetch.requestPaused', {
        requestId: 'L3',
        request: request('https://cdn.other.example/y'),
        responseStatusCode: 200,
      });
      event('Fetch.authRequired', {
        requestId: 'L4',
        request: request('https://cdn.other.example/'),
        authChallenge: { source: 'Server', origin: 'https://cdn.other.example', scheme: 'basic', realm: 'x' },
      });
      await settled(1);
      assert.deepEqual(
        mine.events.filter(({ method }) => method.startsWith('Fetch.')),
        [],
        'the pairing heard none of them',
      );
      assert.deepEqual(
        local.events.filter(({ method }) => method.startsWith('Fetch.')).map(({ params }) => params.requestId),
        ['L1', 'L2', 'L3', 'L4'],
      );
      assert.deepEqual(answers(), [], 'the relay answered none of them');
      const fulfil = { responseCode: 200, responseHeaders: [], body: '' };
      assert.match(
        String((await mine.call('Fetch.fulfillRequest', { requestId: 'L1', ...fulfil }, sessionId)).error?.message),
        /only on a request Tabrika showed it in this tab/,
      );
      // It turns Fetch on too: it hears a pause of its sites, and leaves the others to the other agent.
      await mine.run('Fetch.enable', { patterns: [{ urlPattern: '*' }] }, sessionId);
      event('Fetch.requestPaused', { requestId: 'L5', request: request('https://crm.example.com/api') });
      event('Fetch.requestPaused', { requestId: 'L6', request: request('https://cdn.other.example/z.js') });
      await settled(2);
      assert.deepEqual(
        mine.events.filter(({ method }) => method === 'Fetch.requestPaused').map(({ params }) => params.requestId),
        ['L5'],
      );
      assert.deepEqual(answers(), [], 'the other agent answers its own');
      // It leaves: the other agent's Fetch stays on.
      mine.close();
      await until(() => ctx.relay.relay.status().agents === 1 || undefined, 'the pairing left');
      assert.deepEqual(sentWith(ctx.brave, 'Fetch.disable'), []);
      local.close();
    }));

  it('sets extra headers, runs WebMCP on its sites alone, and is refused a trace (AT5)', () =>
    withRelay({}, async (ctx) => {
      const { token } = await scoped(ctx);
      const mine = await connected(ctx, token);
      const { sessionId, tab } = await tabOf(ctx, mine);
      assert.equal(
        (await mine.call('Network.setExtraHTTPHeaders', { headers: { 'X-Test': '1' } }, sessionId)).error,
        undefined,
      );
      assert.deepEqual(
        sentWith(ctx.brave, 'Network.setExtraHTTPHeaders').map(({ params }) => params?.headers),
        [{ 'X-Test': '1' }],
      );
      const override = await mine.call(
        'Network.setExtraHTTPHeaders',
        { headers: { 'X-HTTP-Method-Override': 'DELETE' } },
        sessionId,
      );
      assert.equal(
        override.error?.message,
        'tabrika: my-agent may not use Network.setExtraHTTPHeaders with a method-override header in a pairing scoped to sites: it would change what a request does',
      );
      assert.equal((await mine.call('WebMCP.enable', {}, sessionId)).error, undefined);
      assert.equal(
        (await mine.call('Tracing.start', {}, sessionId)).error?.message,
        "tabrika: my-agent may not use Tracing.start in a pairing scoped to sites: a trace taken from a tab records the browser's other tabs",
      );
      ctx.brave.send({ event: 'tabUpdated', target: { ...tab, url: 'https://news.example.org/landing' } });
      await until(
        async () =>
          (await mine.call('WebMCP.enable', {}, sessionId)).error?.message.includes(
            'in a tab outside its sites (news.example.org)',
          ) || undefined,
        'WebMCP refused outside its sites',
      );
      assert.equal(sentWith(ctx.brave, 'WebMCP.enable').length, 1, 'only on its site');
      assert.deepEqual(sentWith(ctx.brave, 'Tracing.start'), []);
      mine.close();
    }));

  it('reads a PDF stream it was given, and no other (AT6)', () =>
    withRelay({}, async (ctx) => {
      const { token } = await scoped(ctx);
      const mine = await connected(ctx, token);
      const { sessionId, tab } = await tabOf(ctx, mine);
      ctx.brave.answers.set('Page.printToPDF', { data: '', stream: 's1' });
      assert.deepEqual(await mine.run('Page.printToPDF', { transferMode: 'ReturnAsStream' }, sessionId), {
        data: '',
        stream: 's1',
      });
      // another agent on the same tab is given s2
      const local = await AgentClient.connect(ctx.relay.url('/devtools/browser/local-agent?tabs=all'));
      const localSession = await local.attach(tab.targetId);
      ctx.brave.answers.set('Page.printToPDF', { data: '', stream: 's2' });
      await local.run('Page.printToPDF', { transferMode: 'ReturnAsStream' }, localSession);
      assert.equal((await mine.call('IO.read', { handle: 's1', size: 1024 }, sessionId)).error, undefined);
      const refused = await mine.call('IO.read', { handle: 's2' }, sessionId);
      assert.equal(
        refused.error?.message,
        'tabrika: my-agent may use IO.read only on a stream Tabrika gave it in this tab (Page.printToPDF with transferMode ReturnAsStream)',
      );
      assert.equal((await mine.call('IO.close', { handle: 's1' }, sessionId)).error, undefined);
      assert.match(
        String((await mine.call('IO.read', { handle: 's1' }, sessionId)).error?.message),
        /only on a stream/,
      );
      assert.deepEqual(
        sentWith(ctx.brave, 'IO.read').map(({ params }) => params?.handle),
        ['s1'],
      );
      local.close();
      mine.close();
    }));

  it('readies its tab without a download ban, and answers its own download settings {} unrun (AT7)', () =>
    withRelay({}, async (ctx) => {
      const { token } = await scoped(ctx);
      const mine = await connected(ctx, token);
      const { sessionId } = await tabOf(ctx, mine);
      await until(() => sentWith(ctx.brave, 'Network.setBypassServiceWorker')[0], 'the tab readied');
      const behavior = { behavior: 'allow', downloadPath: '/tmp' };
      assert.deepEqual(await mine.run('Page.setDownloadBehavior', behavior, sessionId), {});
      assert.deepEqual(await mine.run('Browser.setDownloadBehavior', behavior), {});
      assert.deepEqual(sentWith(ctx.brave, 'Page.setDownloadBehavior'), [], 'neither readying nor the agent sent one');
      assert.deepEqual(sentWith(ctx.brave, 'Browser.setDownloadBehavior'), []);
      mine.close();
    }));
});

describe('the browser holds the sites', () => {
  it('runs nothing of a scoped pairing until the browser holds its sites, nor after it lost them or reconnected', () =>
    withRelay({}, async (ctx) => {
      ctx.brave.holdsGrants = false;
      const { link, token } = await scoped(ctx);
      const url = ctx.relay.url('/devtools/browser/my-agent');
      assert.equal(await refusal(url, bearer(token)), 503, 'not held yet: 503 at connect');
      ctx.brave.send({ event: 'grantHeld', id: link.id });
      const mine = await connected(ctx, token);
      assert.ok(await mine.run('Target.getTargets'));
      ctx.brave.send({ event: 'grantLost', id: link.id });
      await until(
        async () => ((await mine.call('Target.getTargets')).error?.message === NOT_HELD ? true : undefined),
        'each command refused once lost',
      );
      assert.equal(
        NOT_HELD,
        "tabrika: the browser is not holding the pairing's sites yet: ask the person to right-click the Tabrika icon in that browser (it says what is missing), then try again",
      );
      ctx.brave.send({ event: 'grantHeld', id: link.id });
      await until(
        async () => ((await mine.call('Target.getTargets')).error === undefined ? true : undefined),
        'held again',
      );
      mine.close();
      // The browser reconnects: the sites are held only once it says so again.
      ctx.brave.close();
      await until(() => ctx.relay.relay.browserNames().length === 0 || undefined, 'brave gone');
      const again = await FakeExtension.connect(
        ctx.relay.config.socketPath,
        'Brave Browser',
        VERSION,
        'someone',
        undefined,
        INSTALL,
      );
      again.holdsGrants = false;
      try {
        await until(() => again.sent('pairings')[0], 'brave back');
        assert.equal(await refusal(url, bearer(token)), 503, 'after a reconnect: 503 until it holds them');
        again.send({ event: 'grantHeld', id: link.id });
        (await connected(ctx, token)).close();
      } finally {
        again.close();
      }
    }));
});

describe('the end of a scoped pairing', () => {
  /** The agent's connection's close reason. */
  const closeReason = (mine: AgentClient) =>
    new Promise<string>((resolve) => mine.ws.once('close', (_code, reason) => resolve(reason.toString())));

  it('closes its tabs first on End, then sends the pairings without it, and the agent reads why', () =>
    withRelay({}, async (ctx) => {
      const { link, token } = await scoped(ctx);
      const mine = await connected(ctx, token);
      await tabOf(ctx, mine);
      const closed = closeReason(mine);
      const release = ctx.brave.hold('closeTabs');
      const before = ctx.brave.sent('pairings').length;
      ctx.brave.send({ event: 'pairEnd', id: link.id });
      await until(() => ctx.brave.sent('closeTabs').find(({ pairing }) => pairing === link.id), 'closeTabs');
      await pause(100);
      assert.equal(ctx.brave.sent('pairings').length, before, 'the pairings wait for tabsClosed');
      release();
      await until(() => ctx.brave.sent('pairings').length > before || undefined, 'the pairings without it');
      assert.deepEqual(ctx.brave.sent('pairings').at(-1)?.list, []);
      assert.match(
        await closed,
        /my-agent's pairing ended \(the person ended it from the extension menu\): ask the person again/,
      );
      await until(() => ctx.brave.sent('closeTab').length === 1 || undefined, 'and any tab left closed by the relay');
    }));

  it('waits 5 seconds for tabsClosed unless told otherwise', () => {
    assert.equal(CLOSE_TABS_MS, 5_000);
  });

  it('waits at most closeTabsMs for tabsClosed, and names why a tab that left its sites ended it', () =>
    withRelay({ closeTabsMs: 200 }, async (ctx) => {
      const { link, token } = await scoped(ctx);
      const mine = await connected(ctx, token);
      const closed = closeReason(mine);
      ctx.brave.hold('closeTabs'); // never answered
      const before = ctx.brave.sent('pairings').length;
      const started = Date.now();
      ctx.brave.send({ event: 'pairEnd', id: link.id, why: 'a tab left its sites' });
      await until(() => ctx.brave.sent('pairings').length > before || undefined, 'the pairings without it', 3000);
      assert.ok(Date.now() - started >= 180, 'after the wait');
      assert.match(await closed, /my-agent's pairing ended \(a tab left its sites\)/);
      assert.equal(
        ctx.notices.at(-1),
        `Tabrika: my-agent's pairing with ${BRAVE} ended: a tab it opened left its sites. Its tabs close.`,
      );
    }));

  it('closes its tabs when its time runs out, and when tabrika unpair ends it', async () => {
    let now = Date.parse('2026-12-18T05:00:00Z');
    await withRelay({ clock: () => now }, async (ctx) => {
      const { link, token } = await scoped(ctx);
      const mine = await connected(ctx, token);
      const closed = closeReason(mine);
      now += HOUR + 1000;
      await until(() => ctx.brave.sent('closeTabs').find(({ pairing }) => pairing === link.id), 'closeTabs', 3000);
      assert.match(await closed, /pairing ended \(its time ran out\)/);
      await until(
        () => ctx.notices.at(-1)?.endsWith('ended: its time ran out. Its tabs close.') || undefined,
        'the notice',
      );
    });
    await withRelay({}, async (ctx) => {
      const { link } = await scoped(ctx);
      const ended = await post(ctx.relay, '/unpair/my-agent', undefined, AUTH);
      assert.deepEqual(ended.body, { ended: 1 });
      await until(() => ctx.brave.sent('closeTabs').find(({ pairing }) => pairing === link.id), 'closeTabs');
      assert.equal(ctx.notices.at(-1), `Tabrika: my-agent's pairing with ${BRAVE} ended. Its tabs close.`);
    });
  });
});

describe('pairings made before sites', () => {
  /** pairings.json with an allowed pairing of 0.9.0 (no sites), one with `sites: []`, one whose `sites` is a string
   * and remote, and one that names its sites. */
  async function stored(home: string, meetingPoint: MemoryMeetingPoint) {
    const now = Date.now();
    const iso = (at: number) => new Date(at).toISOString();
    const browserSeat = randomSecret();
    const remoteId = randomId();
    writeFileSync(join(home, 'meeting-point'), `${meetingPoint.host}\n`); // the hub its remote pairing came through
    await meetingPoint.create(remoteId, seatHash(randomSecret()), seatHash(browserSeat));
    const pairing = (agent: string, extra: Partial<Pairing>, id = randomId()): Pairing => ({
      id,
      agent,
      forMs: HOUR,
      created: iso(now),
      codeUntil: iso(now + 600_000),
      codeHash: 'h',
      claimHash: 'c',
      state: 'allowed',
      install: INSTALL,
      browser: BRAVE,
      allowedAt: iso(now),
      until: iso(now + HOUR),
      tokenHash: 't',
      acked: true,
      ...extra,
    });
    const pairings = [
      pairing('old-agent', {}),
      pairing('empty-agent', { sites: [] }),
      pairing(
        'text-agent',
        {
          sites: 'crm.example.com' as unknown as Site[],
          remote: { host: meetingPoint.host, seat: browserSeat, key: 'k'.repeat(43) },
        },
        remoteId,
      ),
      pairing('kept-agent', { sites: [CRM] }),
      // `nas.lan` could be kept before 0.18.0 and never opened; from 0.18.0 the card says what it is
      pairing('lan-agent', { version: '0.17.0', sites: [CRM, { host: 'nas.lan', write: false }] }),
      pairing('new-lan-agent', { version: '0.18.0', sites: [{ host: 'nas.lan', write: false }] }),
    ];
    writeFileSync(join(home, 'pairings.json'), `${JSON.stringify({ v: 1, pairings }, null, 2)}\n`, { mode: 0o600 });
    return { remoteId, browserSeat };
  }

  async function config(): Promise<Config> {
    const home = mkdtempSync(join(tmpdir(), 'tabrika-'));
    return { home, socketPath: join(home, 'relay.sock'), port: await freePort(), token: Buffer.from(TOKEN) };
  }

  it('ends those that name no sites before it listens, ends their rooms, tells the person, and closes their tabs', async () => {
    const meetingPoint = new MemoryMeetingPoint();
    const at = await config();
    const { remoteId, browserSeat } = await stored(at.home, meetingPoint);
    const notices: string[] = [];
    const relay = new Relay(at, {
      quietMs: 0,
      sitesRequired: true,
      meetingPoint,
      notify: (text) => notices.push(text),
      osCheck: NO_OS_CHECK,
    });
    let brave: FakeExtension | undefined;
    try {
      const states = () =>
        Object.fromEntries(
          (JSON.parse(readFileSync(join(at.home, 'pairings.json'), 'utf8')) as { pairings: Pairing[] }).pairings.map(
            ({ agent, state, why }) => [agent, `${state}${why === undefined ? '' : `: ${why}`}`],
          ),
        );
      // Ended when the relay loads, before it listens.
      assert.deepEqual(states(), {
        'old-agent': `ended: ${UNSCOPED}`,
        'empty-agent': `ended: ${UNSCOPED}`,
        'text-agent': `ended: ${UNSCOPED}`,
        'kept-agent': 'allowed',
        'lan-agent': `ended: ${LOCAL_BEFORE}`,
        'new-lan-agent': 'allowed',
      });
      await relay.listen();
      await until(
        () =>
          meetingPoint.control(remoteId, browserSeat).then(
            (socket) => {
              socket.close();
              return undefined;
            },
            (error: unknown) => ((error as { status?: number }).status === 404 ? true : undefined),
          ),
        'the remote room ended',
      );
      for (const agent of ['old-agent', 'empty-agent', 'text-agent', 'lan-agent']) {
        assert.ok(
          notices.includes(`Tabrika: ${agent}'s pairing with ${BRAVE} ended. Its tabs close.`),
          `${agent}: ${notices.join(' | ')}`,
        );
      }
      // Their browser connects: their tabs close.
      brave = await FakeExtension.connect(at.socketPath, 'Brave Browser', VERSION, 'someone', undefined, INSTALL);
      for (const agent of ['old-agent', 'empty-agent', 'text-agent', 'lan-agent', 'kept-agent'])
        brave.addTab(`https://${agent}.example`, agent);
      const ended = store(relay).allowed().length;
      assert.equal(ended, 2, 'kept-agent and new-lan-agent are live');
      await until(() => brave?.sent('closeTabs').length === 4 || undefined, 'closeTabs for each', 3000);
      await until(() => brave?.sent('closeTab').length === 4 || undefined, 'their tabs closed', 3000);
      assert.deepEqual(
        [...brave.tabs.values()].map(({ agent }) => agent),
        ['kept-agent'],
      );
    } finally {
      brave?.close();
      await relay.close();
      rmSync(at.home, { recursive: true, force: true });
    }
  });

  it('keeps them while sites are not required', async () => {
    const meetingPoint = new MemoryMeetingPoint();
    const at = await config();
    await stored(at.home, meetingPoint);
    const relay = new Relay(at, { quietMs: 0, sitesRequired: false, meetingPoint, osCheck: NO_OS_CHECK });
    try {
      assert.deepEqual(
        store(relay)
          .allowed()
          .map(({ agent }) => agent),
        ['old-agent', 'empty-agent', 'text-agent', 'kept-agent', 'new-lan-agent'],
      );
    } finally {
      await relay.close();
      rmSync(at.home, { recursive: true, force: true });
    }
  });
});

/** The link `tabrika pair --remote` prints, against a meeting point in memory; it is stopped right after. */
async function remoteLink(options: PairOptions): Promise<string> {
  const folder = mkdtempSync(join(tmpdir(), 'tabrika-grant-'));
  const meetingPoint = new MemoryMeetingPoint();
  const lines: string[] = [];
  let stop: (signal: NodeJS.Signals) => void = () => {};
  const run = pairRemote(
    { ...options, remote: meetingPoint.host, tokenFile: join(folder, 'token.json') },
    {
      meetingPoint,
      sleep: (ms) => pause(Math.min(ms, 10)),
      now: Date.now,
      out: (line) => lines.push(line),
      err: () => {},
      signals: (handler) => {
        stop = handler;
        return () => {};
      },
    },
  );
  try {
    return await until(() => lines.find((line) => line.startsWith('https://')), 'the link', 3000);
  } finally {
    stop('SIGTERM');
    await run;
    rmSync(folder, { recursive: true, force: true });
  }
}
