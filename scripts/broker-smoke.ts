// The meeting point's smoke test, run after each deploy of broker/: `pnpm smoke-broker <host>`, the address of the
// meeting point you deployed (Tabrika names none of its own).
// It reads the two pages of a pairing link's address (0.22.0). It makes one throwaway pairing on the live Worker, joins
// a control socket and one connection, passes bytes both ways, re-registers both seats, confirms and ends it. Then, for
// devices (0.21.0), it reads whether the hub is ready for them, checks that nothing of a device opens without a
// sign-in, and makes, opens and ends one home room. Last, it reads the files a phone's browser asks for by itself,
// with no sign-in (0.24.0). Each step passes or says why; it prints no secret, and the rooms it makes are gone at the
// end (or by themselves 10 minutes later if a step fails). It signs in nowhere, so a device that joins is checked by
// hand: README.md beside the Worker.
import { createHash, randomBytes } from 'node:crypto';

const host = process.argv[2] ?? '';
// a hub that runs on this computer has no certificate (CI starts one before any deploy)
const isLocal = /^localhost:\d{1,5}$/.test(host);
if (!isLocal && !/^(?:[a-z0-9-]+\.)+[a-z][a-z0-9-]*[a-z0-9]$/i.test(host)) {
  console.error('usage: pnpm smoke-broker <host>, the meeting point you deployed (e.g. tabrika.example.com)');
  process.exit(2);
}
const HTTP = `http${isLocal ? '' : 's'}://${host}`;
const WS = `ws${isLocal ? '' : 's'}://${host}`;
const STEP_MS = 10_000;

const secret = () => randomBytes(32).toString('base64url');
const hash = (value: string) => createHash('sha256').update(value).digest('base64url');
const id = randomBytes(16).toString('base64url');
const connection = randomBytes(16).toString('base64url');
const seats = { agent: secret(), browser: secret() };

