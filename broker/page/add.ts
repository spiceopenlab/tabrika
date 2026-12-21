// The page an invite's link opens (`/add`, 0.21.0): public, the same for everyone, and before any sign-in. The part of
// the link after its `#` is a five-minute secret: this script takes it into the tab's own storage and clears it from the
// address, so that the sign-in that comes next, on a server that is not the hub, is not given it. It sends it nowhere.
// It imports nothing: what it would import is served only to a person who is signed in.
(() => {
  /** Where the tab keeps the part, and its whole form: the room, the computer's key, the invite, and the hub's name when
   * the link had room for it (extension/src/device-knock.ts reads it again, with every check, in talk.ts). */
  const KEPT = 'tabrika-invite';
  const PART = /^[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]{43}\.[A-Za-z0-9_-]{22}(?:\.([A-Za-z0-9_-]*))?$/;
  const PART_MAX = 300;
  const NAME_MAX = 40;

  function byId(id: string): HTMLElement {
    const found = document.getElementById(id);
    if (found === null) throw new Error(`add.html lacks #${id}`);
    return found;
  }

  /** The hub's name in the part, as text to show and nothing else: the person's own word, or whoever made the link's. */
  function nameIn(part: string): string {
    try {
      const binary = atob((PART.exec(part)?.[1] ?? '').replace(/-/g, '+').replace(/_/g, '/'));
      const name = new TextDecoder('utf-8', { fatal: true }).decode(
        Uint8Array.from(binary, (one) => one.charCodeAt(0)),
      );
      return /[\p{C}\p{Zl}\p{Zp}]/u.test(name) ? '' : [...name].slice(0, NAME_MAX).join('').trim();
    } catch {
      return '';
    }
  }

  const isPart = (part: string): boolean => part.length <= PART_MAX && PART.test(part);

  /** Takes the part out of the address into the tab's storage. Gives what the tab holds then: this part, or the one an
   * earlier look at this page took in; '' for none; undefined in a browser that keeps nothing for this page. */
  function takePart(): string | undefined {
    const part = location.hash.slice(1);
    if (location.hash !== '') history.replaceState(null, '', location.pathname);
    try {
      if (isPart(part)) sessionStorage.setItem(KEPT, part);
      else if (part !== '') sessionStorage.removeItem(KEPT); // another link, and not a whole one: the old one is not meant
      const kept = sessionStorage.getItem(KEPT) ?? '';
      return isPart(kept) ? kept : '';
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

  const title = byId('title');
  const lead = byId('lead');
  const notice = byId('notice');
  const signIn = byId('sign-in');
  const go = byId('go');

  function draw(titled: string, led: string, warned?: { head: string; text: string }, goesOn = false): void {
    title.textContent = titled;
    lead.textContent = led;
    lead.hidden = led === '';
    notice.hidden = warned === undefined;
    byId('notice-head').textContent = warned?.head ?? '';
    byId('notice-text').textContent = warned?.text ?? '';
    signIn.hidden = !goesOn;
  }

  const owner = `the person who runs ${location.host}.`;

  function start(): void {
    const part = takePart();
    if (part === undefined) {
      draw('Open it in Safari or Chrome', '', {
        head: 'This browser keeps nothing for this page',
        text: 'Open Safari or Chrome yourself, not in a private window, and scan the code on your computer again there.',
      });
      return;
    }
    if (part === '') {
      draw(
        'Scan the code again',
        "This page has no code to use. On your computer, open Tabrika's page and click Add a device, then point this device's camera at the code, or open its link here.",
      );
      return;
    }
    const inside = insideAnApp();
    byId('no-code').textContent =
      `Not let in, or no code in your mail? That address may not be on this hub's list. Ask ${owner}`;
    byId('inside').hidden = inside;
    go.className = inside ? 'sp-btn sp-secondary' : 'sp-btn';
    draw(
      `Sign in to ${nameIn(part) || location.host} first`,
      'Next you say who you are, with a code sent to your email or as the owner of this hub chose.',
      inside
        ? {
            head: 'Open it in Safari or Chrome',
            text: 'Another app shows you this page, and a passkey may not work in it. Open Safari or Chrome yourself, and scan the code on your computer again there: it does not come along.',
          }
        : undefined,
      true,
    );
    void ready();
  }

  /** A hub that cannot check an email yet says so here, before it sends the person to sign in. One that does not answer
   * changes nothing: the next page asks it again. */
  async function ready(): Promise<void> {
    const answer = await fetch('/v1/hub', { cache: 'no-store' }).catch(() => undefined);
    if (answer?.ok !== true) return;
    const { devices } = ((await answer.json().catch(() => null)) ?? {}) as { devices?: unknown };
    if (devices === 'no-email') {
      draw('This hub is not ready for devices', `Its owner first chooses who may sign in by email. Ask ${owner}`);
    } else if (devices === 'no-keys') {
      draw(
        'This hub cannot check your email now',
        `Wait a minute, then load this page again. If it says so again, ask ${owner}`,
      );
    }
  }

  go.addEventListener('click', (event) => {
    if (event.isTrusted) location.assign('/device');
  });
  // the link of a newer code, opened in this same tab, changes the address and loads nothing
  addEventListener('hashchange', () => {
    if (location.hash !== '') start();
  });
  start();
})();
