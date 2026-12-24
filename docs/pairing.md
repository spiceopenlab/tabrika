# Pairing: one browser profile for one agent, on your click

[Back to the README](../README.md)

Pair an agent when it should not get as much as an agent with the relay token:

- **an agent on another computer** (a server, a cloud machine, a colleague's laptop), or
- **an agent on this computer in a sandbox**, which cannot read `~/.tabrika`.

It works like adding a device to a VPN by a link:

1. The agent runs `tabrika pair <its name> --read … --write …` (the sites it needs, below) and sends you the link it
   prints.
2. You open the link in the browser profile the agent may use. Tabrika's own page lists the sites the agent asks for,
   Read or Write each, and for how long. You may keep fewer sites, lower a Write site to Read, or pick another length.
   Nothing happens until you click **Allow**; **Refuse**, or closing the tab, gives it nothing. A link Tabrika cannot
   take says why (`tabrika: my-agent already has a pairing`, tabs of that name still open, the link's meeting point is
   not one you saved, a link that names no sites).
3. From another computer only: before you can click Allow, Tabrika checks who the agent is, by a key each side keeps
   (see Known agents, below). The page says "Waiting for my-agent to connect…" until it has, and shows one of these:
   - **A new agent** ("An agent this profile has never paired with", in the warning colour): the agent prints a
     6-digit code. Type it, give the agent a name of yours (Tabrika offers one from the link), and click Allow, only if
     you asked for this link and the agent showed you that code. Tabrika then remembers the agent's key under your name.
   - **A known agent** ("my-agent, known since 19 Dec"): no code, two clicks. The agent has to ask for that: unless it
     runs with `--skip-known-code` (and trusts this browser), the card says "my-agent is known, but needs its code once
     more" and you type the code once more.
   - **A look-alike** (a new key whose name looks like an agent you know, such as `my-agent-2` or `my_agent` for
     `my-agent`): a red card, "This is not the my-agent you know", with Refuse only, or "This is a different agent" if
     it truly is one. If it is your `my-agent` set up again or moved to a new computer, press Refuse, choose **Forget
     my-agent** in the Tabrika icon's menu, and ask it for a new link.
   - **An older Tabrika** ("my-agent did not show who it is. It may be an older Tabrika"): type the code it shows;
     nothing is remembered. If its name looks like an agent you know, the card is red instead and says to update it.

   Cancel or Refuse ends it. A wrong code three times, a signature that fails ("This link's agent failed its check"),
   or an agent that does not connect in a minute ("my-agent never connected") ends it with nothing paired, and the
   agent asks for a new link. Allow turns on a moment after it can be used, never at once.
4. The agent works in that profile, in its own background tabs, until the time runs out or you end it.

What a pairing gives the agent:

- **Only the sites it named, in its own tabs.** In that profile it can do on those sites what you can, with your
  sign-ins, and what it does shows as yours. It reaches no other site (see Site limits, below), and never sees your
  tabs, a `file:` page or a file of your computer.
- **On those sites, what an agent on your computer does (0.14.0).** Local or remote, it gets the relay's whole list
  there: network mocks and rewrites, extra headers, PDFs as streams, downloads (into your downloads folder, their bytes
  to the agent from 0.15.0), uploads of files it sends (`tabrika upload`, 0.15.0) and WebMCP. Its limit is what you
  allow: its sites, Read or Write each, and a Write site's first change. From 0.16.0 it reads its sites' cookies, and
  changes cookies and site storage on a Write site once you allowed its first change. From 0.17.0 it works in the frames
  and workers of its sites too: a frame whose own address is on one of its sites, its service worker off, and a
  dedicated worker of its pages from one of its sites, never another site's frame or worker nor a service or shared
  worker. From 0.18.0 it reads the full value of a Write site's own sign-in cookies once you allowed its first change
  (everywhere else that value stays hidden), copies and pastes in its tabs, and sets its sites' permissions (location,
  notifications, camera, microphone and clipboard), undone when the pairing ends. A trace is refused to it, as one
  records your other tabs.
- **Kept off addresses that name your own network, but the ones you keep on the card (0.18.0).** It may not open an
  address that names this computer, a private network or a link-local one, unless the agent asked for it and you kept
  it: `localhost`, a name with no dot (`router`), `.local`, `.lan`, `.internal` and `.home.arpa` names, `127.0.0.1`,
  `10.x.x.x`, `172.16.x.x` to `172.31.x.x`, `192.168.x.x`, `100.64.x.x` to `100.127.x.x`, `169.254.x.x` and their IPv6
  kin. Tabrika's own port opens to no pairing. This is a guard on the addresses the agent names, not a sandbox: a public
  name that resolves to a local address, or a site that redirects to one, is not caught.