let failed = false;
function result(ok: boolean, step: string, why = ''): void {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${step}${why ? `: ${why}` : ''}`);
  if (!ok) failed = true;
}

async function post(path: string, body: unknown, seat?: string, extra: Record<string, string> = {}) {
  const headers: Record<string, string> = { 'content-type': 'application/json', ...extra };
  if (seat !== undefined) headers.authorization = `Seat ${seat}`;
  const response = await fetch(`${HTTP}${path}`, { method: 'POST', headers, body: JSON.stringify(body) });
  return { status: response.status, body: (await response.json().catch(() => ({}))) as Record<string, unknown> };
}

/** A WebSocket to the room, with the frames it receives. */
async function socket(path: string, seat: string) {
  const ws = new WebSocket(`${WS}${path}`, {
    headers: { authorization: `Seat ${seat}` },
  } as unknown as string[]);
  ws.binaryType = 'arraybuffer';
  const frames: (string | ArrayBuffer)[] = [];
  const closed = new Promise<number>((resolve) => ws.addEventListener('close', (event) => resolve(event.code)));
  ws.addEventListener('message', (event) => frames.push(event.data as string | ArrayBuffer));
  await new Promise<void>((resolve, reject) => {
    ws.addEventListener('open', () => resolve());
    ws.addEventListener('error', () => reject(new Error(`${path.split('/').at(-1)} did not open`)));
  });
  /** The next frame that matches, within a step's time. */
  const frame = async (match: (data: string | ArrayBuffer) => boolean): Promise<string | ArrayBuffer> => {
    const until = Date.now() + STEP_MS;
    while (Date.now() < until) {
      const at = frames.findIndex(match);
      const [found] = at >= 0 ? frames.splice(at, 1) : [];
      if (found !== undefined) return found;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    throw new Error('no such frame in time');
  };
  return { ws, frame, closed };
}

const text = (data: string | ArrayBuffer) => (typeof data === 'string' ? data : new TextDecoder().decode(data));

/** The pages of a pairing link's address: the first, with no script, and the one its button opens (0.22.0). */
async function linkPages(): Promise<void> {
  const read = async (path: string) => {
    const answer = await fetch(`${HTTP}${path}`);
    const [policy, referrer] = ['content-security-policy', 'referrer-policy'].map((name) => answer.headers.get(name));
    const has = (...rules: string[]) => rules.every((rule) => policy?.split('; ').includes(rule));
    return {
      answer,
      has,
      closed: has("frame-ancestors 'none'") && referrer === 'no-referrer',
      text: await answer.text(),
    };
  };
  const first = await read(`/pair/${id}`);
  const noScript = first.has("script-src 'none'") && !/<script/i.test(first.text);
  result(first.answer.status === 200 && noScript, 'the link page is static, with no script');
  const button = first.closed && first.has("form-action 'self'") && /<form\b/i.test(first.text);
  result(button, 'its button allows from a device', button ? '' : 'a hub from before 0.22.0 has none: deploy it again');
  if (!button) return;
  const here = await read(`/pair/${id}?here=1`);
  const runs = here.closed && here.has("script-src 'self'", "form-action 'none'") && /src="\/here\.js"/.test(here.text);
  result(here.answer.status === 200 && runs, 'the page it opens runs its own script alone', `${here.answer.status}`);
  const script = await read('/here.js');
  const isScript = /^text\/javascript\b/.test(script.answer.headers.get('content-type') ?? '');
  result(script.answer.status === 200 && isScript, 'that script is served', `${script.answer.status}`);
  const other = await read(`/pair/${id}?here=2`);
  result(other.has("script-src 'none'") && other.text === first.text, 'any other query shows the link page');
}

async function main(): Promise<void> {
  const made = await post('/v1/pairings', { id, agentSeat: hash(seats.agent), browserSeat: hash(seats.browser) });
  result(made.status === 201, 'a pairing room is made', `${made.status}`);
  const fromPage = await post('/v1/pairings', { id }, undefined, { origin: 'https://example.com' });
  result(fromPage.status === 403, 'a web page is refused', `${fromPage.status}`);

  const control = await socket(`/v1/pairings/${id}/control`, seats.browser);
  result(true, 'the browser seat opens its control socket');
  const agent = await socket(`/v1/pairings/${id}/c/${connection}`, seats.agent);
  const announced = await control.frame((data) => text(data).includes(connection));
  result(JSON.parse(text(announced)).open === connection, 'the control socket hears of the new connection');
  const browser = await socket(`/v1/pairings/${id}/c/${connection}`, seats.browser);
  result(
    JSON.parse(text(await agent.frame((data) => typeof data === 'string'))).joined === true,
    'the agent hears the browser joined',
  );
  agent.ws.send(new TextEncoder().encode('ping'));
  result(
    text(await browser.frame((data) => typeof data !== 'string')) === 'ping',
    'bytes pass from the agent to the browser',
  );
  browser.ws.send(new TextEncoder().encode('pong'));
  result(
    text(await agent.frame((data) => typeof data !== 'string')) === 'pong',
    'bytes pass from the browser to the agent',
  );

  const next = { agent: secret(), browser: secret() };
  const first = await post(`/v1/pairings/${id}/seat`, { next: hash(next.agent) }, seats.agent);
  const second = await post(`/v1/pairings/${id}/seat`, { next: hash(next.browser) }, seats.browser);
  result(first.body.seated === false && second.body.seated === true, 'both seats re-register');
  const seatedCodes = await Promise.all([control.closed, agent.closed, browser.closed]);
  result(
    seatedCodes.every((code) => code === 4004),
    'seating closes every socket opened with the link secrets',
    seatedCodes.join(' '),
  );
  const old = await post(`/v1/pairings/${id}/end`, {}, seats.agent);
  result(old.status === 403, 'the link secrets work no more', `${old.status}`);

  const relay = await socket(`/v1/pairings/${id}/control`, next.browser);
  const until = Date.now() + 3_600_000;
  relay.ws.send(JSON.stringify({ confirm: until }));
  const confirmed = await relay.frame((data) => text(data).includes('confirmed'));
  result(JSON.parse(text(confirmed)).confirmed === until, 'the relay, back with its new secret, confirms the pairing');

  const ended = await post(`/v1/pairings/${id}/end`, {}, next.agent);
  result(ended.status === 200, 'the agent seat ends it', `${ended.status}`);
  const code = await relay.closed;
  result(code === 4001, 'its control socket closes', `${code}`);
  const gone = await post(`/v1/pairings/${id}/end`, {}, next.agent);
  result(gone.status === 404, 'the room is gone', `${gone.status}`);
}

/** Whether a WebSocket opened at an address, as a page of `origin` would ask for it with no sign-in. */
async function opens(path: string, origin: string): Promise<boolean> {
  const ws = new WebSocket(`${WS}${path}`, { headers: { origin } } as unknown as string[]);
  return new Promise((resolve) => {
    ws.addEventListener('open', () => {
      ws.close();
      resolve(true);
    });
    ws.addEventListener('error', () => resolve(false));
  });
}

async function devices(): Promise<void> {
  const hub = await fetch(`${HTTP}/v1/hub`);
  const about = (await hub.json().catch(() => ({}))) as { v?: unknown; devices?: unknown };
  const known = ['ready', 'no-email', 'no-keys'].includes(String(about.devices));
  result(hub.status === 200 && about.v === 1 && known, 'the hub says whether devices can sign in', `${about.devices}`);
  const add = await fetch(`${HTTP}/add`);
  const policy = add.headers.get('content-security-policy') ?? '';
  result(add.status === 200 && /script-src 'self'/.test(policy), 'the page before the sign-in opens', `${add.status}`);
  // Cloudflare Access sends it to its own sign-in page (a redirect); without Access in front, the Worker refuses it.
  const device = await fetch(`${HTTP}/device`, { redirect: 'manual' });
  result([301, 302, 303, 307, 401, 503].includes(device.status), 'the device page needs a sign-in', `${device.status}`);

  const room = randomBytes(16).toString('base64url');
  const seat = secret();
  const made = await post('/v1/homes', { id: room, seat: hash(seat) });
  result(made.status === 201, 'a home room is made', `${made.status}`);
  result((await post('/v1/homes', { id: room, seat: hash(seat) })).status === 409, 'its id is taken once');
  const control = await socket(`/v1/homes/${room}/control`, seat);
  control.ws.send('ping');
  result((await control.frame((data) => data === 'pong')) === 'pong', 'the platform answers the relay’s ping');
  result(!(await opens(`/device/socket/${room}`, `https://${host}`)), 'no device joins it without a sign-in');
  const wrong = await post(`/v1/homes/${room}/end`, {}, secret());
  result(wrong.status === 403, 'another seat cannot end it', `${wrong.status}`);
  const ended = await post(`/v1/homes/${room}/end`, {}, seat);
  result(ended.status === 200, 'its seat ends it', `${ended.status}`);
  const code = await control.closed;
  result(code === 4404, 'its control socket closes', `${code}`);
}

