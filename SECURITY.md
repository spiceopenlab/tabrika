# Security

Tabrika lets agents drive a browser you are signed in to, so a flaw in it can reach your accounts. Please report one
privately: open a draft advisory under the repository's **Security** tab, **Report a vulnerability**. Do not open a
public issue for it.

## What Tabrika promises

- **Only this computer.** The relay listens on 127.0.0.1 and answers only a client that holds the token in
  `~/.tabrika/token` (`%LOCALAPPDATA%\Tabrika\token` on Windows), readable by you alone. The extension talks to the
  relay only through Chrome's native messaging, which starts the host that setup registered for the extension's own id.
- **Your tabs stay yours, by default.** The `tabrika` command and the MCP server give each agent only the tabs it
  opened, unless you start it with `TABRIKA_TABS=all`; it never brings the browser to the front, moves or closes your
  windows, or changes where files are saved.
- **A short list of browser commands.** The relay runs only the Chrome DevTools Protocol methods its agents need
  (`src/relay/policy.ts`) and refuses every other by name. Methods that read or change your cookies, site data,
  permissions or certificate checks are always refused, cookie headers are taken out of the network events and
  headers an agent sees or sets, and an agent's name is never one an object already answers to.
- **A paired agent gets the sites you kept, by your click.** An agent paired by a link holds no relay token: its token
  works only for its agent name, in the profile where you clicked Allow on the extension's own page, on its own tabs and
  on the web only (no `file:` page, so it cannot read this computer's token through the browser), until it lapses or
  you end it, and your computer shows a notification at every Allow and every end.
- **A pairing names its sites (0.11.0).** The agent asks for sites, each Read or Write, and a length of at most 7 days;
  you may keep fewer sites, lower Write to Read, or pick another length, never more than it asked. A link that names no
  sites pairs nothing. The browser holds the rules, not the agent: while the pairing lives, the agent's tabs (and only
  those: not yours, not another profile's) cannot open or send a request to a site that was not kept, a Read site gets
  only GET, HEAD and OPTIONS requests and no live socket from them, other sites give them only scripts, styles, images,
  fonts and media with no cookie or `Authorization` header and no `Set-Cookie` kept, and addresses of this computer, a
  private network or a link-local one, and names only a local network answers to, are blocked. The relay also refuses the agent a sign-in: cookies and site data,
  response bodies of other sites, the Fetch domain, download commands, uploads and pasting from your clipboard are never
  available to it, downloads are blocked as far as the browser lets an extension (Downloads, below), and the cookie and `Authorization` headers are taken out of the network events it hears. Each
  rule is set before the agent may use a tab, and is dropped only after the pairing's tabs close. A pairing ends at its
  time, when you click End, with `tabrika unpair`, or when a tab it opened starts outside its sites.
- **A remote pairing is end to end.** An agent on another computer reaches the relay through a meeting point
  (broker/), which passes TLS records it cannot read. Tabrika names none of its own: you deploy yours on your own
  Cloudflare account and save its address (`tabrika meeting-point`), and your browsers take remote links on that
  address only. Inside it: TLS 1.2 with a pre-shared key, the
  link's code for the first connection and then a key K both ends derive from it. Both ends show a number derived from
  that first handshake; the relay serves the agent nothing until you confirm the numbers match, and different numbers
  end the pairing. The link's name, length and sites are bound into the first key, so an edited link never pairs.
- **MCP agents stay on the web.** The MCP server's agents open web addresses only (never `file:`), put no file of the
  computer in a form, run only page actions and reads with the flags each command needs, and never your tabs, whatever
  your environment says. The relay holds them to the first two as well.
- **The token has one form, on every system.** It is 64 lowercase hex characters, written atomically. The relay, the
  `tabrika` command and the native host stop with one line on an empty, unreadable or other file, never run without a
  token, and never accept a request that sends none.
- **No shared-folder paths, on every system.** The relay refuses every agent a `file:` address that names a host other
  than this computer, and any path that starts `\\` or `//`, to open, upload from or download to. Windows would send
  your sign-in to that host.
- **On Windows, the folder is yours alone.** Tabrika's folder, `%LOCALAPPDATA%\Tabrika`, sits in your own profile and
  has an explicit access list that setup sets before the token exists: you and SYSTEM, with Administrators allowed.
  The relay and the native host read the list each time they start, and stop, naming the fix, when it allows anyone
  else. A token file you write outside the folder gets the same list.
- **On Windows, the extension's link proves itself both ways.** The relay listens for the native host on 127.0.0.1, on a
  port the system picks. Before any message passes, each side proves it holds the token: a program that took the port
  gets none of the extension's bytes, and a program that only connects gets no message. The proofs are bound to the
  connection's two ports, so a program that takes the port and passes the bytes on to the relay gets nothing either.
- **On Windows, commands run by absolute path, with no shell.** Each tool (git, pnpm, agent-browser, the browsers) is
  found once, in absolute PATH folders only, and run as an `.exe`, or as the program a `.cmd` names from its own folder;
  a batch file is refused. Nothing is ever run from the current folder, so a program in a repository you cloned is not
  picked up. A signature on a release is checked with the `ssh-keygen` and `false` of Git for Windows' own `usr\bin`,
  never a copy found on the drive's root.
- **Signed updates only.** An installed copy updates itself only to a release tag that is that version's own tag
  object, signed with an SSH key in the `release-signers.txt` the installed copy already holds (checked by
  `git verify-tag`, with no other kind of signature accepted), naming a commit on `main` that comes after its own and
  declares that version. A merge to `main` reaches no installed copy until its release is signed.

## What it does not promise

**The token is the boundary, not the agent's name.** Any program that can read `~/.tabrika/token` can ask for all your
tabs and run JavaScript in any tab it sees, and so read what that page shows. Since 0.10.2 it does so only under a name
the browser profile allowed: a new name, and a name's first ask for every tab, wait for your click on the extension's
own page, in a tab the extension opens itself. A name you allowed is answered at once with no click, so such a program
can use any name you allowed for another agent; Forget a name you no longer use from the Tabrika icon's menu. Keeping
agents apart and away from your tabs is what the `tabrika` command and the MCP server do for agents that use them, not a
wall against a program that holds the token. Give it only to agents you trust with the sites open in your browser. The
command filter guards against a confused or misled agent; it is not a sandbox.

**The sites hold an agent's mistakes, not an agent set on escaping.** The browser's rules stop a request of the
agent's tabs; they are not a sandbox, and these are what they leave:

- _A site name is one site._ A site covers its subdomains, and a few names are shared by strangers (`github.io`,
  `vercel.app`, `co.uk` and the like): Tabrika refuses to ask for such a name whole, so an agent asks the exact site,
  and the list is a short built-in one, not the Public Suffix List. A name's address is not checked beyond that list
  and the address checks below: a name that points to a private address is not caught by its name, and a site that
  redirects elsewhere is held by the sites, not by where it lands.
- _The rules hold the pairing's own tabs._ Your own tabs, other profiles and the extension's own connections get none of
  them, so a kept site open in a tab of yours is not held, and nor is a service worker or shared worker of a kept site,
  which has no tab. The agent's page script can start a tab or a worker itself. A tab a page of the agent's opens may
  send one request before its rules apply; if its first address is outside the sites, Tabrika closes it and ends the
  pairing.
- _Read stops requests, not effects._ A Read site gets only GET, HEAD and OPTIONS requests from the agent's tabs; a
  site that changes something on a GET still changes. Some sites (a mail or chat app, a tracker) read through a POST or
  a socket and need Write.
- _What a page shows, the agent reads._ On a kept site the agent reads the page, and what page script can read there
  (local storage, a cookie not marked `HttpOnly`), and it can use that outside the browser. Chrome may fill a saved
  password on a kept site's page, and the agent's page can read the field after a click: do not keep passwords of
  kept sites in Chrome. A service worker or stored data an agent leaves on a Write site stays after the pairing ends.
- _Other sites still get loads._ A site that is not kept still gets script, style, image, font and media requests from
  the agent's tabs, with no sign-in, but from your network: a site that trusts your network or signs in by it (a client
  certificate, Kerberos, NTLM) still answers. WebRTC, DNS prefetch and preconnect are not held.