- **For a set time.** 1 hour by default; the agent can ask for another length with `--for` (from 1 minute to 7 days),
  and you can pick another on the page. The time counts from your Allow.
- **Seen and ended by you.** Your computer shows a notification at every Allow and every end. End it from the Tabrika icon's
  menu (right click, End), with `tabrika unpair <name>`, or with `tabrika uninstall`; its tabs close when it ends.
  `tabrika pairings` lists them.

The link works once, for 10 minutes, and only in a tab of yours (never in an agent's).

From 0.13.0 a pairing link of a meeting point you saved opens Tabrika's own page before the meeting point's page loads: the
tab's address is swapped before the page comes, so the meeting point's script never runs. Its server may still see the
request for the link.

In a browser without Tabrika, such as your phone's, the link opens the meeting point's own page, the same for every link
and with no script. From 0.22.0 it has one button, **Allow from this device**, for a phone or a browser you added
([meeting-point.md](meeting-point.md)). Your browser carries along the part of the link that says who asks for what; no
server is sent it. Pressed in a browser that has Tabrika, because the page was open before Tabrika started, the button
opens Tabrika's own page.

## Site limits

From 0.11.0 a pairing names its sites, and the browser holds the agent to them.

**What the agent names.** Each site is Read (`--read`) or Write (`--write`); both take a comma list and may be given
more than once. A site covers its subdomains (`crm.example.com` covers `app.crm.example.com`, never
`notcrm.example.com`). From 0.18.0 a site can be on this computer or a private network: an IP address (an IPv6 one in
brackets, quoted for the shell: `'[fd00::1]'`), `localhost`, a name with no dot (`nas`), or a name under `.local`,
`.lan`, `.internal` or `.home.arpa`. An IP address and a name with no dot are that one address alone, and the port
counts for nothing. Give at least 1 and at most 20 sites, and only the ones the task needs: a site under another asked
site, a whole local suffix (`lan`), a `*`, and the shared names under which strangers hold sites (`com`, `github.io`,
`vercel.app`, `co.uk` and the like: ask the exact site, such as `app.github.io`) are refused, exit 2, each with the
reason. A pasted web address is cut to its host and the command says so
(`tabrika: took crm.example.com from https://crm.example.com/x`). `--for` is a length from 1 minute to 7 days, 1 hour
when it is not given. With no site, `tabrika pair` exits 2:
`tabrika: name the sites my-agent needs: --read <site> or --write <site>`. There is no every-site ask.

**What you can change on the Allow page.** Each site has one choice: **Off**, **Read**, or **Change** where the agent
asked for Write (what the page calls Change is Write everywhere below). You can also pick another length (15 minutes, 1
hour, 8 hours, 1 day, 7 days, and the agent's own); the page sums up what you changed, and says beside Allow what that
click gives. You cannot add a site or raise Read to Change: Allow gives the agent the same or less than it asked, and
Tabrika refuses an answer that gives more. Allow stays off while every site is Off.

**What the browser enforces.** The rules hold in the agent's own tabs, never in yours, and are set before the agent can
use a tab:

- A tab loads pages, and sends requests, to its sites only. Any other site gets nothing from it but scripts, styles,
  images, fonts and media, with no sign-in (no cookie, no `Authorization` header, no `Set-Cookie` kept). A page of the
  agent's that goes to another site shows Chrome's blocked page.
- A Read site gets only GET, HEAD and OPTIONS requests from the agent's tabs, and no live socket: forms and saves are
  blocked. This is a rule on the browser's requests, not a promise that nothing changes on the site: a site that
  changes something on a GET still does. A Write site also gets forms and saves, but not at first: see The first
  change on a Write site, below.
- The agent reads the cookies the browser sends to its sites (a kept site's, its subdomains', and those of a parent
  domain the site sits under, such as `.example.com`). The value of a sign-in (`HttpOnly`) cookie stays hidden, but for
  a Write site's own cookies once you allowed its first change there (0.18.0). The cookie and `Authorization` headers
  are taken out of the network events it hears, and it cannot read a response from a site that is not one of its sites,
  nor hear one of its requests paused (the relay lets those go on). On a Read site, and on a Write site before you
  allowed its first change, a request it intercepts keeps its method (GET, HEAD or OPTIONS), with no body and no
  method-override header; it never sends one to another host.
- It changes cookies, local storage and site data only on a Write site once you allowed its first change, or on one of
  its subdomains, never another site's or a parent domain's (0.16.0); it never clears every site's cache. A pairing
  made before 0.16.0 keeps its old rules, cookies and site data refused, until it ends.
- Its copy, cut and paste keys work in a tab on its sites (0.18.0): a paste gives it what you last copied, a copy
  replaces it. It sets its own sites' permissions, never one you set to Allow or Block yourself, and never another
  site's; a permission it sets holds in your own tabs on that site too, until the pairing ends. A pairing made before
  0.18.0 gets neither, nor a sign-in cookie's value, until it ends.
- An address of this computer or your own network opens only when it is one of its sites, on every port but Tabrika's
  own (0.18.0).
- Its downloads land in your downloads folder, as yours do. It hears of the ones its own tabs started, never another
  pairing's, and not where they were saved; from 0.15.0 `tabrika download` takes their bytes through the relay.
- It uploads only files it sent (0.15.0): it names its own files, `tabrika upload` sends them to the relay, which keeps
  them in the pairing's own folder on your computer until the pairing ends, under its caps (100 MB a file, 500 MB and
  100 files a pairing, 1 GB left free), and the browser gets those saved copies in place of the agent's paths. A path to
  any other file of your computer is refused.
- Addresses that name this computer, a private network or a link-local one (`localhost`, `192.168.x.x` and the rest)
  are blocked for the agent's tabs, whatever the site asks them to load.
- A tab a page of the agent's opens is a pairing tab too; if its first address is not one of the sites, it is closed
  and the pairing ends.
- Tabrika needs Chrome's **Site access: On all sites** (Chrome's extension settings, Tabrika). While it lacks it, the
  agent is answered `tabrika: the browser is not holding the pairing's sites yet` and the Tabrika icon's menu says what
  is missing.

