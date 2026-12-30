# Installing on a Mac

[Back to the README](../README.md). The short way is its [Install (macOS)](../README.md#install-macos); this page has
the details, what to do when something stops, and how to remove Tabrika.

## What the Mac needs

macOS; Chrome, Brave or Edge 128 or later; git; Node 24 or later; and
[agent-browser](https://github.com/vercel-labs/agent-browser) 0.45 or later. With [Homebrew](https://brew.sh):

```sh
brew install git node agent-browser
```

No Homebrew? Get it at [brew.sh](https://brew.sh) first.

## What the install does

```sh
npx --yes tabrika@0.32.1 install chrome
```

1. **It checks first, and changes nothing yet:** Node, git, agent-browser, the browser and its version, and the port
   Tabrika uses. All that is missing is said at once, each with what to do.
2. **It downloads Tabrika** into `~/.tabrika/app`, and checks that it is a signed release before running any of it. On a
   Mac that has Tabrika already, it uses that copy.
3. **It sets Tabrika up:** the relay job, the native host, the `tabrika` command and the agents' skill.
4. **It opens the browser's extensions page** with the extension's folder on your clipboard, shows the clicks a browser
   keeps for itself, and waits up to 10 minutes for them, saying each minute how long is left.
5. **It says when the browser is connected**, and gives two lines that open a first page.

Running the same line again is always safe: it goes on from where it stopped, and it repairs an install.

The version is pinned on purpose: npx runs that installer and no other, never whatever npm calls the latest. The
installer then puts the newest signed release of Tabrika in place, never one older than itself. `--yes` skips the question
npx would ask first.

## The clicks

On the extensions page it opened:

1. Turn on **Developer mode** (top right), and leave it on: without it, the browser turns Tabrika off.
2. Click **Load unpacked**, press Cmd+Shift+G, paste the folder it put on the clipboard (`~/.tabrika/app/extension`),
   press Enter, then click **Select**.
3. On Tabrika's card click **Details** and turn on **Allow access to file URLs**.

Chrome refuses an extension added by a script, a flag or a policy on a Mac no company manages, so these clicks are the
one step left to you, once per browser. From then on Tabrika [updates itself](updates.md).

For another browser, run the line again with `brave` or `edge`; for another profile of one, add its folder:
`--profile "Profile 1"` (`chrome://version` shows it under Profile Path).

## The command on the PATH

The `tabrika` command is linked into `~/.local/bin`. If that folder is not on your PATH (a new Mac's is not), the install
says so. This line adds it; then open a new terminal:

```sh
echo 'export PATH="$HOME/.local/bin:$PATH"' >> ~/.zprofile
```

## The first page

```sh
tabrika open https://example.com
tabrika get title
```

After a new install nothing asks you: every agent on this computer may use this browser, in tabs of its own. To be asked
about each one first, click the Tabrika icon and switch off **This computer**
([what it gives](use.md#this-computer-the-first-hub)). A browser that had Tabrika before 0.31.0 keeps its setting, and may ask
in a tab of its own: click **Allow**, then run the first line again. If no web page loads, restart the browser once, then try
again. `tabrika status` lists the connected browsers.

Agents see the `tabrika` skill from their next session: one already running loads skills only when it starts.

## With an agent

`npx --yes tabrika@0.32.1 guide` installs nothing: it prints the agent's steps for this computer, with its own folders and
the fingerprint of each release key the package carries (the npm page says the same). The install waits up to 10 minutes
for your clicks, so the agent starts it in the background or with a longer timeout. It never clicks in the browser for
you.

## What is trusted

With `npx`, the first install takes the release keys from the npm package and runs nothing it downloaded until that
download is a release signed with one of them; with git (below), the first install trusts GitHub's `main`, which holds
signed releases only. From then on, the copy moves only to a release signed with a key it already holds, as
[SECURITY.md](../SECURITY.md) says.

## With git, by hand

This way needs [pnpm](https://pnpm.io) too, for this one command:

```sh
git clone https://github.com/spiceopenlab/tabrika.git ~/.tabrika/app && cd ~/.tabrika/app && pnpm install && node src/cli/main.ts install chrome
```

## If something stops

Each stop ends with the line to run again. Its exit code: 2, the command is not written right; 3, something to do first;
4, the relay does not answer; 5, the download, the setup or a tool failed; 6, the time ran out.

| It says                                          | Do                                                                                                                               |
| ------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------- |
| `one thing to do first`, `2 things to do first`  | Do each line of its list, then run the line it ends with. Nothing was changed yet                                                |
| `agent-browser is installed` and `did not start` | Run `agent-browser --version` and read what it says; `brew reinstall agent-browser` puts a new copy, then the install line again |
| `Google Chrome is not installed on this Mac`     | Install it, or run the line it gives for a browser you have                                                                      |
| `Google Chrome … is too old`                     | Open `chrome://settings/help` in it, which updates it, and restart it                                                            |
| `Another program uses port 9339`                 | Run the line it gives, which names the program, and close it                                                                     |
| `Could not download Tabrika from GitHub`         | Check your connection, then run the install line again                                                                           |
| `the copy is not a signed release`               | Nothing of it ran and it is removed; try again later, and tell us if it says so again                                            |
| `the Tabrika extension was not loaded`           | Make the clicks above, then run the install line again                                                                           |
| `tabrika: command not found` after the install   | `~/.local/bin` is not on the PATH: run [the line that adds it](#the-command-on-the-path)                                         |
| `allow … in the browser`                         | Click **Allow** in the tab the browser opened, then run the command again                                                        |
| `waiting for the page to start navigating`       | Restart the browser once, then run the command again                                                                             |
| `no browser is connected` later                  | Open the browser; on its extensions page, check that Tabrika and Developer mode are both on                                      |
| `another program answers on port 9339`           | It may be a second copy of Tabrika with another token: the line it gives names the program. It is not sent your token            |
| `the update to v… did not finish`                | Run `tabrika update`: it finishes it. If it stops again, do what its last lines say                                              |

## Remove

`tabrika uninstall` lists what Tabrika put on the Mac (the relay job, the native host's entries, the command, the skill's
links, the files it writes in `~/.tabrika`, its logs) and what stays; `tabrika uninstall --yes` removes the first, and the
MCP server `tabrika mcp add` gave Claude Code or Codex. From 0.29.0 your lists of hubs and devices and the files paired
agents sent to upload go too, and the list says what to do before. While agents work, or while an update
runs, it removes nothing and stops with exit code 3: run it again once they are done, or with `--yes --now` to cut the agents
off. It keeps the relay job when the relay will not stop.

It leaves these to you, with the line for each:

- the extension in each browser, as a browser lets only you remove an extension (**Remove**, on Tabrika's card);
- the code folder, `~/.tabrika/app`, and any older copy beside it (`app.old-…`);
- the npm packages, if you installed `tabrika` or agent-browser with npm;
- a link or a file of another program.