- _Local addresses are checked as written._ The addresses of this computer, a private network, a carrier's shared
  space and a link-local one are blocked by how the address is written (`127.0.0.1`, `192.168.x.x`, `100.64.x.x`,
  `localhost`, a name with no dot, `.localhost`, `.local`, `.lan`, `.internal`, `.home.arpa`). The rules read names,
  not the addresses names point to: from a public name that points to a local address (such as one set to
  `127.0.0.1`), the agent's tabs can still load scripts, styles, images, fonts and media, without cookies.
- _Downloads._ The relay asks the browser to deny downloads in the pairing's tabs, but a browser may refuse that to an
  extension. The rules then still block a page or frame a site sends as a file to save (`Content-Disposition:
  attachment`), but a file a kept site sends without that header, a link with `download` on its own address, or a file
  the site's page builds and saves (a `blob:` or `data:` address) can still reach Downloads.
- _Site access._ The rules need Chrome's Site access On all sites for Tabrika; without it the agent waits and your
  Tabrika icon says so. A pairing made before 0.11.0 names no sites and is ended when 0.11.0 starts.

**A click is the only check of a pairing.** Any account on this computer may raise an ask (`tabrika pair`), and a busy answer names no browser; only your click on the extension's own page answers it. The extension's page answers only a trusted click, no agent may open it or a
pairing link, it never shows in a tab an agent owned, attached to or opened (nor in one such a tab opened), and the relay
refuses the browser's WebAuthn methods to every agent. An agent on this Mac that can click for you (macOS automation,
System Events) could still allow a link it asked for, or a new local name. The notification at every Allow is how you see a pairing you did not make; end it from the
Tabrika icon's menu or with `tabrika unpair`.