**The first change on a Write site.** From 0.13.0 a Write site starts at Read, so an agent cannot save, edit or delete
there until you have seen its first try:

- The first time the agent tries to change something on that site (a form, a save, a delete), the change is blocked and
  your computer shows a notification: "my-agent wants to change things on crm.example.com (save, edit, delete). Until
  now it could only look." Click it to open the ask in a new tab. Tabrika never opens it by itself, and never in one of
  your own tabs.
- **Allow changes** lets that site write for the rest of the pairing, and the agent is told, so it can do the change
  again (the blocked try is not repeated for it).
- **Keep it read-only**, or **no answer in 5 minutes**, keeps the site at Read, and the agent is told which. After no
  answer, a later try may ask you again, but never sooner than 10 minutes after the ask; after **Keep it read-only**, the
  site stays at Read for the rest of the pairing.
- **From your phone (0.23.0):** an agent you allowed on a phone or another browser asks there too, on that device's page
  ([meeting-point.md](meeting-point.md)), and from 0.24.0 the device can tell you with that page closed. The first answer counts, wherever you give it.
- **To answer it in advance (0.19.0)**, tick **Skip the second question at its first change on (the site)**, under that
  site on the Allow page. It is off at first, one per site set to Change, and Allow then counts for that site's first
  change too: the agent can save, edit and delete there, and read the site's sign-in cookies, from the start, with no
  notification. Leave it off for a site where you want to see the agent's first try. If your browser or Tabrika's
  extension restarts just as you click Allow, the tick may be lost: you are then asked at the first change, as without
  it.
- Each Write site asks for itself. A site kept as Read never asks. Sends, posts and deletes still wait for a yes in the
  agent's own thread, which is the agent's rule, not the browser's.
- It watches the requests the Read rules block, so a change a site makes on a GET is not caught (Read, above).

**Touch ID or Windows Hello at Allow (optional).** From 0.13.1 your computer can confirm each Allow with its own check.
Right-click the Tabrika icon and tick **Ask Touch ID or Windows Hello at Allow**. It is off until you tick it, and shows
on a Mac or a Windows PC that can ask (Touch ID or your login password; Windows Hello), never on Linux. Ticking it asks
your computer once: it turns on only if you pass, and otherwise stays off and a notification says why.

- With it on, an Allow on a pairing page or on an agent's first change records nothing until your computer asks "Allow
  my-agent in Google Chrome (someone@example.com) until 10:45?" and you pass its check. When you ticked a site to skip
  its second question, that one check covers it, and the prompt names it.
