// The names of sites: what a pairing may ask for (`cleanSite`, one normaliser for the CLI and the relay alike), which
// hosts a site covers (`covers`), which hosts are this computer's or a private network's (`isLocalNetworkHost`), and
// Tabrika's own port, which no paired agent opens whatever the host (`ownPortRefusal`).

/** Suffixes under which strangers hold sites: a pairing names the exact site under them, never the suffix. A short
 * list of the common ones, not the public suffix list (third-party data). */
const SHARED_SUFFIXES = new Set([
  'amazonaws.com',
  'appspot.com',
  'azurewebsites.net',
  'blogspot.com',
  'cloudfront.net',
  'firebaseapp.com',
  'fly.dev',
  'github.io',
  'gitlab.io',
  'glitch.me',
  'googleusercontent.com',
  'herokuapp.com',
  'myshopify.com',
  'netlify.app',
  'ngrok-free.app',
  'ngrok.io',
  'now.sh',
  'onrender.com',
  'pages.dev',
  'repl.co',
  'surge.sh',
  'vercel.app',
  'web.app',
  'workers.dev',
]);
/** The common top-level names, under which strangers hold every site: no computer's own name. A name with no dot is
 * held exactly anyway (`exactSite`); these are refused so that none stands on a card as one site. */
const TOP_LEVEL = new Set(
  'ai app arpa biz ca ch cn co com de dev edu es eu fr gov in info int io it jp me mil net nl org ru uk us xyz'.split(
    ' ',
  ),
);
/** AWS's own labels under amazonaws.com: a region (`us-east-1`), S3's (`s3`, `s3-website`, `s3-us-west-2`) and those of
 * its other service hosts (`execute-api`, `elb`, `compute-1`, ...). A name there made of these labels alone is AWS's,
 * under which strangers hold buckets, APIs and machines; so is every name one label under amazonaws.com. */
const AWS_LABEL =
  /^(?:[a-z]{2}(?:-gov|-iso[a-z]?)?-[a-z]+-\d+|s3(?:-[a-z0-9-]+)?|execute-api|elb|compute(?:-\d+)?|dualstack|lambda-url|vpce)$/;
/** Names whose DNS answers with any address a name spells (`127.0.0.1.nip.io`), this computer's and private ones
 * included: never a site, nor anything under them. */
const ANY_ADDRESS = ['nip.io', 'sslip.io', 'xip.io', 'localtest.me', 'lvh.me'];
/** A two-letter country code under one of these, such as `co.uk` or `or.mu`. */
const COUNTRY_SUFFIX = /^(co|com|org|net|ac|gov|edu|or|ne|me|ltd|plc)\.[a-z]{2}$/;
/** A DNS label as Chrome's rules take it: letters, digits and hyphens, an international name in its `xn--` form. */
const LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const IPV4 = /^\d{1,3}(\.\d{1,3}){3}$/;
/** A whole local network's suffix: a pairing names one computer under it. */
const LOCAL_SUFFIXES = ['local', 'lan', 'internal', 'home.arpa'];

/** Whether a site is held exactly, never as a suffix: an IP address, and a name with no dot (`nas`), which is one
 * computer of the local network. `localhost` covers the names under it, which the browser takes to this computer. */
export const exactSite = (site: string): boolean =>
  site.startsWith('[') || IPV4.test(site) || (!site.includes('.') && site !== 'localhost');

/** Whether `host` is `site` or one of its subdomains, label by label (`crm.example.com` covers `app.crm.example.com`,
 * never `notcrm.example.com`); an IP address or a name with no dot covers itself alone. Both as the URL parser writes
 * them, an IPv6 address in its brackets. */
export const covers = (site: string, host: string): boolean =>
  host === site || (!exactSite(site) && host.endsWith(`.${site}`));

/** A site, cleaned: lower case, the host of a pasted web address, no trailing dot, an international name in its `xn--`
 * form, an IPv6 address in brackets (the URL parser's, as Chrome's rules take it); or why it cannot be asked, as the
 * line the agent reads. A computer's own address or local name is a site as any other (0.18.0): the person sees it on
 * the card. */
