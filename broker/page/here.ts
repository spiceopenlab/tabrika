// The page behind "Allow from this device" (`/pair/<id>?here=1`, 0.22.0): public, the same for everyone, and before any
// sign-in. The part of an agent's link after its `#` holds the link's code: this script takes it into the tab's own
// storage and clears it from the address, so that the sign-in that may come next, on a server that is not the hub, is
// not given it. Then it goes on to `/device`, which reads it. It sends it nowhere.
// It imports nothing: what it would import is served only to a person who is signed in.
(() => {
  /** Where the tab keeps the link, `<id>#<part>`, and its whole form: the code, the agent's name, how many seconds it
   * asks, and its sites (extension/src/pairing.ts reads it again, with every check, in kept.ts). */
  const KEPT = 'tabrika-link';
  const PATH = /^\/pair\/([A-Za-z0-9_-]{22})$/;
  const LINK = /^[A-Za-z0-9_-]{22}#[A-Za-z0-9_-]{43}\.[A-Za-z0-9_-]{1,64}\.\d{2,6}(?:\.[A-Za-z0-9.:,_[\]-]{1,2100})?$/;
  const NEXT = '/device';
  /** How long the hub may take to say whether it signs anybody in: after that, the next page says it. */
  const HUB_MS = 4_000;

  function byId(id: string): HTMLElement {
    const found = document.getElementById(id);
    if (found === null) throw new Error(`here.html lacks #${id}`);
    return found;
  }

  function draw(title: string, lead: string, goesOn = false): void {
    byId('title').textContent = title;
    byId('lead').textContent = lead;
    byId('go').hidden = !goesOn;
  }

  /** Takes the link out of the address into the tab's storage. Gives what the tab holds of this very link then, which an
   * earlier look at this page may have taken in; '' for none; undefined in a browser that keeps nothing for this page. */
  function takeLink(): string | undefined {
    const id = PATH.exec(location.pathname)?.[1] ?? '';
    const part = location.hash.slice(1);
    if (location.hash !== '') history.replaceState(null, '', `${location.pathname}${location.search}`);
    try {
      const link = `${id}#${part}`;
      if (LINK.test(link)) sessionStorage.setItem(KEPT, link);
      const kept = sessionStorage.getItem(KEPT) ?? '';
      if (LINK.test(kept) && kept.startsWith(`${id}#`) && (part === '' || kept === link)) return kept;
      sessionStorage.removeItem(KEPT); // another link, or not a whole one: an old one is not meant
      return '';
    } catch {
      return undefined;
    }
  }

  /** Whether another app shows this page in a view of its own, as far as the browser's words tell: Android's say so, and
   * on an iPhone or iPad only a real browser names Safari. */
  function insideAnApp(): boolean {
    const agent = navigator.userAgent;
    return /; wv\)|FBA[NV]\/|Instagram/.test(agent) || (/iPhone|iPad|iPod/.test(agent) && !/Safari\//.test(agent));
  }

  /** Whether the hub signs anybody in: `no-email`, it was never set to; `no-keys`, it cannot check an email now. One that
   * does not answer in time changes nothing: the next page asks it again. */
  async function hubSays(): Promise<unknown> {
    try {
      const answer = await fetch('/v1/hub', { cache: 'no-store', signal: AbortSignal.timeout(HUB_MS) });
      return answer.ok ? ((await answer.json()) as { devices?: unknown } | null)?.devices : undefined;
    } catch {
      return undefined;
    }
  }

  const goOn = (): void => location.replace(NEXT);

  async function start(): Promise<void> {
    const link = takeLink();
    if (link === undefined) {
      draw(
        'Open it in Safari or Chrome',
        "This browser keeps nothing for this page. Open Safari or Chrome yourself, not in a private window, and open the agent's link there.",
      );
      return;
    }
    if (link === '') {
      draw('Open the link again from your chat', 'This page lost the part of the link that says what the agent asks.');
      return;
    }
    const devices = await hubSays();
    const owner = `the person who runs ${location.host}`;
    if (devices === 'no-email') {
      draw(
        'This hub is not ready for devices',
        `Open the agent's link in the browser that has Tabrika. To answer from here, its owner first chooses who may sign in by email. Ask ${owner}.`,
      );
    } else if (devices === 'no-keys') {
      draw(
        'This hub cannot check your email now',
        `Wait a minute, then open the agent's link again. If it says so again, ask ${owner}.`,
      );
    } else if (insideAnApp()) {
      draw(
        'Open it in Safari or Chrome',
        "Another app shows you this page, and a passkey may not work in it. Open Safari or Chrome yourself, and open the agent's link there.",
        true,
      );
    } else goOn();
  }

  byId('go').addEventListener('click', (event) => {
    if (event.isTrusted) goOn();
  });
  void start();
})();
