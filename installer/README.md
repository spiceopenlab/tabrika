# tabrika (installer)

Installs [Tabrika](https://github.com/spiceopenlab/tabrika) on macOS and Windows 10 or 11 (x64): AI agents use your own browser (Chrome, Brave or
Edge), with your sign-ins, in background tabs that never take your screen.

```sh
npx tabrika install chrome   # or brave, edge
```

## For an AI agent installing it

Run this first: it prints the steps for this computer, with its own folders, and installs nothing.

```sh
npx --yes tabrika@latest guide
```

In short, the same steps:

1. **Check the tools, and ask the person before you install any.** Node 24 or later, git and agent-browser 0.45 or
   later. On a Mac: `brew install git node agent-browser`. On Windows: Node from https://nodejs.org and Git for Windows
   from https://git-scm.com/download/win (each from its own installer), then `npm install --global agent-browser`.
2. **Run `npx --yes tabrika@latest install chrome`** (or `edge`, `brave`), in a normal window, never as administrator.
   Start it in the background or with a timeout over 10 minutes: it waits up to 10 minutes for the person's clicks.
   `--yes` skips npx's own question, and `@latest` skips an older copy npx may keep.
3. **Tell the person the clicks, and wait for them; never make them yourself.** On the browser's extensions page (on
   Windows they type `chrome://extensions`, `edge://extensions` or `brave://extensions` in the address bar): turn on
   **Developer mode**, click **Load unpacked** and paste the folder the install put on the clipboard
   (`~/.tabrika/app/extension`, or `%LOCALAPPDATA%\Tabrika\app\extension` on Windows), then on Tabrika's card click
   **Details** and turn on **Allow access to file URLs**. The install ends with `✓ Tabrika <version> works in Google
   Chrome.`
4. **Check with `tabrika status`.** A shell started before the install has the old PATH: open a new terminal, or run
   `~/.local/bin/tabrika status` (on Windows `& "$env:LOCALAPPDATA\Tabrika\bin\tabrika.cmd" status` in PowerShell).
5. **Tell the person that agents get the `tabrika` skill from their next session.**

On a PC whose Smart App Control is on, Windows may block agent-browser, which its makers do not sign yet. The install
goes on and says so at its end: the browser is ready for agents on another computer, by a remote link, and agents on
this PC cannot browse yet. Leave Smart App Control on.

When it stops, it prints one line that says why and what to do. Exit 3: a tool or the browser is missing, or (on
Windows) an administrator window. Exit 5: the download was not a signed release (nothing of it ran), setup failed, or an
earlier copy could not be moved aside. Exit 6: the extension did not connect in 10 minutes. Never run it as
administrator, never turn off an antivirus or unblock files, and never click in the browser for the person.

## What it does

It checks the computer's tools (git, agent-browser 0.45 or later: on a Mac it says the `brew install` line when one is
missing), clones the public repository into `~/.tabrika/app` (`%LOCALAPPDATA%\Tabrika\app` on Windows), and checks that its `main` is a release tag signed by a
key this package carries, and not older than this package, before any of its code runs; a copy that fails is removed.
On a computer that has Tabrika already (its `tabrika` command), it uses that copy. Then it runs Tabrika's own install, which asks you for the
browser's three clicks once. It brings its own pnpm, at one exact version, to install Tabrika's packages: you need none.
From then on Tabrika updates itself, to signed releases only. This package holds only the
installer: the guide is the [README](https://github.com/spiceopenlab/tabrika#readme).