export function cleanSite(value: string): { host: string } | { refused: string } {
  const text = value.trim();
  const refused = (why: string) => ({ refused: `tabrika: ${text} cannot be asked: ${why}` });
  if (text.includes('*')) return refused('a * names no one site; name each site this task needs');
  const pasted = /^[a-z][a-z0-9+.-]*:\/\//i.test(text);
  if (pasted && !/^https?:\/\//i.test(text))
    return refused('it is not a web address; give a host such as crm.example.com');
  let host: string;
  try {
    host = new URL(pasted ? text : `http://${text}`).hostname;
  } catch {
    return /^[0-9a-f.]*:[0-9a-f.]*:[0-9a-f:.]*$/i.test(text)
      ? refused('write an IPv6 address in brackets, such as [fd00::1]')
      : refused('it is not a site name; give a host such as crm.example.com');
  }
  host = host.replace(/\.$/, '');
  if (host.startsWith('[') || IPV4.test(host) || host === 'localhost') return { host };
  const labels = host.split('.');
  if (host.length > 253 || !labels.every((label) => LABEL.test(label)) || /^\d+$/.test(labels.at(-1) ?? '')) {
    return refused('it is not a site name; give a host such as crm.example.com');
  }
  if (host.endsWith('.localhost')) return refused('it is this computer; ask localhost, which covers it');
  if (LOCAL_SUFFIXES.includes(host)) {
    return refused(`it is every computer of a local network; ask the exact one, such as nas.${host}`);
  }
  if (ANY_ADDRESS.some((name) => covers(name, host))) {
    return refused('it can point at any address of this computer or a private network; ask that address itself');
  }
  if (TOP_LEVEL.has(host) || SHARED_SUFFIXES.has(host) || COUNTRY_SUFFIX.test(host) || awsOwn(host)) {
    return refused(`strangers hold sites under it; ask the exact site, such as app.${host}`);
  }
  return { host };
}

/** Whether `host` is one of AWS's own names under amazonaws.com (`AWS_LABEL`). */
function awsOwn(host: string): boolean {
  if (!host.endsWith('.amazonaws.com')) return false;
  const labels = host.slice(0, -'.amazonaws.com'.length).split('.');
  return labels.length === 1 || labels.every((label) => AWS_LABEL.test(label));
}

/** An IPv4 address the browser reads as this computer's, a private network's or a link-local one: 0/8 (0.0.0.0 reaches
 * this computer), 127/8, 10/8, 172.16/12, 192.168/16, 169.254/16 and 100.64/10 (a carrier's or a private overlay
 * network's shared space). */
function localIpv4(parts: readonly number[]): boolean {
  const [a = -1, b = -1] = parts;
  return (
    a === 0 ||
    a === 127 ||
    a === 10 ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 169 && b === 254) ||
    (a === 100 && b >= 64 && b <= 127)
  );
}

/** Names only this computer or a local network answers to: these, any name under a `LOCAL_SUFFIXES` one, and any under
 * `localhost`. */
const LOCAL_NAMES = new Set(['localhost', 'localhost.localdomain', 'home.arpa']);

/** The 8 groups of an IPv6 address as the URL parser writes it (`::1`, `fe80::1`, `::ffff:7f00:1`); undefined when it
 * is not one. */
function ipv6Groups(text: string): number[] | undefined {
  const halves = text.split('::');
  if (halves.length > 2) return undefined;
  const read = (half: string | undefined) => (half === undefined || half === '' ? [] : half.split(':'));
  const head = read(halves[0]);
  const tail = read(halves[1]);
  const missing = 8 - head.length - tail.length;
  if (halves.length === 1 ? missing !== 0 : missing < 1) return undefined;
  const groups = [...head, ...Array<string>(halves.length === 1 ? 0 : missing).fill('0'), ...tail];
  if (!groups.every((group) => /^[0-9a-f]{1,4}$/i.test(group))) return undefined;
  return groups.map((group) => Number.parseInt(group, 16));
}

/** Whether a host, as the URL parser gives it, names this computer, a private network or a link-local address:
 * `localhost`, `localhost.localdomain`, a name with no dot (`router`, `ip6-localhost`), a `.localhost`, `.local`,
 * `.lan`, `.internal` or `.home.arpa` name, an IPv4 address above, or the IPv6 loopback, unspecified, fc00::/7,
 * fe80::/10 and an IPv4 address mapped into IPv6. It reads the name only: a public name that resolves to a local address
 * is not caught. */
export function isLocalNetworkHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/\.$/, '');
  if (LOCAL_NAMES.has(host) || ['localhost', ...LOCAL_SUFFIXES].some((suffix) => host.endsWith(`.${suffix}`)))
    return true;
  if (IPV4.test(host)) return localIpv4(host.split('.').map(Number));
  // a name with no dot is one of the local network's (the browser and the network complete it), never a public site
  if (!host.startsWith('[') || !host.endsWith(']')) return host !== '' && !host.includes('.');
  const groups = ipv6Groups(host.slice(1, -1));
  if (groups === undefined) return true; // an IPv6 form the parser would not write: never let it through
  const [first = 0] = groups;
  const allZero = (from: number, to: number) => groups.slice(from, to).every((group) => group === 0);
  if (allZero(0, 7) && (groups[7] === 0 || groups[7] === 1)) return true; // :: and ::1
  if ((first & 0xfe00) === 0xfc00 || (first & 0xffc0) === 0xfe80) return true;
  if (allZero(0, 5) && groups[5] === 0xffff) {
    const [high = 0, low = 0] = groups.slice(6);
    return localIpv4([high >> 8, high & 0xff, low >> 8, low & 0xff]);
  }
  return false;
}

/** Why a paired agent may not open or call this web address, or undefined: it is on Tabrika's own port (`ownPort`), on
 * which the relay takes its agents and asks for pairings. Refused whatever the host: a name of any site may point at
 * this computer. The browser's own rules (extension/src/grant-rules.ts) block it for every request of its tabs. */
export function ownPortRefusal(agent: string, url: URL, ownPort: number | undefined): string | undefined {
  const port = Number(url.port || (url.protocol === 'https:' ? 443 : 80));
  return port === ownPort ? `tabrika: ${agent} may not open port ${port}: it is Tabrika's own` : undefined;
}