**A remote link is a secret until its agent connects.** Anyone who reads it first can pose as your browser to the agent
(never as the agent to your browser, which needs the agent's own secret): the agent would then talk to them. Your page
then never shows a number, so nothing of your browser is shared, and an agent uses a remote pairing only once you say
you saw its number. They can also end the pairing before it is confirmed, never serve or confirm it. Send links in a
private message. The meeting point sees when and from where each end connects and how many bytes pass; its page at the
link's address shows for a moment before Tabrika's own replaces it, and a meeting point that served script there could
read the link's code: it would still make two handshakes, and you would see two numbers.

**A command-line agent reaches what you reach.** Through the `tabrika` command an agent may open local `file:` pages
(the extension's "Allow access to file URLs") and upload any file you can read: an agent with a shell on your computer can
read those files anyway. Use the MCP server for an agent that should reach only the web.

**On Windows, an administrator or SYSTEM can read everything.** The folder's list lets Administrators and SYSTEM in:
anyone who can act as one can read the token and use it. Tabrika does not run in
an administrator window, and does not defend against one.

**On Windows, a program that captures loopback traffic can read the token.** The link between an agent and the relay is
plain HTTP on 127.0.0.1, as on the Mac. A packet-capture driver such as Npcap installed without its admin-only option
lets any account on the PC read that traffic, and so the token an agent sends. A remote pairing keeps its own
encryption.

**A company policy can turn Tabrika off.** A policy may block Developer mode or user-level native hosts, or turn the
extension off. The install names the policy it meets; Tabrika does not work around one.

**The extension's id is public.** Its key is in `extension/manifest.json`, so an unpacked extension you load yourself
could take its id and reach the relay's host; load only the Tabrika folder you cloned.

**A first install trusts npm or GitHub.** `npx tabrika install` takes `release-signers.txt` from the npm package
`tabrika` (published from this repository's release job, with npm's trusted publishing), and runs nothing it cloned
until the clone's `main` is a release signed with one of those keys and not older than the package. `git clone` over
HTTPS takes `main` as GitHub serves it, with its `release-signers.txt`. From then on, only signed releases. Compare the
key in that file with this fingerprint:

    SHA256:ZNjPuOFGUH+evwOVmjkzwivhANm1vgQtvS8B6fBdo0Y tabrika-release (ED25519)

(`ssh-keygen -lf <(cut -d' ' -f3,4 ~/.tabrika/release-signers.txt)` prints it; on Windows the file is in
`%LOCALAPPDATA%\Tabrika`, and Git Bash runs the same line.)

**The signing key guards against a tag or a branch pushed outside `main`'s review, not against a maintainer who can
merge to `main`**: the release job that holds the key runs the code on `main`. The repository keeps `main` and the
release tags protected (pull requests with the `check` status, no force-push, no deletion, tags `v*` never moved or
deleted), and the key in an environment only `main` may use.

## Changing the release key

1. Make a new key and add its line to `release-signers.txt`, next to the old one, in a pull request.
2. Release it, signed with the old key: each installed copy takes it, and its setup writes the file with both keys.
3. Give the release environment the new key, then remove the old line in the next release, signed with the new key.

An installed copy that missed step 2 cannot take a release signed only with the new key: it keeps its version until
someone runs `git pull && pnpm run setup` in its folder.
