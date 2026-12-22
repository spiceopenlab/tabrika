<p align="center"><img src="extension/icons/tabrika.svg" width="112" alt="Tabrika: a window and a cursor"></p>

<h1 align="center">Tabrika</h1>

<p align="center">Let AI agents use your own browser, with your sign-ins, in background tabs.</p>

Agents drive it with [agent-browser](https://github.com/vercel-labs/agent-browser). Tabrika gives them your running
Chrome, Brave or Edge instead of a fresh browser, and keeps their work out of your way. It runs on macOS and on
Windows 10 and 11.

- **Your environment:** your cookies and sessions, in your own browser profile. Nothing is copied.
- **In the background:** agents work in their own tabs, all in one collapsed purple tab group titled Tabrika per window, one
  short name's width in your tab strip. Nothing comes to the front, and links a page opens in a new tab open behind your work.
  Drag a tab out of the group and it is yours again: no agent sees it. A new tab you open (Cmd+T, Ctrl+T or +) while
  an agent's tab is the active one opens outside the group.
- **At full speed:** an agent's tabs render as if they were on screen, so a click takes milliseconds, not the seconds
  Chrome gives a hidden tab. The page believes it has focus; your own tabs are never touched.
- **No prompt per run:** you load the extension once. Agents on your own computer never need you to click Allow; an agent
  elsewhere asks once, by a link you allow (Pairing, below).
- **Many agents at once:** each agent has its own tabs and its own session.

## How it works

```
agent-browser ──WebSocket, 127.0.0.1, token──▶ relay ──local link──▶ native host ──▶ extension ──chrome.debugger──▶ tab
```

- The **extension** attaches Chrome's debugger to tabs and runs Chrome DevTools Protocol commands in them. It opens no
  network port: it talks only to its native messaging host, which only this extension may start.
- **Other extensions' frames:** Chrome lets no extension debug a page that holds another extension's frame, and many
  extensions put one in every page (a grammar checker, a password manager). So in the agents' own tabs, never yours,
  the extension takes such frames out and keeps them out while the page lives (its `scripting` permission on every
  site), and attaches again when one slipped in; the relay then sets the agent's settings again (enabled domains,
  overrides, bindings, scripts for new documents), so the agent goes on. Those other extensions lack their frame in
  the agents' tabs only. A page that keeps putting the frame back (a password manager on a sign-in or confirm page) is
  left to that extension and to you after 20 drops in a minute, and the agent is told which extension it is and to
  ask you to do that step in a tab of your own.
- The **native host** pipes bytes between the extension and the relay: through a Unix socket on macOS, through a port on
  127.0.0.1 on Windows.
- The **relay** runs in the background (a launchd job on macOS, started at sign-in on Windows). Agents connect to it as if it were the browser itself: it
  answers the browser-wide commands and sends each tab's commands to the extension.
- The **`tabrika` command** runs agent-browser with the right connection, one session per agent.

## Install (macOS)

**1. What the Mac needs.** macOS, Chrome, Brave or Edge 125 or later, git, Node 24 or later, and
[agent-browser](https://github.com/vercel-labs/agent-browser) 0.45 or later. With [Homebrew](https://brew.sh):

```sh
brew install git node agent-browser
```

**2. Install, one line.** It downloads Tabrika into `~/.tabrika/app`, checks that it is a signed release before
running any of it, sets it up and opens the browser's extensions page (on a Mac that has Tabrika already, it uses that
copy):

```sh
npx tabrika install chrome
```