- A no, or no answer in 60 seconds, pairs nothing: the page says "Not confirmed" and the agent asks again with a new
  link. For a first change, the site stays at Read.
- If your computer cannot ask right now, the page says so and waits: untick the item to go on without it.
- Unticking it asks your computer first, while it can ask. SECURITY.md says what the check proves and what it does not.
- Adding a phone or another browser to a hub (0.21.0) always asks your computer, ticked or not. A computer that cannot
  ask, as on Linux, adds none.
- If the check ever refuses everything, delete the file `os-check` in Tabrika's folder (`~/.tabrika/os-check`, or
  `%LOCALAPPDATA%\Tabrika\os-check` on Windows): that turns it off.

**How it ends.** At the end of its time; when you click **End** in the Tabrika icon's menu (right click), which names
each pairing with its sites, its end and the tabs it closes; with `tabrika unpair <name>`; or when a tab it opened
leaves its sites. Its tabs close first, then its rules go. The agent's next command says `tabrika: my-agent's pairing
ended (<why>): ask the person again`, and it asks with a new link. If you take Site access away from Tabrika, the
agent's tabs close and it waits until you give it back. An agent that already holds a pairing cannot ask for a second
one under its name: `tabrika: my-agent already has a pairing: ask the person to end it (right-click the Tabrika icon,
End), then ask again`.

**What the agent reads.** `tabrika pair` prints what you kept and until when, in its own computer's time zone, and
`tabrika status` (with the token file) prints it again:

```
Allowed until 2026-12-18 10:45 +04:00: crm.example.com (read), mail.example.com (write)
```

**Older pairings.** A pairing made before 0.11.0 names no sites, and ends when 0.11.0 starts, with the usual
notification. A link from an older Tabrika (0.10 or before) that names no sites pairs nothing: the page says "This
link does not say which sites the agent needs".

[SECURITY.md](../SECURITY.md) says what these rules do not hold.

## An agent on this computer

```sh
tabrika pair my-agent --read example.com --write mail.example.com --for 2h --token-file ~/my-agent/tabrika.json   # prints http://127.0.0.1:<port>/pair/...
tabrika --token-file ~/my-agent/tabrika.json open https://mail.example.com
```

The variable `TABRIKA_TOKEN_FILE`, set to that path, does the same for every command. In PowerShell write `tabrika.cmd`, and
`"$HOME/my-agent/tabrika.json"` for the path.

`--expect <browser>` ends the pairing at once when it is allowed in another browser than the one named.

## An agent on another computer

Both computers need Tabrika 0.11.0 or later: a remote link names its sites, and an older Tabrika there reads none, so
it pairs nothing (`tabrika: the browser could not open this link as sent (changed, or a Tabrika older than 0.11.0
there)`; `tabrika update` brings it level). Both should have 0.12.0, which adds known agents (below): with one side
older, the pairing still works, but the browser shows the "older" card or the agent prints
`tabrika: this pairing is not bound to a key` (that older check is weaker; `--require-keys` refuses it, below). A 0.12 relay also refuses a remote link opened in an extension older than 0.12.0; on
one computer they update together, so this lasts only until the extension reloads itself. The two ends meet through a **meeting point**, a small service on the
internet that passes encrypted bytes between them and cannot read them. Tabrika has no meeting point of its own: you
deploy yours once ([a meeting point of your own](meeting-point.md)), and tell the agent its address. On the agent's computer:

```sh
tabrika pair my-agent --remote tabrika.example.com --read example.com --write mail.example.com --for 2h --token-file ~/my-agent/tabrika.json   # prints https://tabrika.example.com/pair/...
tabrika --token-file ~/my-agent/tabrika.json open https://mail.example.com
```

`--require-keys` makes the agent refuse a browser whose Tabrika is older than 0.12.0, which cannot prove its key
(`tabrika: the browser's Tabrika is older than 0.12.0 and cannot prove its key; ask the person to update it, or pair
without --require-keys`). Without it, a 0.12 agent still pairs with an older browser, with no key proof and with the
weaker number check of 0.11.0, which a party in the middle that holds the link could match (see SECURITY.md).
`TABRIKA_MEETING_POINT=tabrika.example.com` gives `--remote` its address when none follows it. Send the link in a
private message, never a shared channel: someone who reads it first could answer it in your place. The code you type at
first contact is what catches that, and the agent trusts a browser only when you say you typed it (below). The link carries the sites, and an edited list never pairs. On the agent's computer, `tabrika tunnel` runs by itself while the agent works and needs nothing
but the token file.

`tabrika pair --remote` waits up to 22 minutes in all. An agent starts it in the background and follows it with
`tabrika pair next --token-file <path>`, which waits up to 90 seconds, says the next step in plain words (the link to
send, the code to tell you, what to ask you, ready, or why it ended) and gives the command that comes after it;
`--after <step>` waits for the step after that one, and `--json` gives one object. It exits 0 for a step, 3 for an end
and 7 for "nothing yet: run the same command again". The steps are in `<token file>.steps` (mode 600), which holds the
link and the code only while each is needed. When the pairing command was killed, `pair next` says so after 30 seconds
without news and takes the link or the code out of the file. The agent ends its turn with the link, then with the code, in its
message to you: what it writes between two commands may not reach you. `<token file>.check` holds the code as before. A Refuse reaches it at once (`tabrika: the person refused`, exit 3); stopped by
SIGTERM, SIGINT or SIGHUP, it ends the link at the meeting point before it exits.

## Known agents

Each agent and each browser profile makes a key of its own, on its own computer, with no account or organisation
behind it. The agent's is `agent.key` in Tabrika's folder, made on first use (mode 600; on Windows an access list for you
alone), or the file `--key <file>` names, or a program that holds it and signs for it, `--key-signer <socket>` (macOS
and Linux; on Windows use `--key`). The browser's lives in the extension, in a form no page, agent or script can read out,
and from 0.20.0 there is one for each hub, so an agent that comes through another hub shows its code there once more.
`tabrika key` prints the agent's key fingerprint, never the key.

- **First contact.** The agent proves its key, the browser proves its own, and both show the same 6-digit code, made so
  that neither side can pick it. You type it in the browser. Allow then saves the agent's key under the name you gave,
  and the agent keeps the browser's key in `known-browsers.json` beside its key, as not yet trusted.
- **Later pairings.** The card says the saved name and since when. The browser asks for no code only when the agent
  trusts this browser too, and the agent says so only when it runs with `--skip-known-code`; without it, the code is
  typed every time. The agent trusts a browser only on your word: once you tell it you typed the code, it runs
  `tabrika pair typed --token-file <path>`, which trusts the browser of that pairing alone (`tabrika keys trust
  <fingerprint>` does the same by hand). Pass `--skip-known-code` only for an
  agent you set up to skip the code.
- **A pairing is bound to the key that made it.** The token file records which key (`keyRef`), and every connection must
  prove it, so a copy of the token file on another computer connects nothing; you are notified once ("Someone tried to
  use my-agent's access from another computer. It was refused.") the first time that happens.
- **Forget.** Right click the Tabrika icon and choose **Forget my-agent (ends its access now)**: its pairing ends, its
  tabs close, and a card still open for it can pair nothing. It can pair again only as a new agent, with a code.

What the agent prints, new with 0.12.0:

| It says                                                                                                    | It means                                                                                      |
| ---------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------- |
| `tabrika: a browser this agent has not paired with: use it only once the person says …`                    | A browser key it has not met: after you say you typed the code, run `tabrika pair typed`      |
| `tabrika: the browser knows my-agent's key and my-agent trusts it: the person clicks Allow, with no code.` | A known pair with `--skip-known-code`: two clicks                                             |
| `tabrika: this pairing is not bound to a key`                                                              | The browser's Tabrika is older than 0.12.0: the older, weaker number check, no key            |
| `tabrika: the browser's Tabrika is older than 0.12.0 and cannot prove its key; …`                          | Only with `--require-keys`: nothing is paired; update the browser, or pair without the option |
| `tabrika: <file> can be read by others: chmod 600 it`                                                      | The key file is open to others: fix its mode (on Windows, its access list)                    |
| `tabrika: <socket> can be reached by others`                                                               | The signer's socket must be mode 600 in a folder of mode 700 that you own                     |
| `tabrika: the key signer's signature does not verify`                                                      | The signer signed something else than asked: nothing is paired                                |
| `tabrika: the key signer gave another key than this pairing's`                                             | A later connection met another key than the pairing's: refused                                |
| `tabrika: this pairing is bound to the key it was made with, and this connection did not prove it`         | The token file is used without its key: refused                                               |
| `tabrika: this agent trusts that browser now`                                                              | `tabrika keys trust` took                                                                     |
