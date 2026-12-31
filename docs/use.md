# Using Tabrika

[Back to the README](../README.md)

```sh
tabrika open https://mail.google.com
tabrika snapshot -i
tabrika click '@e3'                     # a ref from the snapshot
tabrika download '#export' ~/reports/   # clicks, waits for the browser to save the file, copies it there
tabrika upload '#file' ./report.pdf     # puts the file in the form's file field
tabrika done          # closes your tabs and ends your session
```

`tabrika help <command>` or `tabrika <command> --help` explains each of Tabrika's own commands, and changes nothing;
`tabrika --skill` prints what an agent should know, for the version you have. Any agent-browser command works after `tabrika`. `tabrika download` replaces agent-browser's own, which refuses a
browser it did not launch: it follows the download the click starts in the agent's own tab (never one of yours),
waits for the browser to save it where it saves every download, and copies the file to the path. The browser's copy
stays in your downloads folder, like any download. `tabrika downloads` lists what the agent's tabs downloaded.

A paired agent, on your computer or another one, does the same with its token file (0.15.0). `tabrika download` saves
the file in your downloads folder as above, then takes its bytes from your relay (through the meeting point for a remote
agent) into the path the agent named, on the agent's own computer, once: your relay gives each download in full one
time, at most 4 at once; `tabrika downloads` lists the pairing's own downloads without where they were saved. `tabrika
upload <selector> <file…>` names the agent's own files: it sends each to your relay, which keeps it in the pairing's own
folder on your computer (`uploads/<pairing>/` in Tabrika's folder) until the pairing ends, then puts them in the form,
and your relay gives the browser its saved copy of each in place of the agent's path. A paired agent uploads only files
it sent. It refuses a folder, a shared folder's path (`\\host\share`, `//host/share`) and a file over 100 MB before
sending anything; your relay takes at most 500 MB and 100 files from one pairing and always leaves 1 GB free on your
disk. Against a relay older than 0.15.0 both say to update Tabrika on your computer. An agent with the relay token
uploads and downloads as before.

