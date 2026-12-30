# Security

Tabrika lets agents drive a browser you are signed in to, so a flaw in it can reach your accounts. Please report one
privately: open a draft advisory under the repository's **Security** tab, **Report a vulnerability**. Do not open a
public issue for it.

## What Tabrika promises

- **Only this computer.** The relay listens on 127.0.0.1 and answers only a client that holds the token in
  `~/.tabrika/token` (`%LOCALAPPDATA%\Tabrika\token` on Windows), readable by you alone. The extension talks to the
  relay only through Chrome's native messaging, which starts the host that setup registered for the extension's own id: the
  folder copy's, which its key gives, and, once a release names one in `store/id.txt`, that of the copy in the browser's
  store (0.29.0). While that file is empty, as it is now, the folder copy alone may start it; setup stops when it holds
  anything but one id.
- **Your tabs stay yours, by default.** The `tabrika` command and the MCP server give each agent only the tabs it
  opened, unless you start it with `TABRIKA_TABS=all`; it never brings the browser to the front, moves or closes your
  windows, or changes where files are saved.
- **A short list of browser commands.** The relay runs only the Chrome DevTools Protocol methods its agents need
  (`src/relay/policy.ts`) and refuses every other by name. Turning off the certificate checks is refused to every agent,
  and changing a site's permissions to every one but a paired agent on its own sites (0.18.0, below). From 0.16.0 an
  agent reads and changes cookies and site data; the value of a sign-in (`HttpOnly`) cookie is emptied and marked
  withheld for every agent but a paired one on a Write site it may change (0.18.0, below). Cookie headers are taken out
  of the network events and headers an agent sees or sets, and an agent's name is never one an object already answers
  to.
- **A paired agent gets the sites you kept, by your click.** An agent paired by a link holds no relay token: its token
  works only for its agent name, in the profile where you clicked Allow on the extension's own page, on its own tabs and
  on the sites you kept (no `file:` page, so it cannot read this computer's token through the browser, and no file of
  this computer in a form but the ones it sent itself), until it lapses or you end it, and your computer shows a
  notification at every Allow and every end.
