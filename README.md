<p align="center"><img src="extension/icons/tabrika.svg" width="112" alt="Tabrika: a window and a cursor"></p>

<h1 align="center">Tabrika</h1>

<p align="center">Let AI agents use your own browser, with your sign-ins, in background tabs.</p>

Agents drive it with [agent-browser](https://github.com/vercel-labs/agent-browser). Tabrika gives them your running
Chrome, Brave or Edge instead of a fresh browser, and keeps their work out of your way. It runs on macOS and on
Windows 10 and 11.

- **Your environment:** your cookies and sessions, in your own browser profile. Nothing is copied.
- **In the background:** agents work in their own tabs, all in one collapsed purple tab group titled Tabrika per window, one
  short name's width in your tab strip. Nothing comes to the front, and links a page opens in a new tab open behind your work.
  Drag a tab out of the group and it is yours again: no agent sees it. A new tab you open while an agent's tab is the
  active one (Cmd+T, Ctrl+T or +, or a link you click in another program) is yours: it opens outside the group.
- **At full speed:** an agent's tabs render as if they were on screen, so a click takes milliseconds, not the seconds
  Chrome gives a hidden tab. The page believes it has focus. Your own tabs are left alone unless you ask for one.
- **No prompt per run:** you load the extension once, and from then on every agent on this computer may use that
  browser, the tabs you opened too. Prefer to be asked about each one first? Switch **This computer** off. An agent
  elsewhere asks by a link you allow ([Pairing](#pairing), below).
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

You need Chrome, Brave or Edge 128 or later, and three tools. With [Homebrew](https://brew.sh):

```sh
brew install git node agent-browser
```

1. **Install.** This line first checks the Mac and says at once all that is missing:

   ```sh
   npx --yes tabrika@0.32.1 install chrome
   ```

2. **Make the clicks it shows** on the browser's extensions page: turn on **Developer mode**, and leave it on; click **Load
   unpacked** and paste the folder; in **Details**, turn on **Allow access to file URLs**.
3. **Open a first page** with the two lines it prints at its end. After a new install nothing asks you: every agent on this
   computer may use this browser, until you switch off **This computer** on Tabrika's page. If it does ask, click **Allow**
   and run the first line again. If no web page loads, restart the browser once.

For Brave or Edge, write `brave` or `edge` in place of `chrome`. If it stops, it says what to do and the line to run
again. [Everything else](docs/install-macos.md): each step, each message, how to remove it.

## Install (Windows)

You need Windows 10 (1809 or later) or 11, x64; Chrome, Brave or Edge 128 or later; [Node](https://nodejs.org) 24 or later
and [Git for Windows](https://git-scm.com/download/win), each from its own installer. Then, in Windows PowerShell from the
Start menu (a plain click, never as administrator):

```powershell
npm.cmd install --global agent-browser
```

1. **Install.** This line first checks the PC and says at once all that is missing:

   ```powershell
   npx.cmd --yes tabrika@0.32.1 install chrome
   ```

2. **Make the clicks it shows** in the browser: type `chrome://extensions` in the address bar; turn on **Developer mode**,
   and leave it on; click **Load unpacked** and paste the folder; in **Details**, turn on **Allow access to file URLs**.
3. **Open a first page** with the two lines it prints at its end. After a new install nothing asks you: every agent on this
   computer may use this browser, until you switch off **This computer** on Tabrika's page. If it does ask, click **Allow**
   and run the first line again. If no web page loads, restart the browser once.

For Edge or Brave, write `edge` or `brave` in place of `chrome`. If it stops, it says what to do and the line to run
again. [Everything else](docs/install-windows.md): each step, each message, the Claude desktop app, Smart App Control, how
to remove it.

## Install with an agent

Give this to a coding agent (Claude Code, Codex, any agent with a shell), on a Mac or on Windows:

> Install Tabrika on this computer: run `npx --yes tabrika@0.32.1 guide` (`npx.cmd` for `npx` in PowerShell) and follow
> what it prints. Ask me before you install anything else, tell me the clicks to make in the browser, and wait for them.

The guide installs nothing: it prints the steps for this computer, with its own folders.

## Updates

They are automatic, and signed: a copy moves only to a release signed with a key it already holds.
`tabrika update` updates now. [How it works, and how to turn it off](docs/updates.md).

## Use

```sh
tabrika open https://mail.google.com
tabrika snapshot -i
tabrika click '@e3'                     # a ref from the snapshot
tabrika download '#export' ~/reports/   # clicks, waits for the browser to save the file, copies it there
tabrika upload '#file' ./report.pdf     # puts the file in the form's file field
tabrika done          # closes your tabs and ends your session
```

Any agent-browser command works after `tabrika`. In PowerShell the command is `tabrika.cmd`, and a ref goes in quotes:
`tabrika.cmd click '@e3'` ([more](docs/use.md#in-powershell)). When `tabrika` is not found, open a new terminal; on a Mac,
`~/.local/bin` must be on your PATH ([the line that adds it](docs/install-macos.md#the-command-on-the-path)).

- **An agent comes through a hub.** **This computer** is the first, there from the install, for every agent on this
  computer. A [hub you deploy](docs/meeting-point.md) is for agents on other computers and for your phones. Tabrika's
  page (click its icon) lists them together, each with its switch.
- **This computer is on after a new install:** every program on this computer that uses Tabrika may use the browser, in
  any folder and in the tabs you opened too, and nothing asks you. Only an agent you stopped still asks. An update keeps
  your setting. [What it gives](docs/use.md#this-computer-the-first-hub).
- **A hub you deploy gives less:** a link you allow for each agent, the sites you keep, read-only until you allow
  changes, never the tabs you opened, and an end. Settings shows both side by side.
- **Switched off, This computer lets each agent ask first.** A tab asks you, "Claude Code wants to use your browser, in my-app": click
  **Allow** within 2 minutes, then the agent runs its command again. Every session of that tool in that folder is then
  let in, until you choose **Forget** on Tabrika's page or in its icon's menu.
  [What one Allow covers](docs/use.md#a-new-agent-on-this-computer-one-click).
- **Who is at work, and Stop:** click the Tabrika icon.
- **Several browsers or profiles:** `TABRIKA_BROWSER` picks one, by any part of its name that only it has.

[More on using it](docs/use.md): downloads and uploads, the settings, the modes (commands, screenshots, MCP), the Tabrika
page, what happens when the connection drops.

### Pairing

An agent on another computer, or one in a sandbox that cannot read `~/.tabrika`, asks for a link instead. You open it in
the browser profile it may use, keep the sites you want, Read or Write each, and click **Allow**. The agent then works on
those sites only, in its own tabs, until the time runs out or you end it. [How pairing works](docs/pairing.md): what the
agent gets, the site limits, known agents, the messages.

### A meeting point of your own

An agent on another computer reaches your browser through a meeting point, a small service that passes encrypted bytes and
cannot read them. Tabrika has none of its own: you deploy yours once, on your own Cloudflare account.

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/spiceopenlab/tabrika/tree/main/broker)

Then, on the computer whose browser the agents will use:

```sh
tabrika meeting-point tabrika.example.com   # checks that it answers, then saves it
```

[Each step, and more](docs/meeting-point.md): a name of yours, several meeting points (Tabrika's page calls each a hub),
allowing an agent from your phone.

## Security model

**Who can drive your browser:** any program running as you that can read `~/.tabrika/token`. The relay listens on
127.0.0.1 only. It refuses requests from web pages (they send an `Origin` header) and through other host names (DNS
rebinding). Before the CLI sends the token, the relay must prove it holds it, so a program that took the relay's port
gets nothing. The folder `~/.tabrika` and the relay's socket are private to you. On Windows the folder is `%LOCALAPPDATA%\Tabrika`,
with an access list that names you and SYSTEM, and the extension's link is a port on 127.0.0.1 that the host and the
relay each prove they hold the token on before any message passes; [SECURITY.md](SECURITY.md) says what that holds.

**What an agent can do:** whatever a script on the page can do, in the tabs it sees. By default that is only the tabs it
opened; with `TABRIKA_TABS=all`, every tab. That includes reading the page, any cookie a page script can read, and from
0.16.0 the browser's cookies and site data through DevTools, with no value for a sign-in (`HttpOnly`) cookie. These
defaults are kept by the `tabrika` command and the MCP server, not against a program that holds the token: it can ask
for every tab. While **This computer** is on, as it is after a new install, any program running as you that can read the
token uses the browser, the tabs you opened too (0.32.0), with no click of yours; only a name you stopped waits for your
click on the extension's own page ([Use](#use), above). While **Tabs you opened** is off in Settings, a name you did not
allow them waits for you as well. With This computer off, so do a tool in a new folder and a new name. What you allowed
is answered at once, and the tool, the folder and the name are what the program says
of itself, not proven: one that can read the token could say it is a tool in a folder you allowed. Forget what you no
longer use, on Tabrika's page or in its icon's menu. Through the `tabrika` command an agent may open local `file:` pages
and upload any file you can read, as an agent with a shell could; the MCP server's agents reach only the web.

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

**A paired agent** ([docs/pairing.md](docs/pairing.md)) holds no relay token: its pairing's token works only for its own agent name, in the browser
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

**Updates** are signed releases only ([docs/updates.md](docs/updates.md)). **Report a security problem** privately, as
[SECURITY.md](SECURITY.md) says. **What the extension reads, and where it goes:** the
[privacy policy](docs/privacy.md).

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
- **A screenshot on a computer with no graphics card can come late:** Chrome there at times draws no picture of a
  background tab until a capture asks again (seen on GitHub's Ubuntu and Windows runners, Chrome 158 and 159; never on
  a Mac). Tabrika's own driver asks again after 1 s, and the picture comes about a second late; agent-browser 0.45 does
  not, and its screenshot fails after 30 s. If the driver's still has none after 30 s, run it again, or read the page
  with `snapshot` or `read`.
- **Tested with agent-browser.** Playwright and Puppeteer expect browser contexts and browser-wide auto-attach, which
  the relay does not emulate yet.
- **macOS, and Windows 10 (1809 or later) and 11 on x64.** Windows on ARM works only through x64 emulation, which is untested.
  There is no Linux build.

## Develop

```sh
pnpm check            # typecheck, lint, and the versions agree
pnpm test             # relay, protocol, update, version and setup tests, against a fake extension
pnpm smoke chrome     # drive a small page in a connected browser (chrome, brave, edge): open, read, click, type,
                      # phone format, screenshot, done; the app at the front stays the same (on Windows it does not read
                      # that app: watch your screen). It is a new agent each time: click Allow in the browser, run it again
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

**The browser's store.** `pnpm run store-package` builds the extension and makes the zip a store takes, the same bytes for
the same sources, without the `key` that gives the folder's copy its id; it sends nothing. The page's words, a reason for
each permission and the answers on data are in [store/](store/listing.md): a permission with no reason there stops it.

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