/** The script that shows a notification, which may fetch nothing, and what puts the page on a Home Screen (0.24.0).
 * Each comes with no sign-in: a phone's browser asks for them with none. */
async function phoneFiles(): Promise<void> {
  const read = (path: string) => fetch(`${HTTP}${path}`, { redirect: 'manual' });
  const push = await read('/push.js');
  const policy = push.headers.get('content-security-policy')?.split('; ') ?? [];
  const isScript = /^text\/javascript\b/.test(push.headers.get('content-type') ?? '');
  const shows = push.status === 200 && isScript && policy.includes("connect-src 'none'") && (await push.text()) !== '';
  const why = shows ? '' : `${push.status}: a hub from before 0.24.0 has none, deploy it again`;
  result(shows, 'the script of the notifications comes with no sign-in', why);
  const app = await read('/app.webmanifest');
  const manifest = (await app.json().catch(() => ({}))) as { start_url?: unknown; icons?: unknown };
  const isManifest = /^application\/manifest\+json\b/.test(app.headers.get('content-type') ?? '');
  result(app.status === 200 && isManifest && manifest.start_url === '/device', 'so does its manifest', `${app.status}`);
  const named = Array.isArray(manifest.icons)
    ? manifest.icons.map((icon: unknown) => String((icon as { src?: unknown } | null)?.src ?? ''))
    : [];
  const icons = await Promise.all(
    ['/icons/180.png', ...named].map(async (path) => {
      const icon = await read(path);
      await icon.arrayBuffer();
      return icon.status === 200 && /^image\/png\b/.test(icon.headers.get('content-type') ?? '')
        ? ''
        : `${path} ${icon.status}`;
    }),
  );
  const missing = icons.filter((each) => each !== '');
  result(named.length > 0 && missing.length === 0, 'and its icons', missing.join(', '));
}

const timer = setTimeout(() => {
  result(false, 'the smoke test', 'took over 60 s');
  process.exit(1);
}, 60_000);
linkPages()
  .then(main)
  .then(devices)
  .then(phoneFiles)
  .catch((error: unknown) => result(false, 'the smoke test', error instanceof Error ? error.message : String(error)))
  .finally(() => {
    clearTimeout(timer);
    console.log(failed ? `The meeting point at ${host} failed its smoke test.` : `The meeting point at ${host} works.`);
    process.exit(failed ? 1 : 0);
  });
