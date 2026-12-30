# tabrika (installer)

Installs [Tabrika](https://github.com/spiceopenlab/tabrika) on macOS and Windows 10 or 11 (x64): AI agents use your own
browser (Chrome, Brave or Edge, 128 or later), with your sign-ins, in background tabs that never take your screen.

**On a Mac**, with [Homebrew](https://brew.sh):

```sh
brew install git node agent-browser
npx --yes tabrika@0.32.1 install chrome
```

**On Windows**, with [Node](https://nodejs.org) 24 or later and [Git for Windows](https://git-scm.com/download/win), in
Windows PowerShell from the Start menu (a plain click, never as administrator):

```powershell
npm.cmd install --global agent-browser
npx.cmd --yes tabrika@0.32.1 install chrome
```

It checks the computer first and says at once all that is missing, then shows the clicks to make in the browser and waits
for them. For another browser, write `brave` or `edge` in place of `chrome`. If it stops, it says what to do and the line
to run again; running it again is always safe.

After a new install, every agent on this computer may use that browser, the tabs you opened too, without asking you. To
be asked about each one first, click the Tabrika icon and switch off **This computer**.

The full guide: [macOS](https://github.com/spiceopenlab/tabrika#install-macos),
[Windows](https://github.com/spiceopenlab/tabrika#install-windows).

## For an AI agent installing it

Run this first: it prints the steps for this computer, with its own folders, and installs nothing.

```sh
npx --yes tabrika@0.32.1 guide
```

In PowerShell write `npx.cmd`, `npm.cmd`, `agent-browser.cmd` and `tabrika.cmd`: it does not run the scripts npm puts under
the short names. The version is this installer's: it installs the newest signed release of Tabrika, never one older than
itself. In short, the same steps:

1. **Check the tools, and ask the person before you install any.** Node 24 or later, git and agent-browser 0.45 or later,
   with the lines above.
2. **Run the install line above.** Start it in the background or with a timeout over 10 minutes: it waits up to 10 minutes
   for the person's clicks. Inside an app Windows keeps apart (the Claude desktop app is one) it stops at once and changes
   nothing: ask the person to run it in Windows PowerShell from the Start menu.
3. **Tell the person the clicks, and wait for them; never make them yourself.** On the browser's extensions page (on
   Windows they type `chrome://extensions`, `edge://extensions` or `brave://extensions` in the address bar): turn on
   **Developer mode**, and leave it on; click **Load unpacked** and paste the folder the install put on the clipboard
   (`~/.tabrika/app/extension`, or `%LOCALAPPDATA%\Tabrika\app\extension` on Windows); then on Tabrika's card click
   **Details** and turn on **Allow access to file URLs**. The install then says `✓ Tabrika <version> is connected to
   Google Chrome.`
4. **Tell the person who may use the browser now, then open a page.** After a new install every agent on this computer
   may use it without asking them; to be asked about each one first, they click the Tabrika icon and switch off **This
   computer**. Then `tabrika open https://example.com` and `tabrika get title`. A browser that had Tabrika before may
   still ask, in a tab: they click **Allow**, once, within 2 minutes; then run it again. If no web page loads, ask them
   to restart the browser once. A shell started before the install has the old PATH: open a new terminal, or run the
   command by its full path, `~/.local/bin/tabrika` (in PowerShell `& "$env:LOCALAPPDATA\Tabrika\bin\tabrika.cmd"`).
5. **Tell the person that agents get the `tabrika` skill from their next session.**

On a PC whose Smart App Control is on, Windows may block agent-browser, which its makers do not sign yet. The install
goes on and says so at its end: agents on this PC browse with Tabrika's own driver, which Node runs, and the browser is
ready for agents on another computer too, by a remote link. Leave Smart App Control on.

When it stops, it says why, what to do and the line to run again. Exit 2: the command is not written right. Exit 3:
something to do first (a tool or the browser is missing or too old, the port is taken, or on Windows an administrator
window or an app Windows keeps apart). Exit 4: Tabrika's own relay does not answer. Exit 5: the download was not a signed release (nothing of it ran), the network or
setup failed, or an earlier copy could not be moved aside. Exit 6: the extension was not loaded in 10 minutes, so the
clicks are still to do. Never run it as administrator, never turn off an antivirus or unblock files, and never click in
the browser for the person.

## What it does

It checks the computer (Node, git, agent-browser, the browser, the port Tabrika uses) before it changes anything, clones
the public repository into `~/.tabrika/app` (`%LOCALAPPDATA%\Tabrika\app` on Windows), and checks that its `main` is a
release tag signed by a key this package carries, and not older than this package, before any of its code runs; a copy
that fails is removed. On a computer that has Tabrika already (its `tabrika` command), it uses that copy. Then it runs
Tabrika's own install, which asks you for the browser's clicks once. It brings its own pnpm, at one exact version, to
install Tabrika's packages: you need none. From then on Tabrika updates itself, to signed releases only. This package
holds only the installer: the guide is the [README](https://github.com/spiceopenlab/tabrika#readme).