Or the same with git, by hand (this way needs [pnpm](https://pnpm.io) too, for this one command):

```sh
git clone https://github.com/spiceopenlab/tabrika.git ~/.tabrika/app && cd ~/.tabrika/app && pnpm install && node src/cli/main.ts install chrome
```

**3. One click per browser, by the person.** On the extensions page it opened: turn on **Developer mode** (top right),
click **Load unpacked**, press Cmd+Shift+G and paste the folder it put on the clipboard (`~/.tabrika/app/extension`),
then on Tabrika's card click **Details** and turn on **Allow access to file URLs**. The command waits until the extension connects and says
`✓ Tabrika <version> works in Google Chrome.` For another browser: `tabrika install brave` (or `edge`).

**4. The command on the PATH.** The `tabrika` command is linked into `~/.local/bin`. If that folder is not on your PATH
(a new Mac's is not), the install says so and gives the line to add:
`echo 'export PATH="$HOME/.local/bin:$PATH"' >> ~/.zprofile`, then open a new terminal.

**5. Check.** `tabrika status` lists the connected browsers. `cd ~/.tabrika/app && node scripts/smoke.ts chrome` drives
a small page in a background tab (open, read, click, type, phone format, screenshot) and checks that your screen never
changed.
Agents see the `tabrika` skill from their next session (a session already running loads skills only when it starts).

**Installing with an agent.** Give a coding agent (Claude Code, Codex, any agent with a shell) this, and it does steps 1,
2, 4 and 5, and tells you the clicks of step 3:

> Install Tabrika on this Mac: run `npx --yes tabrika@0.24.1 guide` and follow what it prints. Ask me before you install
> anything with Homebrew, tell me the clicks to make in the browser and wait for them, add `~/.local/bin` to my PATH if
> the install says so, then run `tabrika status` and `node scripts/smoke.ts chrome` in `~/.tabrika/app`.

`npx --yes tabrika@0.24.1 guide` installs nothing: it prints the agent's steps for this computer, with its own folders
and the fingerprint of each release key the package carries (the npm page says the same). The version is pinned on
purpose: an agent runs exactly the release this README describes, never whatever npm calls the latest. The install waits up to 10 minutes for your clicks, so the agent starts it in the
background or with a longer timeout.

With `npx`, the first install takes the release keys from the npm package and runs nothing it downloaded until that
download is a release signed with one of them; with git, the first install trusts GitHub's `main`, which holds signed
releases only. From then on, the copy moves only to a release signed with a key it already holds, as
[SECURITY.md](SECURITY.md) says.

`tabrika install <browser>` (`chrome`, `brave` or `edge`) sets Tabrika up on the Mac (the relay job, the native host,
the `tabrika` command and the agents' skill), opens the browser's extensions page with the extension's folder on your
clipboard, says the three clicks a browser keeps for itself (Developer mode, Load unpacked, Allow access to file URLs),
and waits until the extension connects. Chrome refuses an extension added by a script, a flag or a policy on a Mac no
company manages, so this click is the one step left to you, once per browser. Run it again for each other browser.

**If the install stops.**

| It says                                             | Do                                                                                                                               |
| --------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| `install these first` and a `brew install` line     | Run that line, then the install line again                                                                                       |
| `agent-browser is not installed` or `is older than` | `brew install agent-browser` (or `brew upgrade agent-browser`), then the install line again                                      |
| `agent-browser is installed` and `did not start`    | Run `agent-browser --version` and read what it says; `brew reinstall agent-browser` puts a new copy, then the install line again |
| `the copy is not a signed release`                  | Nothing of it ran and it is removed; try again later, and tell us if it says so again                                            |
| `Google Chrome is not installed on this Mac`        | Install the browser, or name one you have: `tabrika install brave`                                                               |
| `tabrika: command not found` after the install      | `~/.local/bin` is not on the PATH: add the line of step 4 and open a new terminal                                                |
| It waits, and the extension never connects          | Check the three clicks of step 3, Allow access to file URLs included; it waits 10 minutes                                        |
| `the update to v… did not finish`                   | Run `tabrika update`: it finishes it. If it stops again, do what its last lines say                                              |
| `no browser is connected` later                     | Open the browser; Tabrika connects when it starts                                                                                |

**Remove.** `tabrika uninstall` lists what Tabrika put on the Mac (the relay job, the native host's entries, the
command, the skill's links, the files it writes in `~/.tabrika`, its logs); `tabrika uninstall --yes` removes them, and
the MCP server `tabrika mcp add` gave Claude Code or Codex. It waits while agents work (`--now` cuts them off) or an
update runs, keeps the relay job when the relay will not stop, and leaves anything else: a link or a file of another
program, the code folder, and the extension in each browser, as a browser lets only you remove an extension (Remove, on
Tabrika's card). It says what is left.

**Updates are automatic, and signed.** When an agent uses `tabrika`, at most every 6 hours, a folder that is a clean
checkout of `main` fetches the release tags and moves to the highest one above its own version that it can trust: its
signature must be made by a key in the `release-signers.txt` that the installed copy already holds (setup keeps it in
`~/.tabrika`, so a new tag can never bring its own key), checked by `git verify-tag`, and its commit must be on `main`.
Then it sets itself up again (install, build, relay restart), and the extension in each browser sees the newer code and
reloads itself from the folder. The tag must be that version's own (a signed tag copied under another name is
refused) and carry an SSH signature (no other kind is accepted). Each release's tag is signed by the release job, with
a key only `main` may use; a merge reaches no installed copy until its release is signed. A folder on another branch or with changes of its own (a developer's
checkout) is left alone. An update that did not finish (no network, the computer turned off) is taken up again by the next
check, its packages and its setup, before it looks for a newer release; `tabrika status` says so meanwhile. `tabrika update` updates now; the log is `~/Library/Logs/tabrika-update.log` (in `logs`, in Tabrika's folder, on Windows), with the reason
for any release left aside; `touch ~/.tabrika/no-auto-update` turns it off. An update to 0.20.0 moves the meeting point
you saved into a new file (`hubs.json`): a folder you take back to 0.19.0 yourself finds none, so save it there again.

**What reaches the browser, and the one click that may be left.** The build gives the extension's code a fingerprint
(`scripts/build-id.ts`), and the relay keeps the one of its own code. Whenever the folder holds other code than runs,
the same version or a newer one, the relay restarts on it once no agent is at work (none connected, or every one
connected but silent for 10 minutes: its connection is closed and it reconnects on its next command), and then each
browser's extension reloads itself from the folder, also only then (`chrome.runtime.reload`, the same as its Reload button; a restart of the browser is
not enough, as a browser keeps running an extension's cached code). An extension too old to reload itself (before
0.2.0, or the first 0.2.0 builds) cannot be updated from outside: the relay refuses agents in that browser, says so to
each agent, and shows a notification on your computer (at most hourly) with the one click to make on the browser's extensions
page. After that click it updates itself.

**The skill.** Setup links `skills/tabrika` into the skills folder of each coding agent on the computer (`~/.claude/skills`,
`~/.codex/skills`, `~/.agents/skills`; junctions on Windows), so every agent knows every command, the QA recipe for phone and desktop
([references/qa.md](skills/tabrika/references/qa.md)) and the rules; it follows the folder's updates.

## Install (Windows)

**1. What the PC needs.** Windows 10 (1809 or later) or Windows 11, x64; Chrome, Brave or Edge 125 or later;
[Node](https://nodejs.org) 24 or later and [Git for Windows](https://git-scm.com/download/win), each from its own
installer; and [agent-browser](https://github.com/vercel-labs/agent-browser) 0.45 or later, which the install asks for
when it is missing (`npm install --global agent-browser`).

**With Smart App Control on**, as on many new Windows 11 PCs, Windows starts only programs that are signed or that
Microsoft knows. Tabrika installs and runs, and your browser is ready for agents on another computer, by a remote link.
Agents on this PC cannot browse yet: they run agent-browser, which its makers do not sign yet, so Windows may block it.
The install says so at its end. Leave Smart App Control on.

**2. Install, one line.** In PowerShell or Git Bash. It downloads Tabrika into `%LOCALAPPDATA%\Tabrika\app`, checks that
it is a signed release before running any of it, sets it up, opens the browser and puts the extension's folder on the
clipboard:

```sh
npx tabrika install chrome
```

For another browser: `npx tabrika install edge` or `npx tabrika install brave`.

**3. Three clicks in the browser, by the person.** Windows cannot open the extensions page for you, so in the address
bar of the browser the install opened, type `chrome://extensions` (`edge://extensions` or `brave://extensions`). Turn on
**Developer mode** (top right), click **Load unpacked**, and paste the folder from the clipboard into the dialog's
address bar. Then on Tabrika's card click **Details** and turn on **Allow access to file URLs**. The command waits
until the extension connects and says `✓ Tabrika <version> works in Google Chrome.` Run the install again for each
other browser.

**4. The command on the PATH.** The install adds `%LOCALAPPDATA%\Tabrika\bin` to your own PATH (your user's, never the
whole PC's) and says so; open a new terminal. `tabrika` works the same from PowerShell and Git Bash.
In PowerShell, `tabrika` is a `.cmd` command, so an argument holding `&`, `|`, `<` or `>` (a link with a query, say)
needs a second pair of quotes: `tabrika open '"https://example.com/?a=1&b=2"'`. Git Bash needs nothing more.

**5. Check.** `tabrika status` lists the connected browsers. `node scripts/smoke.ts chrome` in
`%LOCALAPPDATA%\Tabrika\app` drives a small page in a background tab. On Windows it skips its read of the front window and says so, so watch your screen
while it runs.

**Installing with an agent.** Give a coding agent on the PC (Claude Code, Codex, any agent with a shell) this, and it does
steps 1, 2, 4 and 5, and tells you the clicks of step 3:

> Install Tabrika on this PC: run `npx --yes tabrika@0.24.1 guide` and follow what it prints. Ask me before you install
> Node, Git for Windows or anything else, start the install in the background because it waits for my clicks, tell me
> the clicks to make in the browser and wait for them, then run `tabrika status`.

The guide gives the agent this PC's own folders: the extension's folder to paste, and the full path of `tabrika` for a
shell started before the install (its PATH is the old one: `& "$env:LOCALAPPDATA\Tabrika\bin\tabrika.cmd" status` in
PowerShell). An agent never runs the install as administrator, never turns off an antivirus or unblocks files, and
never clicks in the browser for you.

**Where Tabrika lives.** In `%LOCALAPPDATA%\Tabrika`, which stays on this PC (it is not copied with a roaming profile):
`app` (the code), `bin` (the command), `logs`, and the token and state in the folder itself. Where this README says
`~/.tabrika`, Windows uses this folder. Setup gives it an access list for you and for Windows' SYSTEM account, and the
relay and the host check it each time they start.

**Starting.** The relay starts when you sign in to Windows, from your own `Run` key (no administrator, no service, no
scheduled task); at sign-in a console may show for a moment. `tabrika status` starts it when it is not running.
Setup and the relay refuse to run in an administrator window: use a normal one.

**Updates** are automatic and signed, as on the Mac (see Updates, above), with Windows' own `ssh-keygen`
checking each release's signature (Git for Windows' own on a PC where Windows has none, or one older than 8.2).

**Installing with an agent.** Give a coding agent (Claude Code, Codex, any agent with a shell) this, and it runs the
install line and tells you the clicks of step 3:

> Install Tabrika on this PC, following https://github.com/spiceopenlab/tabrika#install-windows . Run the install line,
> tell me what to type and click in the browser and wait for it, then run `tabrika status` in a new terminal.

**If your PC has a company policy.** A policy can turn off Developer mode or user-level native hosts. Tabrika then
cannot load, and the install names the policy that blocks it.

**If the install stops.**

| It says                                               | Do                                                                                                                                                                                  |
| ----------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `run this in a normal window, not as administrator`   | Close that window and run the install line in a normal PowerShell or Git Bash                                                                                                       |
| `the copy is not a signed release`                    | Nothing of it ran and it is removed; try again later, and tell us if it says so again                                                                                               |
| `Windows' Smart App Control blocks agent-browser`     | Nothing on this PC: use this browser from an agent on another computer, by a remote link. Agents here can browse once agent-browser's makers sign it                                |
| `install these first`                                 | Install what it names, then run the install line again                                                                                                                              |
| `agent-browser is installed` and `did not start`      | Run `agent-browser --version` and read what it says; `npm install --global agent-browser@latest` puts a new copy, then the install line again                                       |
| `Git for Windows' own ssh-keygen` … `does not start`  | Do what the line says: add **OpenSSH Client** in Windows' **Settings**, **Optional features**, or install Windows' updates when its own is too old; then run the install line again |
| `ssh-keygen 7.7 is too old to check a signed release` | Update Git for Windows from its own installer, then run the install line again                                                                                                      |
| The access list is named in the message               | Run `tabrika install <browser>` again: it sets the list again                                                                                                                       |
| `tabrika: command not found` after the install        | Open a new terminal: the PATH entry of step 4 reaches only programs started after it                                                                                                |
| It waits, and the extension never connects            | Check the clicks of step 3, Allow access to file URLs included; it waits 10 minutes                                                                                                 |
| `the update to v… did not finish`                     | Run `tabrika update`: it finishes it. If it stops again, do what its last lines say                                                                                                 |
| `no browser is connected` later                       | Open the browser; Tabrika connects when it starts                                                                                                                                   |

**Remove.** `tabrika uninstall` lists what Tabrika put on the PC (the relay, the native host's registry entries, the
`Run` entry, the PATH entry, the skill's links, the folders it made); `tabrika uninstall --yes` removes them, once no
update runs. The extension in each browser stays until you remove it on the browser's extensions page (Remove, on
Tabrika's card).

## Use

```sh
tabrika open https://mail.google.com
tabrika snapshot -i
tabrika click @e3
tabrika download '#export' ~/reports/   # clicks, waits for the browser to save the file, copies it there
tabrika upload '#file' ./report.pdf     # puts the file in the form's file field
tabrika done          # closes your tabs and ends your session
```

Any agent-browser command works after `tabrika`. `tabrika download` replaces agent-browser's own, which refuses a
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
the browser to the front for a second or two (see the known limits below).

| Variable             | Effect                                                                                                                                    |
| -------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| `TABRIKA_AGENT`      | The agent's name. Give each parallel subagent its own. By default it comes from the Claude Code session, the terminal pane or the folder. |
| `TABRIKA_TABS=all`   | The agent sees and can use your open tabs too, not only its own.                                                                          |
| `TABRIKA_BROWSER`    | The browser or profile to use when several are connected, by any part of its name that only it has: `brave`, `edge`, a profile's account. |
| `TABRIKA_PACE`       | `polite` spaces the agent's page loads of one site 3 s apart (shared by every polite agent). The default, `fast`, loads at once.          |
| `TABRIKA_TOKEN_FILE` | A paired agent's token file (below): the agent works with it alone, never with `~/.tabrika/token`.                                        |

### Modes

- **Commands** (`tabrika <command>`), the fastest: a snapshot lists the page's elements with refs, a command acts on
  one, about 150 to 200 ms a click.
- **Screenshot, then act:** `tabrika screenshot --annotate <file>.png` numbers the page's elements on the picture
  (`[N]` is ref `@eN`), for what a snapshot does not list (a canvas, a chart); `mouse` acts at coordinates.
- **MCP:** `tabrika mcp` serves the same commands as `browser_*` tools over stdio, on this computer only, with the
  `@modelcontextprotocol/sdk` (and zod, the schema library it requires); `tabrika mcp add claude` or `tabrika mcp add
  codex` adds it to that tool. Each server is an agent of its own, and closes its tabs when it stops. A client of it may
  have no shell, so it gets the web and nothing of the computer: web addresses only, downloads into a new folder of the
  server's own, and from `browser_run` only page actions and reads, with no launch flag.
- **Profiles:** each browser profile with Tabrika is a browser of its own, named by the account it is signed in to
  (`Google Chrome (you@example.com)`), and `tabrika status` shows that name to the agent. `TABRIKA_BROWSER` picks one by
  any part of its name; a word several share (`chrome` with two Chrome profiles) picks none. `tabrika install chrome
  --profile "Profile 1"` adds Tabrika to another profile.
- **Pace:** fast or polite (above). Every agent leaves a site alone when it answers "too many requests" (429, or 503 with
  Retry-After), for the time it gives or 30 s doubling; a load in that time fails with how long is left.

### The Tabrika page: who is at work, and Stop

Click the Tabrika icon: the browser's side panel opens with the agents of this profile, what each may do, and what waits for you (0.19.0). For
the same page in a tab, right-click the icon and choose **Open Tabrika**; a browser with no side panel opens the tab by
itself. All of it is on one page (0.20.1), with **Settings** behind the link at the top:

- **What waits for you:** an agent's first change on a site, with **Allow changes** and **Keep it read-only**, how long
  it still waits, and the hub it came through when you have several. It stays at the top, over the settings too.
- **Working now:** each paired agent, the sites it changes or reads, until when, the phone it was allowed from if it was,
  and **Stop**, which ends it at once and closes its tabs. An agent on this computer shows while it drives a tab; its **Stop** forgets its name, so it must ask
  you again. **Stop all**, from two agents on, stops every one of them.
- **Who may ask to use this browser:** the agents on this computer, always, and each hub you saved, with its switch for
  this browser profile alone ([a meeting point of your own](#a-meeting-point-of-your-own)).
- **Allowed before:** the agents whose key you saved and the names you allowed on this computer that are not at work,
  each with **Forget**.
- **Settings:** a name for this browser (40 characters at most; this page and the phones you added show it, and no phone
  is told the account your browser is signed in to), the check when you allow an agent, **Hubs** with **Add a hub**, **Rename** and **Remove**, **Phones and
  other browsers** (0.21.0; [how to add one](#a-meeting-point-of-your-own)), and Tabrika's version.

The page does what the icon's menu and the cards do, and nothing more. When Tabrika's program does not answer, it says so
and what to run, and shows no agent as if it were at work.

The icon's badge says how many asks wait for you; with none, a dot while an agent works; else nothing.

### A new agent on this computer: one click

Agents on your own computer need no pairing, but the first time a name connects with the relay token, the browser asks
you once: the extension opens its own page in a new tab, "A program on this computer wants to use your browser as
claude-1", with **Allow** and **Refuse**, which answer a moment after the page shows. Until you click, the agent is
answered `tabrika: allow claude-1 in the browser` and tries again; Refuse, or no answer in 2 minutes, refuses it, and
that name is refused for 10 minutes with no new page. The browser asks about one name at a time: others wait their
turn. A name that asks for every tab (`TABRIKA_TABS=all`) asks once more. Each browser profile keeps the names you
allowed; the Tabrika icon's menu (right click) lists them with **Forget**, which also ends that name's connections at
once, and a forgotten name asks again. Commands that do not drive the browser (`tabrika status`, `tabrika pairings`,
`tabrika unpair`, `tabrika stop`, `tabrika meeting-point`) ask nothing. `tabrika done` and `tabrika downloads` ask
nothing either, and work only for a name you allowed (or a live pairing's); for any other name they are refused, with
the reason.

### Pairing: one browser profile for one agent, on your click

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
([below](#a-meeting-point-of-your-own)). Your browser carries along the part of the link that says who asks for what; no
server is sent it. Pressed in a browser that has Tabrika, because the page was open before Tabrika started, the button
opens Tabrika's own page.

#### Site limits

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
  (below), and from 0.24.0 the device can tell you with that page closed. The first answer counts, wherever you give it.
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

[SECURITY.md](SECURITY.md) says what these rules do not hold.

#### An agent on this computer

```sh
tabrika pair my-agent --read example.com --write mail.example.com --for 2h --token-file ~/my-agent/tabrika.json   # prints http://127.0.0.1:<port>/pair/...
TABRIKA_TOKEN_FILE=~/my-agent/tabrika.json tabrika open https://mail.example.com
```

`--expect <browser>` ends the pairing at once when it is allowed in another browser than the one named.

#### An agent on another computer

Both computers need Tabrika 0.11.0 or later: a remote link names its sites, and an older Tabrika there reads none, so
it pairs nothing (`tabrika: the browser could not open this link as sent (changed, or a Tabrika older than 0.11.0
there)`; `tabrika update` brings it level). Both should have 0.12.0, which adds known agents (below): with one side
older, the pairing still works, but the browser shows the "older" card or the agent prints
`tabrika: this pairing is not bound to a key` (that older check is weaker; `--require-keys` refuses it, below). A 0.12 relay also refuses a remote link opened in an extension older than 0.12.0; on
one computer they update together, so this lasts only until the extension reloads itself. The two ends meet through a **meeting point**, a small service on the
internet that passes encrypted bytes between them and cannot read them. Tabrika has no meeting point of its own: you
deploy yours once (below), and tell the agent its address. On the agent's computer:

```sh
tabrika pair my-agent --remote tabrika.example.com --read example.com --write mail.example.com --for 2h --token-file ~/my-agent/tabrika.json   # prints https://tabrika.example.com/pair/...
TABRIKA_TOKEN_FILE=~/my-agent/tabrika.json tabrika open https://mail.example.com
```

`--require-keys` makes the agent refuse a browser whose Tabrika is older than 0.12.0, which cannot prove its key
(`tabrika: the browser's Tabrika is older than 0.12.0 and cannot prove its key; ask the person to update it, or pair
without --require-keys`). Without it, a 0.12 agent still pairs with an older browser, with no key proof and with the
weaker number check of 0.11.0, which a party in the middle that holds the link could match (see SECURITY.md).
`TABRIKA_MEETING_POINT=tabrika.example.com` gives `--remote` its address when none follows it. Send the link in a
private message, never a shared channel: someone who reads it first could answer it in your place. The code you type at
first contact is what catches that, and the agent trusts a browser only when you say you typed it (below). The link carries the sites, and an edited list never pairs. On the agent's computer, `tabrika tunnel` runs by itself while the agent works and needs nothing
but the token file.

`tabrika pair --remote` waits up to 22 minutes in all. An agent that cannot read a command's output while it runs
starts it in the background, sends the link, then reads the code from `<token file>.check` (mode 600, removed when
the command ends; written only when a code is asked, so never for a known agent) and tells it to you. A Refuse reaches it at once (`tabrika: the person refused`, exit 3); stopped by
SIGTERM, SIGINT or SIGHUP, it ends the link at the meeting point before it exits.

#### Known agents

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
  `tabrika keys trust <fingerprint>` (the command that pairs prints the line). Pass `--skip-known-code` only for an
  agent you set up to skip the code.
- **A pairing is bound to the key that made it.** The token file records which key (`keyRef`), and every connection must
  prove it, so a copy of the token file on another computer connects nothing; you are notified once ("Someone tried to
  use my-agent's access from another computer. It was refused.") the first time that happens.
- **Forget.** Right click the Tabrika icon and choose **Forget my-agent (ends its access now)**: its pairing ends, its
  tabs close, and a card still open for it can pair nothing. It can pair again only as a new agent, with a code.

What the agent prints, new with 0.12.0:

| It says                                                                                                    | It means                                                                                               |
| ---------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| `tabrika: a browser this agent has not paired with: use it only once the person says …`                    | A browser key it has not met: after you say you typed the code, run `tabrika keys trust <fingerprint>` |
| `tabrika: the browser knows my-agent's key and my-agent trusts it: the person clicks Allow, with no code.` | A known pair with `--skip-known-code`: two clicks                                                      |
| `tabrika: this pairing is not bound to a key`                                                              | The browser's Tabrika is older than 0.12.0: the older, weaker number check, no key                     |
| `tabrika: the browser's Tabrika is older than 0.12.0 and cannot prove its key; …`                          | Only with `--require-keys`: nothing is paired; update the browser, or pair without the option          |
| `tabrika: <file> can be read by others: chmod 600 it`                                                      | The key file is open to others: fix its mode (on Windows, its access list)                             |
| `tabrika: <socket> can be reached by others`                                                               | The signer's socket must be mode 600 in a folder of mode 700 that you own                              |
| `tabrika: the key signer's signature does not verify`                                                      | The signer signed something else than asked: nothing is paired                                         |
| `tabrika: the key signer gave another key than this pairing's`                                             | A later connection met another key than the pairing's: refused                                         |
| `tabrika: this pairing is bound to the key it was made with, and this connection did not prove it`         | The token file is used without its key: refused                                                        |
| `tabrika: this agent trusts that browser now`                                                              | `tabrika keys trust` took                                                                              |

#### A meeting point of your own

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/spiceopenlab/tabrika/tree/main/broker)

1. Click the button, sign in to Cloudflare and click **Deploy**. The meeting point (broker/) runs on your own account,
   on the Workers Free plan, at `tabrika-pair.<your account>.workers.dev`.
2. Optional: give it a name of yours. In Cloudflare, open the Worker, then Settings, Domains & Routes, Add, Custom
   domain, and type a name in one of your domains, such as `tabrika.example.com`.
3. On the computer whose browser the agents will use:

   ```sh
   tabrika meeting-point tabrika.example.com   # checks that it answers, then saves it
   ```

Your browsers then take remote links on the addresses saved here only. `tabrika meeting-point` shows them; with one
saved, `tabrika meeting-point --off` turns remote pairing off. broker/README.md has the terminal way and the details.

**Before you add a phone or another browser (0.21.0)**, the meeting point needs a sign-in by email, which whoever
deployed it sets once in Cloudflare: [broker/README.md](broker/README.md) has each step. Until then it pairs as before
and answers no device.

**Deployed before 0.22.0?** A link opened on a phone has no **Allow from this device** there until whoever runs the
meeting point deploys it once more: two commands, no setting to change, and the phones you added stay
([broker/README.md](broker/README.md#update-a-hub-you-deployed-before-0240)). Until then everything else works as before.
One from before 0.24.0 needs the same for the notifications on a phone (below).

**Adding a phone or another browser (0.21.0).** You add it to a hub once, and it can then allow an agent from where you
are (0.22.0, below). Tabrika's page lists them under **Phones and other browsers**, for the hubs that are on in this
browser, with the day each was added and last used:

1. **Add a device.** Your computer asks for Touch ID, your password or Windows Hello, then the page shows a QR code and
   **Copy the link**. They work for 5 minutes, and for one device.
2. On the phone, scan the code and sign in by email. In another browser, open the link. The page there makes a passkey
   with Face ID, Touch ID or Windows Hello, then shows a code like `482 915`.
3. Type that code on Tabrika's page, look at the device's name and email, and click **Add this device**.

- You may close Tabrika's page meanwhile: opened again, it shows the same invite. **Cancel**, a third wrong code, a fourth
  device that asks, or Tabrika stopping ends it. **Try again** makes a new one.
- In your other browser profiles the page asks about that device once: **Yes, here too**, which asks your computer again,
  or **Not here**.
- **Remove** takes it out of every browser of this computer at once. It names the agents that phone allowed here, with one
  tick to stop them too, on at first, which also counts for your other browsers. The passkey stays on the phone, among its
  passwords: delete it there.
- Switching a hub off in a browser makes that browser forget the hub's devices. Your other browsers keep them.
- **Its hub no longer knows this computer** means the server lost what it kept, or was set up again: remove the device,
  then add it again.

**Allowing an agent from a phone (0.22.0).** Open the agent's link on a phone or a browser you added, and press **Allow
from this device**. Confirm it is you with Face ID, Touch ID or Windows Hello, read what the agent asks, choose its sites
and its time as you would on the computer, and allow it in one of your browsers. Your computer asks nothing: the phone's
own check stands for it.

- That browser must be open, hold that phone and have the hub on. It gives the agent what you allowed on the phone, on no
  site its link did not ask, and checks both itself ([SECURITY.md](SECURITY.md)).
- A phone allows only the agents that browser already knows. To let it allow a new one too, switch on **New agents may be
  allowed from a device**, under your devices in Settings. It is off at first, for each hub and in each browser, and your
  computer asks for Touch ID, your password or Windows Hello before it goes on. You then type the new agent's code on
  the phone. It goes off again when you switch the hub off there, or remove the last device of that hub.
- An agent allowed so says **Allowed from** and the phone's name under **Working now**, and **Stop** ends it as any other.

**What the phone shows (0.22.0).** Nothing of your computer until you confirmed it is you, and then the question your
computer would show, with the sentence beside **Allow** that says what that click gives.

- Each Allow takes one more look at your face, your finger or its code. If what is asked changes meanwhile, nothing is sent
  and the page says so.
- An agent's first change on a site is asked once more, on the computer and here, unless you ticked **Skip the second
  question** (next part).
- With several browsers open, you pick the one that takes it. When none of them can, the page says to open the link on the
  computer.
- Allowed, it says until when, with **Stop it now**. Answered in another place, over, or refused, it says that.
- With your computer asleep it waits and goes on by itself. After the phone slept, or 10 minutes, it asks you to confirm
  again.
- Open `/device` at the meeting point's address, with no link, to see the agents that wait and those that work, each with
  **Stop**, and your devices, each other one with **Remove**. The agents a device allowed go on when you remove it there.

**An agent's first change, on the phone (0.23.0).** When an agent you allowed on that phone first tries to change
something on a site, the phone's page shows a card at the top: which agent, which site, in which of your browsers, and
until when it could then act as you there.

- **Allow changes** asks for your face, your finger or your code, and opens that one site to that agent, as the same
  button on the computer does. **Keep it read-only** asks for nothing. Your computer's own check at Allow is not asked too:
  the phone's stands for it.
- It is on the page at the meeting point's `/device` address. The question waits 5 minutes, and the agent is told how it
  ended. From 0.24.0 the phone can tell you that it is there (next part).
- It is on your computer at the same time. Answered there first, the card on the phone says so, and the other way round.
- Only the device that allowed the agent shows it. An agent you allowed on the computer asks there alone.
- It needs 0.23.0 on the computer and at the meeting point. With an older one the phone shows no card, and your computer
  asks as before.

**A notification on the phone when an agent waits (0.24.0).** Open `/device` at the meeting point's address on the
phone, and under **Notifications** switch on **Tell me when an agent is waiting**. The phone then tells you when a link
it may answer, or the first change of an agent it allowed, waits for you and you are not looking at that page. Tap it:
the page opens, and you confirm it is you as always.

- It says "An agent is waiting for your answer", and never which agent or which site: whoever sees the phone's lock
  screen reads no more than that, beside Tabrika's name or the meeting point's address.
- **On an iPhone or an iPad**, it needs iOS or iPadOS 16.4 or later, and the page on your Home Screen: tap **Share**,
  then **Add to Home Screen**. Open Tabrika from there: the Home Screen keeps its own sign-in, so the first time it has
  you sign in and confirm it is you again, and the switch is there. The page in Safari says so in place of the switch,
  and one opened from the Home Screen of an older system says to update it.
- It comes once an agent has waited 10 seconds with no answer. A phone gets one every 30 seconds at most, for all that
  waits, and none for what you had in front of you on that page.
- It is off at first, on every device. A device in the lists of two of your computers has it once for each: the page
  turns it on for the computer it opened with.
- The same switch turns it off, and it stays off: no page of that browser turns it on again by itself, after a reload
  or in another tab. If you blocked the notifications of that page, it says so: allow them in the phone's own settings
  first; while they are blocked, the switch still turns off an address the phone kept. A device you remove gets none.
- When the phone's browser replaces its address by itself, your computer has the new one the next time you open the
  page. None comes until then.
- Your computer sends it, so it has to be awake, with the browser that has Tabrika open. It goes encrypted through the
  service that the phone's browser uses for notifications: Apple's, Google's, Mozilla's or Microsoft's, and no other.
  The meeting point is not on the way ([SECURITY.md](SECURITY.md)).
- It needs 0.24.0 on the computer and at the meeting point. With an older one the page has no **Notifications**, and the
  rest works as before.

**Several, kept apart (0.20.0).** Tabrika's own page calls a meeting point a **hub**: they are the same thing. Save one
for work and one for yourself, each deployed on its own account, up to 20, each with a name of 1 to 40 characters:

```sh
tabrika meeting-point tabrika.example.com --name Work
tabrika meeting-point personal.example.net --name Personal
tabrika meeting-point                              # lists them, name and address
tabrika meeting-point --off personal.example.net   # removes that one; with several saved, --off needs the address
```

- The first one you save is on in each browser profile. A later one saved by this command is off until you switch it
  on, in Tabrika's own page (click its icon) in each profile that should take its links.
- An address is one hub, however you type it: save it again with another `--name` to rename it.
- Removing one ends the pairings made through it and closes their tabs, and ends the links of it that wait; the others
  go on. Before 0.20.0 a pairing outlived `--off`. The server itself stays on its account until you delete it there.
- The page does the same as the command: Settings, then **Add a hub**, **Rename** or **Remove**. An address that does not
  answer is not saved, and what you typed stays. A second or later hub added there is on in that browser at once, and
  off in your others.
- **On or off, in each browser.** So the work profile can take the work hub's links and the personal one its own. A link
  of a hub that is off opens a page that says so, with a button to that hub's switch, and Tabrika sends the hub nothing.
  Switching a hub off stops its agents in that browser, as Stop does; your other hubs and the agents on this computer
  go on.
- **Forget** is about the agent, not one hub: its access through every hub ends, and it shows its code the next time.
- No hub learns that you saved another ([SECURITY.md](SECURITY.md)).
- They are kept in `~/.tabrika/hubs.json`. A list Tabrika cannot read is renamed beside it (`hubs.json.damaged-…`),
  never deleted, and the command says so: save your hubs again.
- The phones and other browsers you add to them (0.21.0) are kept in `~/.tabrika/devices.json`, which only you can read,
  up to 10 for each hub. Removing a hub removes its devices; renaming it keeps them. One that was not used for 90 days is
  removed by itself (0.22.0). A list Tabrika cannot read is renamed beside it in the same way, and the relay's log says
  so: add them again.

### When the connection drops

An agent's work lives in the relay, not in its connection, as a terminal multiplexer keeps a shell. When the browser
ends the debugging of an agent's tab (another extension's frame, each new page with a grammar checker on), the
extension attaches again, up to ten times with growing waits; a page that drops it more than 20 times in a minute is
left to the other extension (above), and a reload or another page starts the count over. When the relay or a browser restarts, the agent's next
command reconnects, up to ten times (about 30 s), to the browser it works in; the relay gives its tabs back the look
it set (phone or desktop format, colours, user agent), kept in `~/.tabrika/memory.json`, and runs again a command that
only reads or never reached the page. A click or a key that may have reached the page is never repeated: the agent is
told to check the page. An update restarts the relay only once no agent is at work (none connected, or all silent for
10 minutes).

## Security model

**Who can drive your browser:** any program running as you that can read `~/.tabrika/token`. The relay listens on
127.0.0.1 only. It refuses requests from web pages (they send an `Origin` header) and through other host names (DNS
rebinding). Before the CLI sends the token, the relay must prove it holds it, so a program that took the relay's port
gets nothing. The folder `~/.tabrika` and the relay's socket are private to you. On Windows the folder is `%LOCALAPPDATA%\Tabrika`,
with an access list that names you and SYSTEM, and the extension's link is a port on 127.0.0.1 that the host and the
relay each prove they hold the token on before any message passes; [SECURITY.md](SECURITY.md) says what that holds.

**What an agent can do:** whatever a script on the page can do, in the tabs it sees. By default that is only the tabs it
opened; with `TABRIKA_TABS=all`, every tab. That includes reading the page, any cookie a page script can read, and
from 0.16.0 the browser's cookies and site data through DevTools, with no value for a sign-in (`HttpOnly`) cookie.
These defaults are kept by the `tabrika` command and the MCP server, not against a program that holds the token: it
can ask for every tab. What it cannot do without you is use a name the browser profile has not allowed: a new name, and
a name's first ask for every tab, wait for your click on the extension's own page (above). A name you allowed is
answered at once, so a program that can read the token could still use a name you allowed for another; Forget it from
the Tabrika icon's menu. Through the `tabrika` command an agent may open local `file:`
pages and upload any file you can read, as an agent with a shell could; the MCP server's agents reach only the web.

**What the relay runs, refuses or ignores**, whatever the agent asks:

- it runs only the DevTools methods on its allow list (`src/relay/policy.ts`), the ones agent-browser sends for its
  commands, and refuses any other by name;
- it refuses turning off certificate checks, and changing site permissions but to a paired agent on its own sites
  (0.18.0); it hides the value of a sign-in (`HttpOnly`) cookie, but from a paired agent on a Write site whose first
  change you allowed (0.18.0); and it takes cookie headers out of the network events an agent gets and of the headers it
  sets;
- for an agent limited to the web (the MCP server's), it refuses any address but http, https and about:blank, and
  putting a file of the computer in a form; a paired agent is held to its sites instead, and puts in a form only a file
  it sent with `tabrika upload` (from 0.15.0);
- it ignores bringing a window or tab to the front, resizing or closing windows, changing where downloads are saved, for
  every agent, a paired one included;
- it refuses closing a tab the agent did not open.

These are guardrails against a confused or misled agent, not a security boundary: an agent that holds the token can
still run JavaScript in the tabs it sees.

**A paired agent** (above) holds no relay token: its pairing's token works only for its own agent name, in the browser
profile where you clicked Allow, on its own tabs, on the sites you kept (Read or Write each, a Write site's first change
waiting for your Allow) and off your own computer's and network's addresses, until the pairing ends; there it runs what
an agent with the relay token runs, but a trace; once it ends, its connection is cut and nothing more it sends runs. Anyone on the computer may ask for a link; only a
trusted click on the extension's page answers it, never a click sent by a script, and no agent may open that page or a
pairing link: the page never shows in a tab an agent owned, attached to or opened, nor in one such a tab opened, and the
relay refuses the browser's WebAuthn methods to every agent. An agent that can click for you (macOS automation such as System Events) could still allow its own link:
the notification at every Allow shows a pairing you did not make. The relay keeps only hashes of the link's code, the
asker's claim and the token, in `~/.tabrika/pairings.json`.

**A remote pairing** also goes through the meeting point, which sees when and from where each end connects and how many
bytes pass, never what: the two ends talk TLS with a key made from the link's code, then with their own key K. The
6-digit code, made by commit and reveal, is what stops a meeting point in the middle: you type it at an agent's first
contact, and the relay serves nothing until you click Allow. A known agent proves the same key as at first contact; that
does not say who holds it (SECURITY.md). The relay keeps K and its seat's secret in `~/.tabrika/pairings.json` (mode 600), as the agent keeps its side in its token file.

**Updates** are signed releases only (Install, above). **Report a security problem** privately, as
[SECURITY.md](SECURITY.md) says.

**What you see:** while an agent works, the browser shows its "started debugging this browser" bar. It goes when no
agent is attached to any tab.

## Limits

- **New windows:** in an agent's tab, `window.open` returns `null` and the page opens in a background tab with no
  `window.opener`. Sign-in flows that rely on a popup talking back to its opener fail there.
- **Your own tabs with another extension's frame:** with `TABRIKA_TABS=all`, an agent cannot attach to one of your
  tabs that holds another extension's frame, and loses it when one appears: Tabrika never changes your pages.
- **A new page costs one reattach** when a grammar checker or a password manager puts its frame in every page: the frame
  comes in before Tabrika's remover is back in the new page. The agent does not see it (its command waits for the
  attach), but the browser's debugging bar may flicker.
- **A page that keeps putting another extension's frame back is left to it:** past 20 drops on one page in a minute
  (often your password manager on a sign-in or confirm page), Tabrika stops taking that page's frames out, so the
  frame is yours to use, and the agent's next failing command says which extension it is. An agent then asks you to
  do that step in your own tab and opens the page again in a new one.
- **A download is found by its address:** the browser's list of downloads does not say which tab started one, so the
  file of an agent's download is the newest one saved from the same address since it started. A download of yours from
  that same address in the same seconds could be taken for it.
- **A download can take the front for a second or two:** in Chrome 159 on macOS, 3 of 4 test downloads in an agent's
  background tab brought Chrome to the front for 1 to 2 s, then your app took it back by itself (17 Dec 2026). The
  downloads bubble is quiet during an agent's download (the relay's log says so at each one), so something else in the
  browser does it; the cause is not found yet. Keep typing in another app in mind while an agent downloads.
- **Only Chromium browsers.** Safari and Firefox need other routes.
- **Tested with agent-browser.** Playwright and Puppeteer expect browser contexts and browser-wide auto-attach, which
  the relay does not emulate yet.
- **macOS, and Windows 10 (1809 or later) and 11 on x64.** Windows on ARM works only through x64 emulation, which is untested.
  There is no Linux build.

## Develop

```sh
pnpm check            # typecheck, lint, and the versions agree
pnpm test             # relay, protocol, update, version and setup tests, against a fake extension
pnpm smoke chrome     # drive a small page in a connected browser (chrome, brave, edge): open, read, click, type,
                      # phone format, screenshot, done; the app at the front stays the same
pnpm run relay        # run the relay in the foreground (on macOS, stop the launchd job first)
```

The logo, a window and a cursor, is our own drawing in `extension/icons/tabrika.svg` (no emoji set's art). After changing it, `pnpm icons` renders the extension's PNGs (needs
ImageMagick).

**Versions.** One version, `major.minor.patch`, in `package.json` and the extension's manifest, each described in
[CHANGELOG.md](CHANGELOG.md). A change that ships code (`src`, `extension`, `skills`) comes with a new one: `pnpm run bump
patch` for a fix, `minor` for a feature, `major` for a change that breaks how agents use Tabrika; it writes both files and
the changelog section from the `feat:`, `fix:` and `perf:` commits since the last tag (read it before you commit). CI
refuses a pull request that ships code with its base's version, and gives each new version on main its signed tag
(`v0.4.0`) and its GitHub release. `tabrika version` prints the folder's version, the relay's and each browser's extension's; when one
differs, `tabrika status` says how it comes level: the relay restarts itself and the extension reloads itself once no agent
works, and it asks you for something only where one cannot (a relay from before 0.2.0 needs `tabrika install
chrome` again).

The relay logs to `~/Library/Logs/tabrika-relay.log` on macOS, and to `logs` in Tabrika's folder on Windows.
On macOS, `kill -USR1 <relay pid>` turns on logging of each command.

**This repository holds the releases**, one commit and one signed tag each, copied from the repository Tabrika is
developed in. Open an issue for a bug, a question or a method an agent needs; a pull request is welcome as a proposal,
and what it changes comes back in the next release.

## Credits

The design, a Chrome extension relaying `chrome.debugger` to CDP clients, follows Microsoft's
[Playwright browser extension](https://github.com/microsoft/playwright/tree/main/packages/extension) (Apache-2.0). Tabrika's code is its own.

## Licence

MIT, © 2026 SPICE Finance Ltd: [LICENSE.md](LICENSE.md).