The browser shows its downloads bubble when a download starts, so while an agent works and you are in another app, and
while an agent's download runs, the extension keeps the bubble quiet (its `downloads.ui` permission); it is back the
moment you return to the browser, and every download stays listed on the downloads page. A download can still bring
the browser to the front for a second or two (see [Limits](../README.md#limits)).

## In PowerShell

The examples here are for zsh, bash and Git Bash. In PowerShell four things change:

```powershell
tabrika.cmd status                                   # .cmd, also for npm.cmd, npx.cmd and agent-browser.cmd
tabrika.cmd click '@e3'                              # a ref in quotes
tabrika.cmd open '"https://example.com/?a=1&b=2"'    # two pairs of quotes around an & | < or >
$env:TABRIKA_AGENT = 'research-1'                    # a variable first, on its own: it stays until the window closes
tabrika.cmd download '#export' "$HOME/reports/"      # $HOME for ~, in quotes, as a user's name may hold a space
```

PowerShell takes the scripts npm puts under the short names (`npm.ps1`) first, which Windows does not let it run unless
you changed that, and reads a bare `@e3` as a variable of its own, so the ref never arrives. In cmd, one pair of double
quotes around such an address is enough.

## Settings

Set one before a command, for that command alone: `TABRIKA_AGENT=research-1 tabrika open https://example.com` (in
PowerShell, as above).

| Variable             | Effect                                                                                                                                    |
| -------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| `TABRIKA_AGENT`      | The agent's name. Give each parallel subagent its own. By default it comes from the Claude Code session, the terminal pane or the folder. |
| `TABRIKA_TABS=all`   | The agent sees and can use your open tabs too, not only its own; the browser asks you first unless you gave those to every agent here.    |
| `TABRIKA_BROWSER`    | The browser or profile to use when several are connected, by any part of its name that only it has: `brave`, `edge`, a profile's account. |
| `TABRIKA_PACE`       | `polite` spaces the agent's page loads of one site 3 s apart (shared by every polite agent). The default, `fast`, loads at once.          |
| `TABRIKA_TOKEN_FILE` | A paired agent's token file ([pairing.md](pairing.md)): the agent works with it alone, never with `~/.tabrika/token`.                     |
| `TABRIKA_DRIVER`     | `own` runs Tabrika's own driver (below) on any computer, `agent-browser` runs agent-browser. Unset: agent-browser, unless it is blocked.  |

## Modes

- **Commands** (`tabrika <command>`), the fastest: a snapshot lists the page's elements with refs, a command acts on
  one, about 150 to 200 ms a click.
- **Screenshot, then act:** `tabrika screenshot --annotate <file>.png` numbers the page's elements on the picture
  (`[N]` is ref `@eN`), for what a snapshot does not list (a canvas, a chart); `mouse` acts at coordinates.
- **MCP:** `tabrika mcp` serves the same commands as `browser_*` tools over stdio, on this computer only, with the
  `@modelcontextprotocol/sdk` (and zod, the schema library it requires); `tabrika mcp add claude` or `tabrika mcp add
  codex` adds it to that tool. Each server is an agent of its own, and closes its tabs when it stops. While This
  computer is off, your Allow for Claude Code or Codex in the folder it runs in covers it too, and for any other client
  the browser asks at each start, unless you give the server a name (`TABRIKA_AGENT`). A client of it may have no shell,
  so it gets the web and nothing of the computer: web addresses only, downloads into a new folder of the server's own,
  and from `browser_run` only page actions and reads, with no launch flag.
- **Profiles:** each browser profile with Tabrika is a browser of its own, named by the account it is signed in to
  (`Google Chrome (you@example.com)`), and `tabrika status` shows that name to the agent. `TABRIKA_BROWSER` picks one by
  any part of its name; a word several share (`chrome` with two Chrome profiles) picks none. `tabrika install chrome
  --profile "Profile 1"` adds Tabrika to another profile.
- **Pace:** fast or polite (above). Every agent leaves a site alone when it answers "too many requests" (429, or 503 with
  Retry-After), for the time it gives or 30 s doubling; a load in that time fails with how long is left.

## Tabrika's own driver

On a PC whose Smart App Control blocks agent-browser ([Installing on Windows](install-windows.md)), `tabrika` runs an
agent's commands with a driver of its own instead: a Node program of Tabrika's that takes agent-browser 0.45's commands
and prints its words, so agents and the skill change nothing. It runs there by itself: the install writes a file `driver` in Tabrika's
folder when it finds agent-browser blocked (and removes it once it is not), and a command whose agent-browser Windows
refuses runs at once on the driver, which the agent never sees. `TABRIKA_DRIVER=own` runs it on any computer,
`TABRIKA_DRIVER=agent-browser` keeps agent-browser. Everywhere else agent-browser stays.

Since 0.26.0 it has every agent-browser command that works in a page; `tabrika help` lists them with their flags. What
drives no page (`auth`, `chat`, `dashboard`, `install`, `plugin`, `profiles`, `skills`, `stream` and the like) is not in it,
and says so. It differs from agent-browser on purpose where a page or a mistake could cost you something:

- **Your own tabs** (`TABRIKA_TABS=all`): a route, a recording or `set offline` an agent starts in its tab never reaches
  one of yours. Only a command run in your tab itself does, and what it sets there (a size, a route, a sign-in, an init
  script, a recording) ends as the agent leaves the tab, for another one or at `tabrika done`. A dialog in your tab waits
  for you: the agent answers it only with a `dialog accept` or `dialog dismiss` it runs there. `tab keep live` and `tab
  keep frozen` are for the agent's own tabs.
- **Cookies:** `cookies` and `cookies clear` take those of the page's own site, never those of a site it embeds, nor the
  whole browser's.
- **Sign-ins:** `set credentials`, and each header of `set headers` that signs in (`Authorization`, `Cookie`, an API key,
  a token), are for one site: the one the tab shows then, or the first the agent opens when it shows none. For another
  site the agent sets them again there. They go with what the agent opens on that site and with what the site's own pages
  ask of it. What a page of another site asks of it goes without, and so do a request sent on to another site and a web
  worker. On a site that hides where a visit comes from (`Referrer-Policy: no-referrer`), a link followed or a form sent
  goes without too: `reload` or `open` signs the page a link leads to, but nothing signs that form. `set credentials` is HTTP Basic, and
  the browser is never given the password to keep. Other headers go with every request of the tab.
- **`state save` and `state load`:** the current page's site alone; `state load <path> <site>…` puts back another site the
  agent names, and says what it left out. The file holds the site's sign-in: keep it as you keep a password.
- **Files with something private in them** (a saved state, a trace, a profile, a HAR) are readable by you alone, and a link
  at that path is replaced, not followed. On Windows they go in your own folders.
- **`read <url>`** follows http and https addresses only, and no redirect from a public site to an address of your
  computer or its network. `click --new-tab` opens web links only. A Windows network path (`\\server\share`) is refused
  wherever a command takes a file.
- **`record`** writes `.webm` only (agent-browser needs ffmpeg for the others), and the video is whole even when the
  agent ends its session with no `record stop`. **`a11y`** runs Tabrika's own checks, not axe-core, and **`vitals`**
  reads the page as it is, with no reload.
- **`find text`** looks in the page's body, and an init script holds for the tab it was given in.

The limits: an element inside a frame drawn in perspective is refused, not clicked in the wrong place, and a picture of
the whole page may show another site's frame blank. In a tab of yours, two things stay after the agent left it: a place
it gave with `set geo`, while another agent is in that tab, and the focus of a page it clicked or typed in, which takes
itself for the one in front until you next open the tab and leave it. A dialog that was open before the driver started cannot be answered
from it: answer it in the browser, or go on with `open`, `reload` or `tab close`.

The driver is one small process per agent, which keeps the agent's connection to the relay between commands as
agent-browser does. It ends at `tabrika done`, after 30 minutes with no command (2 hours while it records), and when the
relay closes the connection; [SECURITY.md](../SECURITY.md) says how only your `tabrika` reaches it.

## The Tabrika page: who is at work, and Stop

Click the Tabrika icon: the browser's side panel opens with the agents of this profile, what each may do, and what waits for you (0.19.0). For
the same page in a tab, right-click the icon and choose **Open Tabrika**; a browser with no side panel opens the tab by
itself. All of it is on one page (0.20.1), with **Settings** behind the link at the top:

- **What waits for you:** an agent's first change on a site, with **Allow changes** and **Keep it read-only**, how long
  it still waits, and the hub it came through when you have several. It stays at the top, over the settings too.
- **Working now:** each paired agent, the sites it changes or reads, until when, the phone it was allowed from if it was,
  and **Stop**, which ends it at once and closes its tabs. An agent on this computer shows while it drives a tab of
  its own, or is connected with all your tabs (0.32.0), with the tool and the folder it works for. Its **Stop** ends its connection and leaves its tabs open, and it must ask you again,
  by its name; the other agents of its folder go on. **Stop all**, from two agents on, stops every one of them.
- **Who may ask to use this browser:** the hubs, each with its switch for this browser profile alone:
  [This computer](#this-computer-the-first-hub) first, then each one you added
  ([a meeting point of your own](meeting-point.md)).
- **Allowed before:** the agents whose key you saved, the tools you allowed in a folder ("Claude Code in my-app", with the
  folder's path under it), and the names you allowed on this computer that are not at work, each with **Forget**. A long
  path is shown without its middle, and **Whole path** opens the rest.
- **Settings:** **Hubs**, a card for each (0.32.0), This computer first, with its switch and what its agents get: how a new
  one starts, which sites, whether the tabs you opened, and until when; **Add a hub**, and **Rename** and **Remove** for
  those you added; **Phones and other browsers** (0.21.0; [how to add one](meeting-point.md)); the check when you allow an
  agent; a name for this browser (40 characters at most; this page and the phones you added show it, and no phone is told
  the account your browser is signed in to); and Tabrika's version.

The page does what the icon's menu and the cards do, and nothing more. When Tabrika's program does not answer, it says so
and what to run, and shows no agent as if it were at work.

The icon's badge says how many asks wait for you; with none, a dot while an agent works; else nothing.

## This computer, the first hub

An agent reaches your browser through a hub. **This computer** is the first, there from the install (0.31.0), for every
agent on this computer. A hub you deploy ([a meeting point of your own](meeting-point.md)) is for agents on other
computers and for your phones. Tabrika's page lists them together, each with its switch, and each browser profile has
its own switches. This computer needs no server and cannot be renamed or removed. It is kept in the browser profile
alone, and no other hub learns of it.

**On,** every program on this computer that uses Tabrika, now and later, may use this browser, whatever its tool, its
folder or its name, and you are not asked. It works in tabs of its own, and in the tabs you opened when it is started
with `TABRIKA_TABS=all` (0.32.0). [SECURITY.md](../SECURITY.md#what-it-does-not-promise) says what you give up by it.

**Your own tabs have a switch of their own,** **Tabs you opened**, on its card in Settings. Off, an agent that wants them
asks you first, by its name.

**What still asks.** An agent you stopped, until you allow that one again. An agent on another computer still needs a link
you allow.

**A hub you deploy gives less.** The two compare so, and Settings shows the same:

| Its agents      | This computer, on             | A hub you deploy                                              |
| --------------- | ----------------------------- | ------------------------------------------------------------- |
| A new agent     | works at once, in any folder  | sends you a link, and works once you allow it                 |
| Sites           | all, to read and to change    | only those you allow, read-only until you allow changes there |
| Tabs you opened | yes, unless you switch it off | never                                                         |
| Until           | you stop it                   | the time you choose, 7 days at most, or you stop it           |

**Off,** each new agent asks you first ([below](#a-new-agent-on-this-computer-one-click)).

**A new install starts with it on,** your own tabs too, and `tabrika install` says so. A browser that had Tabrika before
0.31.0 keeps its setting: off, unless you had allowed every agent on this computer. One where it was on before 0.32.0
still asks for your own tabs, until you switch those on. An update never changes either. An extension you remove
and add again starts empty, as a new install, and so does a copy from the browser's store.

**To switch it on** later, use its switch, or **Allow every agent on this computer** on the page of an ask (0.30.0). Your
own tabs come with it: the switch leaves them out if you had switched them off, the button never does. The asks that
wait are answered with yes, and what you refused in the last 10 minutes holds nobody back, those for your own tabs only
when it gives them.

**To switch it off,** use its switch, or right-click the icon and choose **Switch off This computer: each agent asks
first**. The agents that only the switch let in lose their connection at once, and the next command of each asks you;
their tabs stay open. Those you allowed by a folder or a name go on. While it is on, **Forget** alone does not make a
folder ask again: switch it off too. **Stop** works all the same, for that one name.

## A new agent on this computer: one click

Agents on your own computer need no pairing. While [This computer](#this-computer-the-first-hub) is off, the browser
asks you before it lets a new one in. For Claude Code and Codex it asks once for each project folder (0.28.0): the
extension opens its own page in a new tab, "Claude Code wants to use your browser, in my-app", with the folder's whole
path under it, and **Allow** and **Refuse**, which answer a moment after the page shows. A third button, **Allow every
agent on this computer**, switches This computer on, and ends the questions for all of them.

**What Allow covers.** Every session of that tool in that folder, later ones and helper agents too, until you forget it.
Another tool asks again, and so does another folder.

- _The folder_ is the top folder of the git repository the agent works in, or the folder it works in when there is none. A
  git worktree counts as its main repository. A repository inside another is a folder of its own.
- _Asked by name instead:_ any other program, and any agent that works in your home folder, its Downloads, Desktop or
  Documents, at the top of a disk or in a temporary folder, as one click there would cover too much. The page then says "A
  program on this computer wants to use your browser as claude-1", and Allow covers that name alone, in any folder.
- _Your own tabs_ are never part of it. An agent that wants them too (`TABRIKA_TABS=all`) asks once more, by its name, and
  that Allow is for that name alone.

**While you have not answered.** The agent is told `tabrika: allow Claude Code in my-app in the browser`, and runs its
command again once you clicked. Refuse, or no answer in 2 minutes, refuses that tool in that folder (or that name) for 10
minutes, with no new page. The browser asks one thing at a time: the others wait their turn.

**To take it back.** **Forget**, on Tabrika's page or in its icon's menu (right click), ends every agent of that tool in
that folder at once, and the next one asks, unless This computer is on by then. **Stop**, on Tabrika's page, is
for one agent: its next command asks you again, by its name, while the others of the folder go on, and a Refuse then is for
that agent alone. An agent can take another name, and the folder's Allow lets that one in: to keep them all out, choose
Forget, and keep This computer off.

Each browser profile keeps its own list, with at most 200 tools in a folder: past that, the one unused longest goes, and
asks again. The names you allowed before 0.28.0 still work, and keep their Forget. An extension older than 0.28.0 asks by
name.

Commands that do not drive the browser (`tabrika status`, `tabrika pairings`, `tabrika unpair`, `tabrika stop`, `tabrika
meeting-point`) ask nothing. `tabrika done` and `tabrika downloads` ask nothing either, and work only for an agent you
allowed, by its folder or its name, one you stopped since among them (or a live pairing's); for any other they are refused,
with the reason. While This computer is on, they work for each.

## The extension from the browser's store

There is no store page yet: `tabrika install` loads the extension from Tabrika's own folder, and that copy stays the way
in until there is one. A copy from the store (0.29.0) needs Tabrika's program on the computer as the folder's does, and
differs in this:

- **Remove the folder's copy from that browser profile first**, on the browser's extensions page (**Remove**, on Tabrika's
  card). Nothing tells Tabrika that two copies share a profile, so an agent may reach either.
- **It starts empty.** What you allowed, the pairings that are live, the agents you know, the hubs you switched on and
  the devices you added are all set up again in it. It is a new install: This computer starts on in it, whatever the
  folder's copy had.
- **The store updates it, never the folder** ([Updates](updates.md#a-copy-from-the-browsers-store)). `tabrika install` and
  the relay take it at another version than their own, for as long as both speak the same messages. Where it is connected,
  `tabrika install` says so and asks you to load nothing.

## When the connection drops

An agent's work lives in the relay, not in its connection, as a terminal multiplexer keeps a shell. When the browser
ends the debugging of an agent's tab (another extension's frame, each new page with a grammar checker on), the
extension attaches again, up to ten times with growing waits; a page that drops it more than 20 times in a minute is
left to the other extension ([How it works](../README.md#how-it-works)), and a reload or another page starts the count over. When the relay or a browser restarts, the agent's next
command reconnects, up to ten times (about 30 s), to the browser it works in; the relay gives its tabs back the look
it set (phone or desktop format, colours, user agent), kept in `~/.tabrika/memory.json`, and runs again a command that
only reads or never reached the page. A click or a key that may have reached the page, and a `batch`, is
never repeated: the agent is told to check the page. When the agent's tab was closed in the browser, by the person or by
the page itself, its next command says so once, and one that needs the page does not run on an empty tab (exit code 3):
`tabrika open <url>` opens a page again. While the agent has another tab, the command runs, with a line about it on
stderr. An update restarts the relay only once no agent is at work (none connected, or all silent
for 10 minutes; for 2, once the update has waited 10, but not under a recording, intercepted requests or a download). An agent then takes
a new snapshot, its console and request lists start again, and a HAR it was recording is lost.