- **A pairing names its sites (0.11.0).** The agent asks for sites, each Read or Write, and a length of at most 7 days;
  you may keep fewer sites, lower Write to Read (the page's words are Change and Read, from 0.19.0), or pick another
  length, never more than it asked. A link that names no
  sites pairs nothing. The browser holds the rules, not the agent: while the pairing lives, the agent's tabs (and only
  those: not yours, not another profile's) cannot open or send a request to a site that was not kept, a Read site gets
  only GET, HEAD and OPTIONS requests and no live socket from them, other sites give them only scripts, styles, images,
  fonts and media with no cookie or `Authorization` header and no `Set-Cookie` kept, and addresses of this computer, a
  private network or a link-local one, and names only a local network answers to, are blocked unless you kept that very
  address on the card (0.18.0, below). Each rule is set before the agent may use a tab, and is dropped only after the
  pairing's tabs close. A pairing ends at its time, when you click End, with `tabrika unpair`, or when a tab it opened
  starts outside its sites.
- **On its sites, a paired agent does what an agent on this computer does (0.14.0).** Local or remote, it runs the
  relay's whole list there: network rules and mocks (the Fetch domain), extra headers, PDFs as streams, downloads into
  your downloads folder, and WebMCP. Its limit is your card: the sites you kept, each Read or Write, and a Write site's
  first change, which waits for your Allow. A tab that leaves its sites takes nothing but a way out. The relay still
  refuses it response bodies and paused requests of other sites, and a trace, which taken from a tab records your other
  tabs; the cookie and `Authorization` headers are taken out of the network events it hears.
- **A paired agent reaches the frames and workers of its sites, never another site's (0.17.0).** The relay asks the
  browser itself to attach each frame and worker of the agent's tabs, held before its first line runs, and the agent's
  own ask is answered without reaching the browser. An iframe whose own address is on a kept site has its service worker
  turned off, then runs, and only then does the agent get its session; a dedicated worker of a kept page whose own
  address is on a kept site (for a `blob:` worker, the origin the blob names, so that another site's frame in the page
  cannot hand one over) runs and the agent gets it. Any other one (another site's frame or worker, a frame on
  `about:blank` or with no address yet, a service worker or a shared worker) runs as the page wants, is detached, and
  the agent never hears of it; so does one the browser did not ready within 5 seconds, which is let run then (it may
  also wait for the frame it was attached through, and for the relay's own command limit to let it run), and one the
  browser did not let run, which is detached. Its address is read again just before it is shown, so a frame that went
  off the sites while held is never shown, and one that goes off them later is taken from the agent at once. A frame's
  commands are checked against its own address, as a tab's against the tab's, and its paused requests of other sites are
  let go on unseen; while another agent intercepts a frame's requests, the paired agent may not turn Fetch on there, nor
  off for it. An agent with the relay token on the same tab keeps the frames and workers it asked for, and those the
  relay does not keep that it asked to hold wait for it, or run once it leaves; those the relay keeps run even then,
  though that agent hears of them as waiting, as the browser told it. Once no paired agent is on the tab, the tab gets
  back that agent's own auto-attach, or none, and a frame that still arrives held is let run, so the page never freezes.
- **A paired agent's files cross through the relay, each pairing's apart (0.15.0).** Local or remote, it uploads only
  files it sent: the agent names its own files, and `tabrika upload` sends each one to the relay, which writes it on
  this computer in the pairing's own folder, `uploads/<pairing>/` in Tabrika's folder (mode 700, each file new with
  mode 600), noted by the path it was sent from. In the pairing's `DOM.setFileInputFiles` the relay puts the saved copy
  in place of each path it noted; any other path must be, with every symlink followed, a file in that folder, or the
  whole command is refused. The browser gets saved copies alone, each as the relay checked it, never a path of this
  computer the agent named. The relay keeps the paths files were sent from while it runs (an absolute path of either
  system, at most 1024 characters, with no control character or shared folder's form), forgets them when the pairing
  ends, and after a restart the agent sends again. The relay counts the bytes as they arrive, never trusting the length
  a request claims, and refuses a name with `/`, `\`, `:`, `..` or a control character, one ending in a dot or a space,
  one of Windows' device names, and one over 200 characters. Caps: 100 MB a file, 500 MB and 100 files a pairing, and
  1 GB always left free on the disk; a file that passes one, stops for 60 seconds, arrives slower than 64 KB a second,
  breaks off or outlives its pairing is deleted. The folder goes when the pairing ends, and at the relay's start for a
  pairing that no longer exists. A download's bytes reach the agent from the relay (`tabrika download`), only for a
  download its own pairing's tab started, only from a regular file with one name, never through a symlink, and once:
  after a fetch that sent every byte, never again. A pairing takes at most 4 at a time, a fetch the agent stops reading
  for 60 seconds is cut, and every fetch and upload in flight is cut when the pairing ends. An agent with the relay
  token may take its own downloads the same way, and sends no upload (it uploads its own files). Another pairing's
  connection gets neither.
- **A paired agent's cookies and site data stay on its sites (0.16.0).** It reads the cookies the browser sends to one
  of its sites: a kept site's and its subdomains', and a domain cookie of a parent the kept site sits under (a
  `.example.com` cookie is sent to `crm.example.com`), never another site's; a sign-in (`HttpOnly`) cookie's value
  follows the rule of 0.18.0, below. It changes cookies, local storage and site data only on a Write site whose first
  change you allowed, or on one of its subdomains, never on a parent domain or another site: a cookie it sets names its
  domain or address and one it deletes its exact domain, a partitioned cookie is read or changed only in its sites' own
  partitions, a clear of every cookie deletes only those it may change, a clear by origin leaves cookies out, a storage
  key partitioned under another site is refused, and it never clears every site's cache. The certificate checks stay
  closed to it. A pairing made before 0.16.0 keeps its old rules, cookies and site data refused, until it ends.
- **On a Write site you allowed, a paired agent gets the sign-in itself (0.18.0).** Once you allowed its first change on
  a Write site, the agent reads the full value of that site's own sign-in (`HttpOnly`) cookies, its subdomains'
  included. The value stays withheld on a Read site, before the first change's Allow, for a parent domain's cookie
  (`.example.com` for `crm.example.com`), and for an agent with the relay token. The network events still lose their
  cookie headers for every agent. Only a paired agent's lose `Authorization` and `Proxy-Authorization` too: an agent with
  the relay token gets those. No agent's lose another header that signs in (an API key), nor what a request sends, the
  password of a sign-in form included. A sign-in cookie works away from this browser: see what that leaves, below.
- **A paired agent copies and pastes, and sets its sites' permissions (0.18.0).** On its sites, Read or Write alike: in
  a tab there it uses the copy, cut and paste keys, and so reads and replaces your clipboard. It sets whether they may
  use your location, notifications, camera, microphone and clipboard, and no other permission: an address off its sites
  is refused by name. The extension reads the browser's setting first. Where you chose Allow or Block yourself, it
  changes nothing and tells the agent so. Each setting is for one exact address with its port, a site's own or one the
  agent has open there, never for every subdomain under it, and never where another site embeds it. Whatever it set is
  kept with the pairing and undone when the pairing ends, is removed or is lost, or when the extension starts and no
  longer finds it; an undo the browser did not take is tried again every minute.
- **Older pairings keep the rules you allowed (0.18.0).** Each pairing records the Tabrika version it was asked under.
  One asked before 0.18.0 gets no sign-in cookie's value, no copy or paste key and no site permission until it ends; a
  new pairing gets them. One that kept a local name such as `nas.lan`, which never opened then, ends at the update.
- **A local address opens only when you keep it on the card, and Tabrika's own port never does (0.18.0).** An agent may
  ask for an IP address, `localhost`, a name with no dot (`nas`) or a name under `.local`, `.lan`, `.internal` or
  `.home.arpa`; the card says it is on this computer or your own network. An IP address and a name with no dot are held
  exactly, so `192.168.1.10` never opens `192.168.1.11`, and a whole suffix such as `lan` is refused. Every port of a
  kept host opens but the relay's own, which the browser blocks in every pairing's tabs on every host, and the relay
  refuses by name. A worker the tabs' rules do not hold (below) could still send a request there, as any page you open
  can: the relay refuses one that carries a page's origin, and opens nothing to one without its token.
- **A remote pairing is end to end.** An agent on another computer reaches the relay through a meeting point
  (broker/), which passes TLS records it cannot read. Tabrika names none of its own: you deploy yours on your own
  Cloudflare account and save its address (`tabrika meeting-point`), or several from 0.20.0, and your browsers take
  remote links on the addresses you saved only. Inside it: TLS 1.2 with a pre-shared key, the
  link's code for the first connection and then a key K both ends derive from it. Before you can click Allow, each end
  proves a key of its own over that connection (below), and you type the 6-digit code the agent shows at first contact;
  the relay serves the agent nothing until you click Allow. The link's name, length and sites are bound into the first
  key, so an edited link never pairs.
- **MCP agents stay on the web.** The MCP server's agents open web addresses only (never `file:`), put no file of the
  computer in a form, run only page actions and reads with the flags each command needs, and never your tabs, whatever
  your environment says. The relay holds them to the first two as well (a paired agent is held to its sites instead).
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
- **On Windows, commands run by absolute path, with no shell.** Each tool (git, agent-browser, the browsers) is
  found once, in absolute PATH folders only, and run as an `.exe`, or as the program a `.cmd` names from its own folder;
  a batch file is refused. Nothing is ever run from the current folder, so a program in a repository you cloned is not
  picked up. A signature on a release is checked with Windows' own `ssh-keygen` (`System32\OpenSSH`, 8.2 or
  later), which Microsoft signs, else with the one of Git for Windows' own `usr\bin`, never a copy found on the drive's
  root. Any other kind of signature goes to a program that says no (`false`, of that `usr\bin`). When Windows blocks
  either program, or it is gone, no signature passes.
- **Its own pnpm.** Tabrika installs its packages, on the first install and at each update, with its own copy of pnpm,
  at one exact version, run by Node. An update runs a copy of it that it makes in Tabrika's folder, and checks that the
  copy runs; when the packages hold none whole at that version (an install that stopped half way), a copy an earlier
  update kept there, of any version. It takes the one on your PATH only when there is neither, as in a folder an older
  version installed, and only one that answers. Tabrika tells every pnpm it runs, its own and that one, not to fetch
  another version of itself to run instead (pnpm 10's manage-package-manager-versions, under its `npm_config_` and
  `pnpm_config_` names, and pnpm 11's pm-on-fail); a pnpm that reads neither, such as a Corepack shim, still may. Setup,
  after the packages are in, runs no pnpm: it runs Node, TypeScript's own compiler, a program Microsoft signs, taken
  from the code folder's packages alone (never from a folder above it), and the system tools it always ran (`launchctl`
  on a Mac; `reg` and PowerShell on Windows).
- **Tabrika's own driver is one more process per agent, and asks the browser for nothing new (0.25.0).** Where Windows
  blocks agent-browser, or with `TABRIKA_DRIVER=own`, an agent's commands run in a host process of Tabrika's, one per
  agent (`node src/driver/host.ts <agent>`), that keeps its connection to the relay between commands, as
  agent-browser's own does. It listens on 127.0.0.1 only, at a port of its own the system picks, and runs a command
  only for a call that carries its token: 32 random bytes in `agents/<agent>.driver.json` in Tabrika's folder, mode 600
  (on Windows, the access list of you and SYSTEM); a file another account may read is never trusted. The `tabrika`
  command reads what it is given on stdin first, then, on one connection, has the host prove it holds the token with
  an HMAC of a fresh nonce under a label of its own, and only then sends the token, with the call, on that same
  connection: should the host close it in between, the call fails and no other connection is opened, so a program that
  took the port gets nothing. The host checks the token in constant time. A host that loses its connection to the
  relay gives up its file at once, so no later command reaches it. It answers no web page: a call with an `Origin` header, or for another host name (DNS rebinding), is
  refused. It reaches the relay as agent-browser does, and the relay's headers, its token among them, are in the
  host's environment alone, never in its arguments or a file, and nothing it starts inherits them. It sends only
  methods `src/relay/policy.ts` already allows, and adds none to it (a test checks every method of its list, and every
  one the tests' Chrome received); the relay judges each again. The point a click lands on, and the check that no other
  element covers it there, are read in a JavaScript world of the driver's own in the page, which the page's scripts
  cannot reach, so a page that rewrites the functions they are read with changes neither. Since 0.26.0 so are the
  elements of a snapshot, those a selector or `find` names, and what is read of each (up to 0.25.1 a page could have a
  snapshot show a button that was not there); the scripts an agent runs itself (`eval`, `wait --fn`) stay in the page's
  world. The page's content is still the page's, which may move or cover an element after the check. The pages `read
  <url>` fetches, the text `clipboard write` puts there, and what `state`, `a11y` and `vitals` read go through that world
  too, so the page the tab shows learns nothing of them. `read <url>` follows no redirect from a public site to an
  address of this computer or its network. What an agent sets for its pages (routes, offline, a recording) is never set on
  a tab of the person's own; what a command run in such a tab sets there is taken back as the agent leaves it. A dialog
  there is the person's: the driver answers one only at a `dialog` command run in that tab (up to 0.25.1 it answered the
  tab's alerts, and its "leave this page?", once the agent had looked at the tab). Two things outlast it: a place given with `set geo` ends only once no agent
  is in that tab, and a page that got a click or a key takes itself for the one with the focus until the person opens
  the tab and leaves it, as the browser has no way to take that back. A password, or a header that signs in, is for one site. It goes with what the agent opens there and with what
  a document of that site asks of it, as the browser says whose document asks: never with a request of another site's
  page, nor past a redirect to another site; and the browser is never given the password, which it would keep for the
  person's tabs. A saved state, a trace, a profile and a HAR are new files the person alone can read, put in place of
  what was at the path, a link included. A saved state holds the sign-in it was asked for: whoever has the file has that sign-in. Its files, that one and the labels of its tabs, are in Tabrika's folder, never in the code
  folder; a paired agent's sit beside its token file, in the `.tabrika-<agent>` folder next to it. A command
  reads only the caller's own `AGENT_BROWSER_DEFAULT_TIMEOUT` and screenshot settings, sent with each call by name; the
  default folder of screenshots and the pictures in it are yours alone (700 and 600). It ends at `tabrika done`, when the relay closes its connection, after
  30 minutes with no command (2 hours while it records), a minute after its last command while it holds no connection to the relay, once its file
  is gone or names another host, and when a `tabrika` of another version, or for another connection, replaces it.
- **Signed updates only.** An installed copy updates itself only to a release tag that is that version's own tag
  object, signed with an SSH key in the `release-signers.txt` the installed copy already holds (checked by
  `git verify-tag`, with no other kind of signature accepted), naming a commit on `main` that comes after its own and
  declares that version. A merge to `main` reaches no installed copy until its release is signed. The
  `tabrika` command looks for one while an agent uses it, and on Windows the relay too, at most every 6 hours for both
  together; either starts the same update, with the same checks and the same switch.
  An update that did not finish is finished with the code already there, which was checked before it moved.

## What it does not promise

**The token is the boundary, not the agent's name, its tool or its folder.** Any program that can read
`~/.tabrika/token` can ask for all your tabs and run JavaScript in any tab it sees, and so read what that page shows.
**After a new install it uses the browser with no click of yours, in tabs of its own (0.31.0) and in the ones you opened
(0.32.0):** This computer is on (below). With **Tabs you opened** switched off, those wait for your click on the
extension's own page, in a tab the extension opens itself, at each name's first ask for them (0.10.2). With This computer
off, so do a tool in a new folder (0.28.0) and a new name.
**The tool and the folder, like the name, are what the program says of itself, and are not proven.** What you allowed is
answered at once with no click, so such a program can say it is Claude Code in a folder you allowed, or use a name you
allowed for another agent; a tool and a folder are easier to guess than a name. While This computer is on, it needs to
say nothing. Forget what you no longer use, on Tabrika's page or in its icon's menu. Keeping agents apart and away from
your tabs is what the `tabrika` command and the MCP server do for agents that use them, not a wall against a program
that holds the token. Give it only to agents you trust with the sites open in your browser. The command filter guards
against a confused or misled agent; it is not a sandbox.

**What one Allow covers on this computer (0.28.0).** Allow on "Claude Code wants to use your browser, in my-app" lets in
every session of that tool in that folder until you forget it: later ones, helper agents and its MCP server too, which
you may not see start. It covers no other tool, no other folder, and never your own tabs. It counts while This computer
is off: while it is on (below), the only asks left of those here are by an agent you stopped, and for your own tabs while
**Tabs you opened** is off.

- _The tool_ is Claude Code or Codex, told by a variable each sets in the shells it runs, or, for `tabrika mcp`, by the name
  its client gives. Whatever starts from such a shell passes for that tool: a script of the project, a step of a package's
  install. A program with neither variable, or with both, is asked about by its name.
- _The folder_ is the real path of the git repository's top folder, else of the folder the command runs in. Tabrika reads
  files to find it and runs no program, git included. A `.git` that is a link is not followed, and a git worktree counts as
  its main repository only when each names the other, so a folder you downloaded cannot pass for another project by what it
  holds. A repository inside another is a folder of its own.
- _A folder that holds a bit of everything is never allowed whole._ In your home folder, its Downloads, Desktop or
  Documents, any folder above them, the top of a disk or a temporary folder, the agent is asked about by its name.
- _Your own tabs stay asked by name._ An agent that asks for every tab (`TABRIKA_TABS=all`) waits for a click of its own,
  whatever you allowed for its folder, and that Allow is for its name alone. Only This computer gives them to all.
- _It is checked at each command._ `tabrika` says the tool and the folder again before each command that drives a page. When
  they are not those of the command before, the agent's connections end and the next is checked: an agent let in by its
  folder is asked about again once its name is used in another folder, or by another program. A paired agent's token
  cannot say either.
- _The page shows the folder's whole path,_ as text, on every line it needs. A character that would hide or turn the words
  around it shows as its code, such as `[U+202E]`. Read the path before you click: two folders may have one name.
- _Refuse,_ or no answer in 2 minutes, holds that tool in that folder back for 10 minutes, with no new page.
- _Forget,_ on Tabrika's page or in its icon's menu, ends the connections of every agent of that tool in that folder at
  once, in that browser profile, and the next one asks, unless This computer is on. It is the way to take an Allow back.
- _Stop,_ on Tabrika's page, is for one agent, by its name, and Stop all for each one at work. Its connections end, its tabs
  stay open, and its next command asks you about that name, though its folder stays allowed for the others; it can still
  end its session (`tabrika done`) and read its downloads. It does not hold a program that then takes another name: the
  folder's Allow lets that one in. Choose Forget for that, and switch This computer off if it is on.
- _An extension or a relay older than 0.28.0_ asks by name, as before.

**What This computer gives up while it is on.** This computer is the first hub on Tabrika's page, for every agent on
this computer. **It is on after a new install (0.31.0): nobody clicked for it.** The install says so, and so does
Tabrika's page, where you switch it off. While it is on, **any program running as you that can read `~/.tabrika/token`
uses this browser profile, every open tab included, with no click of yours**: whatever its tool, its folder or its name, in
your home folder and in a temporary one, and when it says nothing of itself. That includes a script of a project you
just downloaded and a step of a package's install, from the moment the extension is loaded. A tab it opens has your
sign-ins: a site you are signed in to opens there as you. In a tab you opened it reads what is there, a half-written
message included, and can act in it. No page tells you that a new program came; Tabrika's page and
its icon's badge show it only while it drives a tab it opened, or is connected with every tab. Leave it off if you run code you do not trust.

- _Only a new install starts so._ The extension writes it once, when the browser says that it was installed, and only
  where nothing about this computer's agents is kept. An update or a reload never does: a browser that had Tabrika
  before 0.31.0 keeps what you chose, and one where you chose nothing stays off. An extension you removed and added
  again, and a copy from the browser's store, are new installs, whatever you had chosen in the one before.
- _Your own tabs are part of it (0.32.0), with a switch of their own._ An agent sees them only when it asks for every tab.
  Switch **Tabs you opened** off in Settings and that ask waits for a click of its own, by name; the connections that only
  the switch let see them end at once. A browser where This computer was on before 0.32.0 was told that they were not part
  of it, so there they still ask until you switch them on, or click the button named below, which says that it gives them.
- _A hub you deploy never gets that much._ Its agents come by a link you allow, on the sites you keep, each read-only until
  you allow changes there, never in the tabs you opened, and for 7 days at most.
- _Stop comes first._ An agent you stopped asks you, by its name, whatever the switch says. That is for the one name: a
  program that takes another name is let in, for as long as the switch is on. To keep a program out, switch This computer
  off.
- _Paired agents are not concerned._ They keep their link, their sites and their time.
- _After that, only you switch it._ Its switch, and the button **Allow every agent on this computer** on an ask's page,
  are on the extension's own pages and take a click as Allow does: no web page can send it, nor any tab an agent opened
  or drives. It is no hub of the relay's: the relay never lists it, and cannot switch, rename or remove it, nor add a
  device to it. It is kept in the browser profile, each its own, and anything there but a plain yes reads as off. When
  the list of those you stopped cannot be read, everyone is asked, and the switch is off and cannot be turned on until
  you allow an agent, which starts a new list.
- _Switching it off_ ends at once the connections of the agents that nothing else lets in, and the next command of each
  asks. An answer from before that moment serves nobody. Their tabs stay open. Folders and names you allowed go on.
- _A relay older than 0.30.0_ does not know the switch; the extension still answers by it. Switched on, a name you
  refused may wait for the rest of its 10 minutes; switched off, an agent at work goes on until its connection ends, and
  then asks: Stop it first if it should end at once.

**An agent's command and the look at its tab's page are not one step.** Before each command the browser says whether the
page has Tabrika's own origin, and the command is refused there. A page of Tabrika's that you open in an agent's tab, or
a blank page a version before 0.24.2 left in its history, could come between the two, about a millisecond apart.

**The sites hold an agent's mistakes, not an agent set on escaping.** The browser's rules stop a request of the
agent's tabs; they are not a sandbox, and these are what they leave:

- _A site name is one site._ A site covers its subdomains, and a few names are shared by strangers (`github.io`,
  `vercel.app`, `co.uk` and the like): Tabrika refuses to ask for such a name whole, so an agent asks the exact site,
  and the list is a short built-in one, not the Public Suffix List. A name's address is not checked beyond that list and
  the address checks below: a public name that points to a private address is not caught by its name, and a site that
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
  (local storage, a cookie not marked `HttpOnly`), and it can use that outside the browser. It hears the requests its
  tabs send too, and what a form posts in them, a password included. Chrome may fill a
  saved password on a kept site's page, and the agent's page can read the field after a click: do not keep passwords of
  kept sites in Chrome. A service worker, a cookie or stored data an agent leaves on a Write site stays after the
  pairing ends.
- _A kept site keeps the sign-ins it shares (0.16.0)._ A kept site gets the cookies of the parent domains it sits
  under: a `.example.com` cookie is sent to `crm.example.com`, so a pairing that keeps `crm.example.com` reads that
  cookie (its value too, unless it is `HttpOnly`) and works with that sign-in for the pairing's length.
- _A sign-in cookie outlives the pairing (0.18.0)._ On a Write site whose first change you allowed, the agent holds the
  value of your sign-in there, and that value works from any computer: the agent can act as you on that site after the
  pairing ends, past the browser's rules, until the site ends that sign-in. Keep a site at Read, or refuse its first
  change, when the agent must not hold it; to end a sign-in an agent read, sign out on the site, or use its own "sign
  out everywhere".
- _The clipboard is the computer's (0.18.0)._ A paste gives the agent whatever you last copied, from any program, a
  password included, and a copy or a cut replaces it. The keys go to the tab the agent drives, another site's frame in
  its page included when the page put the cursor there.
- _A site permission is the browser profile's (0.18.0)._ What an agent sets for a site holds in your own tabs on that
  site too until the pairing ends, at most 7 days, also while no agent runs. It may hold in your private windows too: a
  Block you set in one alone is not seen. While it stands the browser keeps it over a change you make in its settings:
  end the pairing to have your own back. Two pairings on
  one site share its settings, the newest change standing. Location also needs the computer's own location setting for
  the browser, which Tabrika never changes.
- _Other sites still get loads._ A site that is not kept still gets script, style, image, font and media requests from
  the agent's tabs, with no sign-in, but from your network: a site that trusts your network or signs in by it (a client
  certificate, Kerberos, NTLM) still answers. WebRTC, DNS prefetch and preconnect are not held.
- _Local addresses are checked as written._ The addresses of this computer, a private network, a carrier's shared space
  and a link-local one are blocked by how the address is written (`127.0.0.1`, `192.168.x.x`, `100.64.x.x`, `localhost`,
  a name with no dot, `.localhost`, `.local`, `.lan`, `.internal`, `.home.arpa`), but the ones you kept on the card. One
  you kept opens to the agent wherever it works, on every port but Tabrika's own: with `localhost`, every other web
  service of this computer; with your router's address, its settings page. The rules read names, not the addresses names
  point to: from a public name that points to a local address (such as one set to `127.0.0.1`), the agent's tabs can
  still load scripts, styles, images, fonts and media, without cookies.
- _Downloads._ From 0.14.0 a pairing's tabs download as yours do, into your downloads folder, where the browser saves
  them. Each download belongs to the pairing whose tab started it: its agent hears of its own alone, never another
  pairing's under the same name, and not where the file was saved; from 0.15.0 its bytes reach the agent, on its own
  computer, through the relay. What a kept site lets you download, the agent takes away, and keeps after the pairing
  ends. A kept site, or a response the agent mocked on one, can save a file there.
- _Uploads._ The files an agent sends are written on this computer, in its pairing's folder, under the caps above, until
  the pairing ends: a file there is the agent's, never yours, and the agent can put it in a form on a kept site only.
  Tabrika never looks inside them.
- _Network mocks and extra headers._ The agent hears the paused requests of its sites alone; the relay lets every other
  one go on, unseen. Its answers run only on a request it was shown, keep it on its own host, and on a Read site, or a
  Write site before you allowed its first change, change no method, send no body and no method-override header. Extra
  headers go with every request of its tabs, other sites' loads included: the agent's own values, never yours, and no
  method-override header.
- _Site access._ The rules need Chrome's Site access On all sites for Tabrika; without it the agent waits and your
  Tabrika icon says so. A pairing made before 0.11.0 names no sites and is ended when 0.11.0 starts.

**A click is the only check of a pairing.** Any account on this computer may raise an ask (`tabrika pair`), and a busy answer names no browser; only your click on the extension's own page answers it. The extension's page answers only a trusted click, no agent may open it or a
pairing link, it never shows in a tab an agent owned, attached to or opened (nor in one such a tab opened), and the relay
refuses the browser's WebAuthn methods to every agent. An agent on this Mac that can click for you (macOS automation,
System Events) could still allow a link it asked for unless the check at Allow below is on; a new agent of this computer,
by its folder or its name, stays a plain click either way with **This computer** off, and needs no click while it is on.
The notification at every Allow is how you see a pairing you did not make; end it from the Tabrika icon's menu or with
`tabrika unpair`.

**The check at Allow, if you turn it on.** From 0.13.1 the Tabrika icon's menu has **Ask Touch ID or Windows Hello at
Allow**, off until you tick it; it shows while it is on or while your computer can ask (a Mac's owner check, Touch ID or
the login password; Windows Hello), never on Linux. With it on, the relay asks your computer's own check before it
records an Allow: a pairing link's (a remote one once its code matched) and an agent's first change on a Write site. The
prompt names the agent, the browser profile, the end of the pairing and, from 0.19.0, the sites whose second question
the Allow skips (one check covers them; past three, it names two and says how many more), and the relay runs only
`/usr/bin/osascript`
(LocalAuthentication) or the system's own PowerShell (`UserConsentVerifier`) by full path, with no shell, the words as
an argument on a Mac and in the helper's environment on Windows, never in its script. A no, 60 seconds with no answer,
or a helper that fails or answers anything else is a failed check: nothing is recorded. Turning it on asks the same
check once, and only a pass turns it on, so a computer whose check cannot ask never keeps it on with every Allow
refused. Turning it off asks the same check while the computer can ask; only the computer's own answer that it cannot
ask turns it off with no prompt. A file `os-check` that Tabrika cannot read counts as on. If the check ever refuses
everything, deleting the file `os-check` in Tabrika's folder turns it off; a program running as you could delete it
too, and such a program is out of scope (below).

- _What it proves._ Someone at this computer passed its own check at that Allow, in a prompt that sits outside the
  browser, where an agent's clicks and keys in a tab do not reach. A program that clicks for you can no longer allow a
  link, or untick the check first, unless it can also pass that check (type your login password on a Mac, say).
- _What it does not prove._ Who the agent is: the prompt shows the name the agent asked under, or the one you saved for
  its key, and a known key proves only what is said below. A program that can read the relay token (`~/.tabrika/token`)
  is out of scope, as before: it is you, to Tabrika. The words of the prompt come from the relay, so a program that can
  change the relay, or a person who passes the check without reading, can still allow. On a Mac the prompt may name
  osascript as the app that asks.

**Who may talk to the extension as the Tabrika page.** From 0.19.0 the page the icon opens (`page/home.html`) can allow an
agent's first change, end a pairing, stop or forget an agent and switch the check at Allow, as the icon's menu and the cards
do: by the same functions, with your computer's check where it is on, and with nothing they cannot do. The extension
takes these messages only from that page of its own, at the top level, in the side panel (which no agent's debugger
drives) or in a tab that no agent has, had or opened, and that no debugger drives; each message from a tab is checked
again. The same message from a web page, a frame, another page or tab, or another extension does nothing. The page
answers only a trusted click, once each, and Allow changes only 1.5 seconds after the ask shows. What a click does is
read against how things stand at that moment: an ask answered elsewhere or a pairing that has ended gives nothing to
do, and an answer names the ask you saw, so it never lands on a later one of the same agent and site. Names and sites are shown as text, cut to a bounded length, with characters that hide or reorder words taken out; in a folder's name and path they show as their codes. A
program that can click for you can click here too, as on every page of Tabrika; the check at Allow is what stops it.

**Which hubs a browser takes links from is the profile's own choice (0.20.0).** Each browser profile keeps, in the
extension's own storage, which hubs are on in it. The relay says which hubs are saved and, for a profile that has not
chosen, whether each starts on; a choice made stands for as long as the hub is saved. Only a click in that profile's
Tabrika page makes one, on the switch or as it adds a hub, under the rules above: not an agent, a web page, a hub, a
link, or the page a link opens, whose one button for this opens the Tabrika page.

- _A link of a hub that is off_ opens the extension's own page, which names the hub. Its code is taken out of the address,
  and nothing goes to the relay, nor from Tabrika to the hub. As with any link, the hub's server may see that the address
  was opened, and its page may load when Tabrika had not started yet. Switched off while a link's page is open, the hub's
  links are refused there too, and a pairing allowed at that very moment ends.
- _Switching a hub off_ ends its pairings in that profile by the same function as Stop, and no other's.
- _Adding, renaming and removing_ go from the same page to the relay, which holds the list for every profile of this
  computer. A hub is named there by the id Tabrika gave it, never by its place in the list, so a click lands on the hub you
  saw. A hub's name is shown as text, cut to a bounded length; it decides nothing.
- _What the switch is not._ It is no wall against a program that runs as you, which can use the relay token without any
  hub.

**A remote link is a secret until its agent connects.** Anyone who reads it first can pose as your browser to the agent
(never as the agent to your browser, which needs the agent's own secret): the agent would then talk to them. Your page
then never shows a code, so nothing of your browser is shared. The agent saves such a browser's key as not trusted, and
uses a remote pairing only once you say you typed its code (`tabrika pair typed`, below). They can also end the pairing
before it is answered, never serve or allow it. Send links in a private message. The meeting point sees when and from where each end connects and how many bytes pass. From 0.13.0 its page at the
link's address never loads (see below), so its script cannot read the link's code; its server may still see the request
for the link.

**What a known key proves, and what it does not.** From 0.12.0 each agent and each browser profile holds a key of its
own (ECDSA P-256), made on its own computer, with no account, organisation or server behind it. Before Allow, each end
signs the connection they share (`tabrika-keys/1`, its role and a value only that connection has), so a signature
cannot be replayed on another connection or passed off as the other side's. A known agent's card therefore proves one
thing: this is the same key that was allowed at first contact. It does not prove who holds that key: whoever reads
`agent.key`, or reaches its signer's socket, can pose as that agent until you choose Forget. A key the browser has not
saved never shows under a saved name, and a name that looks like a saved one (case, `_` for `-`, `1` for `l`, look-alike
Cyrillic or Greek letters, one letter more or less, or a longer name that begins with it) gets a red card with Refuse. Code running as the browser's
extension can use its key, never read it (it is not extractable).

- **One browser key for each hub (0.20.0).** A browser profile shows each hub's agents a key made for that hub alone, so two
  agents, or two hubs' owners who compare what their agents saved, cannot tell from the key that they met one browser. The
  key made before 0.20.0 stays with the first hub, whose agents go on as before. An agent that comes through another hub
  meets a key it does not trust yet, so you type its code there once. The extension signs only for the hub whose link you
  opened in that profile, while that hub is saved and on. Removing a hub deletes its key; added again, it gets a new one.

- **A first contact is trust on first use.** The card for a key never seen says so in the warning colour. A rogue agent
  whose name is unlike any you know shows an honest code and a name you do not know: the warning, and your knowing you
  asked for this link, are the defence, not the key.
- **The code is made by commit and reveal.** The agent commits to its random value before it sees the browser's, so a
  meeting point in the middle that picks its own TLS share cannot search for a handshake whose code it can match: each
  try costs a new link and wins about once in a million. You type the code, not compare it, so a click cannot pass it.
  A wrong code three times ends the pairing.
- **A known pair asks no code only when both sides know each other.** The browser saved the agent's key, and the agent
  trusts the browser's key, which it does only on your word (`tabrika pair typed`, or `tabrika keys trust <fingerprint>`, after
  you say you typed the code) and then skips the code only when started with `--skip-known-code`. What one side says it knows never takes a
  code away from the other. A link thief that answered as your browser is never trusted, so it buys no silence later.
- **A pairing is bound to its agent key.** The token file names the key that made it (`keyRef`) and the relay keeps the
  key's fingerprint in `pairings.json`; each later connection signs with that key and is refused with another key or with
  none, and you are notified once. A copy of the token file on another computer connects nothing without the key.
  Going back to an older release unbinds token files: an older Tabrika neither signs nor checks the key, so a pairing
  made under 0.12.0 is no longer bound, and a copy of its token file works from another computer until the pairing
  ends (at most 7 days).
- **The agent key's file and its signer.** `agent.key` is made on first use by an exclusive create with mode 600 (on
  Windows an access list for you alone) and refused when others can read it. `--key-signer <socket>` is refused unless
  the socket is mode 600 in a folder of mode 700 that you own; the CLI checks every signature the signer returns, and
  refuses one that gives another key than the pairing's. `--key-signer` is refused on Windows: use `--key <file>`.
  The browser's keys live in the extension's own storage, one for each hub; clearing it makes every agent new once.
- **Older Tabrika, on either side.** An agent that shows no key gets the "older" card with the typed code and nothing
  saved, or, when its name looks like a saved agent's, the red card with Refuse only. A 0.12 browser still accepts it;
  refusing agents with no key is planned for a later release. In the other direction, a browser older than 0.12.0
  cannot prove its key. A 0.12 agent started without `--require-keys` still pairs with it, with no key proof and the
  weaker check of 0.11.0: you compare a number the agent prints with the one your page shows, nothing is saved, and the
  agent prints `tabrika: this pairing is not bound to a key`. That check is weaker: a party
  in the middle that holds the link (the meeting point, or whoever read the link first) could make the two numbers
  match, which the key proof and the typed code prevent. `tabrika pair --remote … --require-keys` makes the agent
  refuse such a browser (`tabrika: the browser's Tabrika is older than 0.12.0 and cannot prove its key; ask the person
  to update it, or pair without --require-keys`), and pair only with a browser that proves its key. A 0.12 relay also
  refuses a remote link opened in an extension older than 0.12.0; on one computer the two update together, so this
  lasts only until the extension reloads itself.
- **Forget** ends the agent's pairings at once, closes their tabs and any card open for that key, and the relay checks
  again when it records an Allow, so a key forgotten while its card was open pairs nothing.

**The first change on a Write site (0.13.0).** A Write site starts with the Read rules and is lifted only after you
allow the agent's first change there: a blocked save, edit or delete raises a notification, whose click opens the ask in
a new tab (never by itself, never in one of your own tabs). Allow changes lifts the Read rules on that site for the rest
of the pairing; Keep it read-only, or no answer in 5 minutes, keeps them, and the agent is told which. What it guards: a Write grant is not
used until you have seen the first change the agent tries on that site, so a pairing you allowed for another reason does
not write on a site you did not look at. What it cannot do:

- _It watches requests the rules block._ A change a site makes on a GET is not blocked, so it is never seen and never
  asks, as under Read above.
- _It sees the first blocked change, not what follows._ After Allow the site is Write for the rest of the pairing, as
  you kept it. Sends, posts and deletes still wait for a yes in the agent's own thread, which is the agent's rule, not
  the browser's.
- _It asks from the agent's own tabs only,_ for a change started by a page of one of the pairing's Write sites, and names
  the site the change goes to: a save from `app.example.com` to `api.example.com`, both Write, asks about
  `api.example.com`. A request a Read site's page or another site's page starts, or one from your tabs, asks nothing.
- _It does not tell you what the change is:_ the notification names the agent and the site, not the form or the data.
- _From 0.23.0 the device that allowed the agent may answer it too,_ with its passkey (below, "Who decides of a first
  change").

**The tick that skips that question (0.19.0).** Under each site set to Change, the Allow page has a tick, off at first:
"Skip the second question at its first change on" the site. With it, Allow counts as that site's first change allowed: it
takes changes, and gives the agent its sign-in cookies, from the start. You give up the guard above on that site: nothing
shows you the agent's first try there.

- _Only your click lifts a site._ The tick travels in your own answer, and the extension lifts the Read rules on a site
  only when it saw that tick in its own page's trusted click. The relay's list of pairings says nothing of it, and a
  relay that says a site is allowed lifts nothing. The relay takes a tick only for a site the answer sets to Change, and
  refuses the whole answer otherwise. It offers the tick itself: with an older relay the page never shows it.
- _When in doubt, it asks._ The tick is kept in the extension's memory alone until the pairing is saved. If the extension
  or the browser stops in between, or two tabs of the same link were answered differently, the site starts at Read and
  you are asked at the first change. The relay keeps its own record of the sites you allowed, which decides about the
  sign-in cookies: before the agent's first command it drops each site that the browser says it holds at Read.
- _What a program running as you could do with it._ One that can click for you could tick and Allow in one go, where it
  had to click twice before: the check at Allow stops it as it stops any Allow, and its prompt names the ticked sites,
  in the relay's words. One that can change Tabrika's files on your disk could write in the relay's records that a site's
  first change is allowed: the relay would then give the agent that site's sign-in cookies and take its cookie changes,
  while your browser would still block the forms and saves. Both are out of scope, as below: such a program is you, to
  Tabrika.
- _What it could not do._ An agent reaches neither the page nor the tick: the page never shows in a tab an agent had, and
  a script's click on it does nothing.

**The meeting point's page never loads (0.13.0).** The extension sends a tab that is about to open a link of a
meeting point you saved (`/pair/…`) to its own page before the meeting point's page comes, carrying the link in the address, so no
script of the meeting point runs there. What stays: the meeting point's server may still see the request for the link
(its address and when), as it does the agent's own connection. So the meeting point stays among what you trust for
availability (it can refuse to pass bytes, or be slow), never for the code: it cannot read what passes, and its page can
no longer run on your browser at the moment of the link. If the swap does not come in time (a tab opened before an
update lands, or Chrome reports no fragment), the link is read after the page loads, as in 0.12.0. Between the consent
page's load and its `history.replaceState`, the link's code sits in the page's address (`?fragment=`), so the browser's
history may keep it, as it kept the meeting point's `#code` address before 0.13.0; a used or ended link's code opens
nothing.

**Where a link opens on a device (0.22.0).** A browser without Tabrika shows the hub's own page at the link's address, and
that page has one button, "Allow from this device".

- _The link's page runs no script._ It is the same for every link, and its rules refuse any script, any request but for
  its own style and font, any form that leads off this hub and any page that would show it in a frame. The button is a plain form:
  the browser opens the same address with `?here=1` and carries the part after the `#` itself. That part holds the link's
  code, the agent's name and its sites. A browser sends it to no server, and no page here tells the next one where it
  came from.
- _The page behind the button runs one script_, which anyone may read. It keeps that part in the tab's own storage and
  clears it from the address before it goes on, so the sign-in page, which is Cloudflare's and not the hub's, is not
  given it. The phone's history keeps the address as it was opened, as the chat it came from does; a used or ended link
  opens nothing.
- _A browser with Tabrika swaps both addresses_ for the extension's own page, and no other query: at any other, the hub
  shows the page with no script. So a page that came before Tabrika had started still runs none, and its button then
  opens Tabrika's page. Only a button pressed while Tabrika is still not running leads on to the hub's sign-in there. In a
  tab an agent has or had, nothing is swapped, and the link pairs nothing.
- _What the hub learns._ That a link was opened, when and from which internet address. The link's id is the id of the room
  where its agent waits. So once that device signs in, the hub can tell that this email and that agent's connection
  belong together, never who the agent is or what it asks.
- _What whoever controls the hub could do._ Serve another page there, one that reads the link's code. That is what anyone
  who reads a link first can do (above): pose as your browser to the agent, never as the agent to your browser. The proof
  of each side's key, and the 6 digits you type at first contact, do not rest on that code.

**What one hub learns of another (0.20.0).** A hub is a meeting point you saved, and you may save several, one for work
and one of your own. Nothing Tabrika sends to one says that another is saved: not its address, its name, how many there
are, nor an agent or a pairing of it. A hub gets the same few requests whatever else you saved: a room made, opened,
confirmed or ended under random ids, and the sealed bytes of its own pairings. The names you give, and the id Tabrika
keeps each hub by, stay on this computer (`hubs.json`, mode 600).

- _What a hub still sees._ Your computer's internet address, and when each of its pairings connects. So two hubs whose
  owners compare their logs can see the same address at the same hours, and guess that it is one person: a hub kept
  apart by Tabrika is not hidden from someone who runs, or can read, both.
- _What the check sends._ Saving a hub makes one room on that server and ends it, with nothing in it that says who asks
  or what else is saved. An address that does not answer as a hub is not saved.
- _What an agent sees._ An agent you allow reads this browser's name, with the account the profile is signed in to, and
  what its sites show. One paired with the same profile through two hubs can tell by these that it is one browser; the
  hubs, which pass sealed bytes, cannot.
- _Removing a hub_ ends its pairings, closes their tabs and asks the hub to end their rooms, and no link of it is taken
  any more; the other hubs' agents go on. A hub that does not answer then keeps an empty room until its time runs out,
  7 days at most; nothing on this computer joins it. The server itself stays, on the account it was deployed on, with what that account logged:
  delete the Worker there to take it down.
- _A damaged list opens nothing._ A `hubs.json` that does not read as Tabrika writes it is set aside, never repaired by
  a guess: no remote link is taken until you save your hubs again, and the remote pairings end, at the latest as Tabrika
  next starts. A program running as you could write a hub into it, as it could run `tabrika meeting-point`: it is you,
  to Tabrika (below), and a link of that hub still pairs nothing without your Allow.

**What a hub learns of a device, and what it could do (0.21.0).** A phone or another browser you add reaches your
computer through a hub: the hub serves the page the device opens, checks the email it signs in with, and passes sealed
bytes between that page and your computer, which holds one room there.

- _What it learns._ That the room exists, and when your computer is connected to it; the email of each device that signs
  in, each time it does; when each device's page connects, from which internet address, and how many bytes pass.
  Cloudflare Access, which sends the code and keeps the hub owner's list, sees the same emails. The room itself keeps no
  email: it keeps a hash of your computer's secret and, once you added a device, a hash of the room's id and that
  device's email, which hides it from nobody who guesses it.
- _What it cannot do by passing bytes._ Read them or change them: the channel is sealed between the page and your
  computer, whose key comes from the link, and a frame changed, repeated, left out or moved closes it. Nor add a device:
  what asks to be added is proved with a secret your extension made, which no request to the hub carries, and you type
  the code. It can refuse to pass anything, and it can lie about the email: the one Tabrika's page shows beside a device
  is the hub's word.
- _What whoever controls it could do._ Change the page it serves. The members of the Cloudflare account, its API tokens
  and the Git repository a Deploy button connected can all do that, and a changed page reads what the device's own page
  reads: the link, the name, the code. While you add a device, it could so ask to be added in your phone's place and
  show you its own code to type. Outside the 5 minutes of an invite you opened, after your computer's own check, it can
  add nothing. No web standard lets a phone tell a changed page from the true one yet: add devices only on a hub run by
  someone you trust, and Remove one you do not know.
- _What the sign-in by email is worth._ It opens the page, and adds nothing. The hub checks it itself: the token Access
  signs, for that hub's application and no other, until it ends; never a header that only names an email. So an address
  of the server that Access does not cover opens nothing. A device's connection is taken only from the hub's own page
  and, once a device was added, only for the email that one came with. Someone else on the hub owner's list can open the
  page, and learns nothing of your computer from it.
- _When it stops._ An address taken off the list keeps its sign-in until its session ends, 24 hours at most when the hub
  is set as [broker/README.md](broker/README.md) says; Remove on Tabrika's page counts at once. A device's connection
  lasts 10 minutes at most. The room ends with your last device there, 10 minutes after it was made when none was added,
  or 90 days after your computer was last connected.

**What a device's page holds, and what it forgets (0.21.0).** The link you scan opens `/add` on the hub, a page that is
the same for everyone, and then, once you signed in, `/device`. What stands after the link's `#` is a secret for the 5
minutes of the invite.

- _The link's secret._ `/add` takes it into the tab's own storage and clears it from the address before you sign in, so
  the sign-in page, which is Cloudflare's and not the hub's, is not given it. The page sends it nowhere: it only proves
  with it that what it asks comes from your link. It is gone from the tab once the passkey is made, once the invite is
  over, or when you close the tab. Read by someone else in time, it adds nothing by itself: they also need an email on
  the hub's list, and you must type the code their page shows.
- _What the phone's history keeps._ The address as it was opened, that secret included, as may the camera app or the chat
  you opened it from. After the 5 minutes, or once a device was added with it, it opens nothing. Copy the link, on your
  computer, leaves it on the clipboard, where an agent that may paste there (0.18.0, above) can read it: scan the code
  when you can.
- _The passkey._ Your phone makes it and keeps it, for that hub's address alone; the page gets its public half and hands
  it to your computer. It is named after the hub and the day, so you can tell it from another. The page makes one each
  time you open the link, never a second, and keeps only its id (0.22.0, below). Remove on Tabrika's page ends what
  it was good for and cannot take it off the phone: delete it there, among your passwords.
- _What the page says of that passkey is the page's word:_ that the phone checked your face, your finger or its code, and
  whether the passkey is shared with your other devices. The page refuses one that says it was made with no such check,
  but your computer has only the page's word for it, and nothing rests on it.
- _What it shows._ The hub's name, which the link carries, is shown as text, cut to 40 characters, and decides nothing.
  Before the code is typed the page is told nothing of your computer but that it is there, and when the invite ends.

**What that page does once the device was added (0.22.0).** It is where you answer an agent, so what it shows and what it
hands your passkey must be one thing.

- _What it keeps._ For good, in that browser and for that hub alone: which room is your computer's, the public key it has
  there, and the passkey's id. None of them is a secret or opens anything, and they go once your computer says it does not
  know the device. An agent's link stays in the tab until your computer took it. What the page heard of your agents,
  browsers and sites is never kept, and leaves the screen when the connection ends.
- _It asks before it shows._ Until your passkey answered over that connection the page has nothing to show but what the
  link itself says. It asks the passkey only at a click of yours, never by itself.
- _What is signed is what is on the screen._ The text is made at your click from the sites, the ticks, the length, the
  browser and the name the page shows then. When the ask changes before the click, the page says so and its button waits a
  moment; when it changes while the phone asks you, the answer is thrown away and nothing is sent. A failed try leaves the
  whole ask on the page, so the next one signs nothing unseen.
- _What others wrote is text._ An agent's name, a site or a browser's name is shown as text and never decides what a button
  does. An agent this browser never met is called that, whatever name it gives itself.
- _What that is worth._ It holds for the page the hub should serve. Whoever controls the hub can serve another one, which
  shows one thing and has you sign another; what stops it then is your computer, not the page (below).

**What this computer keeps of your devices, and what its relay is trusted with (0.21.0).** The relay, Tabrika's program on
your computer, passes what a device asks to the browser that opened the invite and to no other, and writes a device down
once that browser says it holds its key.

- _What is kept._ `devices.json` in Tabrika's folder, which only you can read: for each hub, this computer's room there,
  the secret and the private key that open it, and each device's name, email, public key and the browsers that hold it;
  since 0.22.0 also how often its passkey says it was used, and the name each of those browsers goes by on your devices;
  since 0.24.0 what a device's notifications need (below).
  The secret and the key are new for each hub and each room, so two hubs cannot compare them. Remove deletes a device
  from the file; the last one of a hub deletes the room, its secret and its key, there and here. A file that does not
  read as Tabrika writes it is set aside and said, never repaired by a guess: add the devices again.
- _What the relay cannot do alone._ Make up a device. What a device asks with is proved under a secret that never leaves
  the memory of the browser you clicked in, and the key that browser keeps is the one it checked itself. The relay gives
  that secret to nobody, since it does not have it.
- _What rests on the relay's word._ The email shown beside a device, which it has from the hub. And a device added in one
  browser profile and taken in another: there the key comes from the relay, after your click and your computer's check. A
  program that runs as you could change the relay or its file, as it could use the token (below).
- _Your computer's own check comes first, always._ Before each invite, and before a second profile takes a device, your
  computer asks for Touch ID, your password or Windows Hello, whatever the setting of the check at Allow. A computer that
  cannot ask adds no device: on Linux there is none to ask, so none is added there. Remove asks nothing: it only takes
  away.
- _What an invite lets in._ Three devices at a time that have not proved they hold the link, for half a minute each at
  most, and three that have. The 20th device refused over an encrypted channel ends the invite (one that never finishes
  opening its channel only holds its place), and so do 5 minutes, Cancel, a browser that closes, and a relay that stops.
  With no invite open, a connection is taken only for a device you added, to sign in with its passkey (0.22.0, below).
- _What a hub can make the relay do._ Open a connection for a device it announces, while an invite is open or a device was
  added, and wait, for a bounded time. An answer that is too long, late or of another shape is not read, no address it redirects to is followed,
  and a hub that sends too much is cut off. A hub that says it has no such room is not asked again: its devices are marked
  so, and you remove them.
- _What is never logged._ The link's secret, the room's secret and key, a proof, a code, and a device's email; nor what
  marks one connection, a number for an Allow or a passkey's answer (0.22.0). The relay's log names a device by the name
  you see.

**Who decides of an Allow from a device, and what can go wrong (0.22.0).** The phone's passkey says it is you, the relay
on your computer checks what it can and records, and the browser you chose decides again by itself (below). Each may
refuse, and nothing is allowed unless all three agree.

- _How a device comes back._ It signs in with its passkey, over a text that names that one connection: an answer kept
  from another says nothing. Until then it hears that it may sign, or no, and nothing else: not your browsers, your
  agents, or why it was refused. Three connections at a time may wait to sign in, for 3 minutes each; after 30 seconds
  the oldest makes place for a new one. Signing in allows nothing: each Allow, and each removal of another device, takes
  the passkey once more, over that very thing.
- _What the relay checks before a browser hears of an Allow._ That the link still waits; that the browser is one that
  holds the device, has the hub on and takes that agent; the code, where it is asked, typed on that device; no site and
  no change the link did not ask; the browser's number, 2 minutes old at most; and the passkey. Then the browser is
  asked, and the relay looks again at the link, the device and the browser before it records. If anything moved,
  nothing is recorded and the phone says why. The third answer of a passkey that does not hold closes the connection.
- _A link open in several places has one answer._ The first counts, whether it came from a tab, a phone or another one,
  and every other place says it was answered, and from which device when it was one. A code has three tries in all, not three
  in each place.
- _You are told on the computer._ Each Allow from a device is a notification there, with the device's name, and
  Tabrika's page keeps that name beside the agent for as long as it works.
- _A phone that is lost or stolen_ can do nothing without your face, your finger or its code. Whoever has the phone and
  its code can do what you can do from it: see which agents work here and on which sites, stop them, take your other
  devices off this list, allow an agent this browser knows, or any agent where you switched new ones on, and let one
  allowed on that phone change a site it asked to change (0.23.0). It cannot
  add a device, switch that on, or read a page of yours by itself. Remove it on Tabrika's page: its connections close at
  once, and the agents it allowed stop with it unless you untick that. Removed from another device, it is out the same
  way, but the agents it allowed go on: stop them in that page's list. A device nobody used for 90 days is removed by
  itself. A phone you removed that is still signed in at your hub with your email can open connections there, though it
  gets in nowhere: it may keep your other devices waiting, so end its sign-in at your hub too.
- _A hub that lies_ can say a device is there, give a wrong email, or pass nothing. It cannot sign in, since it has no
  passkey of yours, nor read or change what is said. It can cut the connection, so press Stop on the computer when the
  phone does not say that the agent stopped.
- _A page that was changed_, by whoever controls the hub, stands where your phone's page should. It sees what the phone
  is told, and may ask your passkey for another thing than what it shows. Each check of your face or finger gives it one
  thing: to come in, one Allow, one removal, or one agent's changes on one site (0.23.0); once in, it can stop an agent or
  refuse one, which takes no check. With
  new agents switched off, an Allow is only ever for an agent this browser already knows, on the sites that agent's own
  link asked and no others, for at most 7 days. With them on, it could be for an agent you have never seen: switch that on only for a hub run
  by someone you trust.

**Who decides of a first change from a device (0.23.0).** The question stays the browser's: its rules hold the site at Read,
and only it opens them. The device that allowed the agent may answer, and nobody else's.

- _Which device._ The browser keeps, with each pairing, the device whose passkey it took the Allow of. It tells an ask to
  that device alone and takes an answer from it alone, whatever the relay's list says. A pairing allowed on the computer,
  or before 0.23.0, has none, and asks on the computer only.
- _What the passkey signs._ One text: the hub, this computer's room and key there, that one connection, the device, the
  pairing, the agent, the site, and a number the browser drew for this ask, good once and for 2 minutes. The relay checks
  it, then the browser writes the text again from its own keeping and checks it once more. It opens that one site to that
  one agent, until the pairing ends.
- _Keep it read-only_ takes no passkey: it gives nothing. A page that was changed could press it for you; the agent is then
  told no, and you see the site still at Read.
- _The first answer counts._ The computer and the device show the question at once. The browser takes one answer, and each
  place then says how it ended, and where. An answer that comes after the end changes nothing.
- _Your computer's own check at Allow_ is not asked for an answer the device's passkey gave. For one given on the computer
  it is, as before. When the browser closes, or says nothing in time, just after it was given such an answer, that passkey
  still stands for the check until the question ends: the site may be open there, and Tabrika then keeps it as allowed only
  once the browser says so. The browser says with each answer whether it was the device's or a click on the computer: the
  passkey stands for the device's alone, and the computer's own check for the click.
- _What the device hears of it:_ the agent, the site, which of your browsers and until when, once you came in with your
  passkey. The hub passes it encrypted, and the relay's log says who answered, never the number or the passkey's answer.

**Notifications on a device (0.24.0).** A device you added may switch them on, on its page. When an agent then waits for
an answer that device may give and nobody gave it in 10 seconds, your computer sends it one message, by itself, through the
push service of that device's browser. The hub is not on its way.

- _What is sent._ The same words each time: "An agent is waiting for your answer", from Tabrika, which opens the device's
  page at a tap. Nothing in it names the agent, the site, the browser or the computer. It is sealed for that browser alone
  (RFC 8291), with a key used once, and signed with a key your computer made for that hub (RFC 8292).
- _When._ For what that device's page would list: the first change of an agent its own passkey allowed, while that agent's
  browser is there and for 5 minutes at most, and a link that device may answer. An ask is told once (three tries at most,
  when a message does not go), never once it ended, and never once the page said you had it in front of you. One message
  each 30 seconds a device at most, whether or not it went, holds all that is due.
- _To whom._ Over https, at port 443, to the push services of Apple, Google, Mozilla and Microsoft, and nowhere else. The
  address the page gives is taken only in its one form, its host compared whole or, for the services that have one for each
  region, by its last labels after a dot. One on another host, with a name or a port before or after the host, a dot at
  its end, a number for a host, or a key that is no point of the curve, is refused when the page gives it and kept nowhere.
  No redirect is followed, no word of an answer is read, and a service that says nothing in 10 seconds is given up.
- _What each push service learns._ That a browser took messages from this hub's page, when each comes and how long it is:
  never its words. The signature names the sender `https://<hub host>`, and the service sees your computer's internet
  address, as any site you open does. One key signs for all the devices of a hub, so a service can tell which of its
  browsers take messages from the same hub and the same computer. Beside the sealed words each message says, in plain
  text, how long to keep it, that it is urgent, and the topic `tabrika-waits` (the same for every message of Tabrika,
  so that a newer one replaces one that waits): never which agent, site or device. A message waits there for a device
  that is off for as long as its ask has left, from 30 seconds to 10 minutes.
- _What the hub learns._ Nothing of a message, which never passes it. The page it serves gives the address over the
  encrypted channel, and hears whether it was taken by a name that says nothing of it (16 bytes of its hash). What the
  notification shows is that page's, which shows the same words whatever a message holds. A page that was changed could
  give an address of its own on one of those four services and so learn that an agent waits, and when: never which, nor on
  what, nor make your computer send anything else or anywhere else.
- _A lost phone's lock screen_ shows "An agent is waiting for your answer" and no name or site; a tap opens the page, which
  shows nothing until your passkey answered.
- _What is kept._ In `devices.json`: for each hub, the key pair its notifications are signed with, made as its first device
  signs in; for each device that switched them on, its address and its browser's key and secret for it. An address the file
  holds that does not hold now, or one without the key it was made with, is dropped as the file is read, and the page
  switches them on again by itself. However often a page gives an address, the file changes once each 5 seconds a device
  at most: the last word of those seconds is kept at their end. The log says which device was told, or why it could not
  be (a status or a short code), and never the address, a key, the agent or the site.
- _How it ends._ Switch them off on the page, or remove the device. An address its service says is over (404 or 410) is
  dropped, and the page shows them off. A device nobody used for 90 days is removed, its address with it.

**What an invite is, and what each browser profile keeps of a device (0.21.0).** Add a device opens an invite in the
browser profile where you clicked, one at a time. That profile's extension decides which device is added, and nothing else
does.

- _Its secret._ 16 random bytes the extension draws once your computer's check passed. They are in the link and its QR code,
  which Tabrika's page alone shows, and in the extension's memory: never in its storage, a log or a message to the relay.
  They are forgotten when the invite ends: after 5 minutes, at Cancel, once a device is added, at the third wrong code, at
  the fourth passkey or the seventh ask, when its hub is switched off here or removed, and when the relay's link or the
  extension's own program stops. A new invite has a new secret, and the old link opens nothing.
- _What must hold before a device waits for you._ Its proof under that secret, over its channel, the hub's address, the
  room, the relay's key, its passkey and its name; a key of one of two kinds, in its one form; a name of 1 to 40 characters
  with none that hides or turns text; and a passkey that hub does not have already. Anything else is refused and says
  nothing. The email beside it is not under the proof: it is the hub's word.
- _The code._ The extension draws it after the device asked, so a device cannot try until it gets the code it wants, and no
  two that wait show the same one. With one device waiting, the page names it from the start. With several, it names one
  only once you typed its code, and the button that adds it waits again from there. A code that nobody shows costs one of
  your three tries. The code tells the phone in your hand from another device that holds the link: type the one you read
  on your own device, never one you were sent.
- _What the profile keeps._ In the extension's own storage, for each device: its hub's id and address, this computer's room
  and public key there, the passkey's id and public key, its name and email, whether it is shared, when it was added and
  how often its passkey says it was used (0.22.0); the devices you answered Not here; and the hubs whose devices may allow
  a new agent (0.22.0). None of it opens the room or a channel. A program that runs as you can read and
  change it (below).
- _What the relay can change of it._ It can take a device away, by listing it no more or with another key, and it can never
  add one: a device it lists that this profile does not hold is a question to you. A list that does not read whole
  changes nothing. Switching a hub off here forgets its devices in this profile.
- _Who may ask._ Only your own click on Tabrika's page, on a button that has shown the same meaning for a second and a
  half. A web page, a frame, the page of a link and a tab an agent drives are refused.

**What a browser profile decides of an Allow from a device (0.22.0).** The page on the phone asks, the relay checks and
passes it on, and the extension of the browser you chose decides, from what it holds itself.

- _The agent._ The extension checks the agent's own signature over that connection, as for a link open in a tab, and keeps
  what the link asked when the device opened it: a second opening with another ask, or another agent, is refused. An agent
  that shows no key, or whose name looks like a saved agent's, is never a device's to allow.
- _One number for one Allow._ 16 random bytes the extension draws for that link and that device: good once, for 2 minutes,
  8 at a time, in its memory alone. An Allow sent again, sent late or meant for another of your browsers has none.
- _What the passkey signs._ One text: the hub's address, this computer's room and key there, the device's connection, the
  device, the link, the agent's name and its key's fingerprint, that number, each site with what may be done there, how
  long, and the name of a new agent. The extension writes the text again from its own keeping and checks the passkey over
  it with the key it kept when you added the device, never one the relay sends. One letter other, and nothing is allowed.
  A passkey that counts its uses must have counted on since the last one.
- _No site the link did not ask_, whatever was signed, and no change where it asked to read. The time is yours to choose,
  as on the computer: shorter or longer than the link asked, from the page's own menu, 7 days at most.
- _A new agent_ needs the switch, off at first for each hub and in each profile. Your computer's own check turns it on, and
  a computer that cannot ask turns none on. Off asks nothing and works while Tabrika is stopped. It is read as the Allow
  comes and again once the passkey was checked, as are the device, the hub's own switch and the agent.
- _What the agent is held to._ What was signed stays in the browser's session storage until its end. The rules of the
  browser are made from that when the relay lists the pairing, and end with it, counted from your Allow. A pairing whose
  sites, access or end say more, or that names a device this profile took no such Allow of, is not held: no tab of it
  opens, and a notification tells you.
- _If the browser stops the extension's program in between_, the numbers and the links it checked go with it, so what was
  under way is refused. What it took before that is held to what was signed all the same.
- _What rests on others' word._ The phone shows what the hub's page says, and signs what that page hands its passkey: a
  changed page could show you one thing and have you sign another, within what a link asked and for an agent this profile
  may take. A passkey shared with a person's other devices signs on each of them. And a program that runs as you can
  change what the extension keeps, the switch included (below).
- _What a device hears of this browser._ The name you typed in Settings, or else the browser's product name. Never the
  account it is signed in to, on the phone or on the hub.

**What the permissions read.** Tabrika asks for what it uses. 0.13.0 adds the first two, 0.18.0 the third, and 0.19.0 the
fourth:

- `notifications` shows the system notification of the first change on a Write site, and hears its click. It reads
  nothing from your computer.
- `webRequest` hears that a request failed, with its tab, its method, its address, the page that started it and the
  error, only to see a blocked change from an agent's own tab. It sees no body, no headers and no cookie, and keeps
  nothing of a request that is not from a paired agent's tab and blocked by the Read rules. It blocks and changes no
  request itself; the blocking is the browser's rules.
- `contentSettings` reads and sets the browser's site settings, for the location, notifications, camera, microphone and
  clipboard of a paired agent's own sites alone, when the agent asks. Chrome gives the debugger that an extension uses
  none of its commands for that. It reads nothing until then, and no other setting.
- `sidePanel` shows Tabrika's own page in the browser's side panel when you click its icon. It reads nothing, of the
  browser or of a page.

**A command-line agent reaches what you reach.** Through the `tabrika` command an agent may open local `file:` pages
(the extension's "Allow access to file URLs") and upload any file you can read: an agent with a shell on your computer can
read those files anyway. Use the MCP server for an agent that should reach only the web.

**On Windows, an administrator or SYSTEM can read everything.** The folder's list lets Administrators and SYSTEM in:
anyone who can act as one can read the token and use it. Tabrika does not run in
an administrator window, and does not defend against one.

**On Windows, a program that captures loopback traffic can read the token.** The link between an agent and the relay is
plain HTTP on 127.0.0.1, as on the Mac, and so is the call to an agent's driver host, with the host's token. A packet-capture driver such as Npcap installed without its admin-only option
lets any account on the PC read that traffic, and so the token an agent sends. A remote pairing keeps its own
encryption.

**A company policy can turn Tabrika off.** A policy may block Developer mode or user-level native hosts, or turn the
extension off. Tabrika does not work around one: ask whoever manages the computer.

**The extension's id is public.** Its key is in `extension/manifest.json`, so an unpacked extension you load yourself
could take its id and reach the relay's host; load only the Tabrika folder you cloned.

**A first install trusts npm or GitHub.** `npx --yes tabrika@<version> install` takes `release-signers.txt` from the npm package
`tabrika` (published from this repository's release job, with npm's trusted publishing), and runs nothing it cloned
until the clone's `main` is a release signed with one of those keys and not older than the package. That package has one
dependency, pnpm at an exact version, which npm brings with it and which installs Tabrika's packages by the checksums of
the release's lockfile. `git clone` over HTTPS takes `main` as GitHub serves it, with its `release-signers.txt`. From
then on, only signed releases. Compare the key in that file with this fingerprint:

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
someone runs `git pull` in its folder, then `tabrika install chrome` (or `brave`, `edge`).
