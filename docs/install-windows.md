# Installing on Windows

[Back to the README](../README.md). The short way is its [Install (Windows)](../README.md#install-windows); this page
has the details, what to do when something stops, and how to remove Tabrika.

## What the PC needs

Windows 10 (1809 or later) or Windows 11, x64; Chrome, Brave or Edge 128 or later; [Node](https://nodejs.org) 24 or later
and [Git for Windows](https://git-scm.com/download/win), each from its own installer; and
[agent-browser](https://github.com/vercel-labs/agent-browser) 0.45 or later:

```powershell
npm.cmd install --global agent-browser
```

**Why `.cmd`.** For `npm`, PowerShell takes npm's own script first (`npm.ps1`), which Windows does not let it run unless you
changed that; the same for `npx` and `agent-browser`. The `.cmd` beside each (`npm.cmd`, `npx.cmd`, `agent-browser.cmd`), and
`tabrika.cmd`, run in PowerShell, in cmd and in Git Bash.

**With Smart App Control on**, as on many new Windows 11 PCs, Windows starts only programs that are signed or that
Microsoft knows, so it may block agent-browser, which its makers do not sign yet. Tabrika installs and runs all the
same, and agents on this PC browse with [Tabrika's own driver](use.md#tabrikas-own-driver), which takes agent-browser's
commands. The install says so at its end. Leave Smart App Control on.

**If your PC has a company policy.** A policy can turn off Developer mode or user-level native hosts. Tabrika then cannot
load, and does not work around it: ask whoever manages the PC.

## What the install does

In Windows PowerShell, opened from the Start menu with a plain click, never as administrator:

```powershell
npx.cmd --yes tabrika@0.32.2 install chrome
```

1. **It checks first, and changes nothing yet:** Node, git, agent-browser, the browser and its version, whether this is an
   administrator window or an app Windows keeps apart, and the port Tabrika uses. All that is missing is said at once,
   each with what to do.
2. **It downloads Tabrika** into `%LOCALAPPDATA%\Tabrika\app`, and checks that it is a signed release before running any of
   it. On a PC that has Tabrika already, it uses that copy.
3. **It sets Tabrika up:** the relay, the native host, the `tabrika` command and the agents' skill.
4. **It opens the browser** with the extension's folder on your clipboard, shows the clicks a browser keeps for itself, and
   waits up to 10 minutes for them, saying each minute how long is left.
5. **It says when the browser is connected**, and gives two lines that open a first page.

Running the same line again is always safe: it goes on from where it stopped, and it repairs an install.

The version is pinned on purpose: npx runs that installer and no other, never whatever npm calls the latest. The
installer then puts the newest signed release of Tabrika in place, never one older than itself. `--yes` skips the question
npx would ask first.

## The clicks

1. Windows cannot open the extensions page for you: in the browser the install opened, click the address bar, type
   `chrome://extensions` (`edge://extensions` or `brave://extensions`) and press Enter.
2. Turn on **Developer mode** (top right), and leave it on: without it, the browser turns Tabrika off.
3. Click **Load unpacked**. In the window that opens, click the address bar, press Ctrl+V, then Enter, then click
   **Select Folder**.
4. On Tabrika's card click **Details** and turn on **Allow access to file URLs**.

This is once per browser: from then on Tabrika [updates itself](updates.md). For another browser, run the line again with
`edge` or `brave`; for another profile of one, add its folder: `--profile "Profile 1"` (`chrome://version` shows it under
Profile Path).

## The first page

In a new terminal:

```powershell
tabrika.cmd open https://example.com
tabrika.cmd get title
```

After a new install nothing asks you: every agent on this computer may use this browser, in tabs of its own. To be asked
about each one first, click the Tabrika icon and switch off **This computer**
([what it gives](use.md#this-computer-the-first-hub)). A browser that had Tabrika before 0.31.0 keeps its setting, and may ask
in a tab of its own: click **Allow**, then run the first line again. If no web page loads, restart the browser once, then try
again. `tabrika.cmd status` lists the connected browsers.

Agents see the `tabrika` skill from their next session: one already running loads skills only when it starts.

**The command on the PATH.** The install adds `%LOCALAPPDATA%\Tabrika\bin` to your own PATH (your user's, never the whole
PC's) and says so. A terminal opened before has the old PATH: open a new one, or run the command by its full path,
`& "$env:LOCALAPPDATA\Tabrika\bin\tabrika.cmd" status` in PowerShell. In Git Bash the command is `tabrika`.

**Quotes in PowerShell.** A ref goes in quotes (`tabrika.cmd click '@e3'`), and an address with an `&` in two pairs of them:
[In PowerShell](use.md#in-powershell) has each rule with its example. Git Bash needs neither.

**A `!` in an argument** is lost when a cmd window or batch file with delayed expansion on runs `tabrika.cmd`.

## With an agent

`npx.cmd --yes tabrika@0.32.2 guide` installs nothing: it prints the agent's steps for this PC, with its own folders (the
extension's folder to paste, the full path of `tabrika.cmd`) and the fingerprint of each release key the package carries.
The install waits up to 10 minutes for your clicks, so the agent starts it in the background or with a longer timeout. An
agent never runs the install as administrator, never turns off an antivirus or unblocks files, and never clicks in the
browser for you.

## Inside the Claude desktop app

Windows gives some apps, the Claude desktop app among them, a private copy of your AppData folder. What an agent in such
an app installs goes there, and your browser never sees it. So the install stops in such an app before it changes
anything, and so does a `tabrika.cmd update` typed there (Tabrika's own updates still
come: [how](updates.md#on-windows)). Run the install line in Windows PowerShell from the Start menu, or in the app's
own Terminal panel, which Windows does not keep apart. Once Tabrika is installed so, agents in the app use it as any
other.

If an earlier install left a private copy, the app reads the old token in it and says
`another program answers on port 9339`. The message names that copy and gives the line that renames it.

## What is trusted

The first install takes the release keys from the npm package, and runs nothing it downloaded until that download is a
release signed with one of them. From then on, the copy moves only to a release signed with a key it already holds, as
[SECURITY.md](../SECURITY.md) says.

## Where Tabrika lives

In `%LOCALAPPDATA%\Tabrika`, which stays on this PC (it is not copied with a roaming profile): `app` (the code), `bin` (the
command), `logs`, and the token and state in the folder itself. Where these pages say `~/.tabrika`, Windows uses this
folder. Setup gives it an access list for you and for Windows' SYSTEM account, and the relay and the host check it each
time they start.

**Starting.** The relay starts when you sign in to Windows, from your own `Run` key (no administrator, no service, no
scheduled task); at sign-in a console may show for a moment. `tabrika.cmd status` starts it when it is not running. Setup
and the relay refuse to run in an administrator window: use a normal one.

## If something stops

Each stop ends with the line to run again. Its exit code: 2, the command is not written right; 3, something to do first;
4, the relay does not answer; 5, the download, the setup or a tool failed; 6, the time ran out.

| It says                                              | Do                                                                                                                                                                                  |
| ---------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `one thing to do first`, `2 things to do first`      | Do each line of its list, then run the line it ends with. Nothing was changed yet                                                                                                   |
| `cannot be installed from inside this app`           | Run the line it gives in Windows PowerShell from the Start menu ([why](#inside-the-claude-desktop-app))                                                                             |
| `not as administrator`                               | Close that window, and open Windows PowerShell with a plain click                                                                                                                   |
| `running scripts is disabled on this system`         | You typed `npx`, `npm` or `agent-browser`: type `npx.cmd`, `npm.cmd` or `agent-browser.cmd`. Change no policy                                                                       |
| `Windows' Smart App Control blocks agent-browser`    | Nothing: agents on this PC browse with [Tabrika's own driver](use.md#tabrikas-own-driver), with the same commands                                                                   |
| `agent-browser is installed` and `did not start`     | Run `agent-browser.cmd --version` and read what it says; `npm.cmd install --global agent-browser@latest` puts a new copy, then the install line again                               |
| `Git for Windows' own ssh-keygen` … `does not start` | Do what the line says: add **OpenSSH Client** in Windows' **Settings**, **Optional features**, or install Windows' updates when its own is too old; then run the install line again |
| `ssh-keygen … is too old to check a signed release`  | Update Git for Windows from its own installer, then run the install line again                                                                                                      |
| `Google Chrome is not installed on this PC`          | Install it, or run the line it gives for a browser you have                                                                                                                         |
| `Google Chrome … is too old`                         | Open `chrome://settings/help` in it, which updates it, and restart it                                                                                                               |
| `Another program uses port 9339`                     | Run the line it gives, which names the program, and close it                                                                                                                        |
| `Could not download Tabrika from GitHub`             | Check your connection, then run the install line again                                                                                                                              |
| `the copy is not a signed release`                   | Nothing of it ran and it is removed; try again later, and tell us if it says so again                                                                                               |
| The access list is named in the message              | Run the install line again: it sets the list again                                                                                                                                  |
| `the Tabrika extension was not loaded`               | Make the clicks above, then run the install line again                                                                                                                              |
| `tabrika.cmd` is not recognized after the install    | Open a new terminal: the PATH entry reaches only programs started after it                                                                                                          |
| `allow … in the browser`                             | Click **Allow** in the tab the browser opened, then run the command again                                                                                                           |
| `waiting for the page to start navigating`           | Restart the browser once, then run the command again                                                                                                                                |
| `no browser is connected` later                      | Open the browser; on its extensions page, check that Tabrika and Developer mode are both on                                                                                         |
| `another program answers on port 9339`               | It may be a second copy of Tabrika with another token: do what the message says. It is not sent your token                                                                          |
| `the update to v… did not finish`                    | Run `tabrika.cmd update`: it finishes it. If it stops again, do what its last lines say                                                                                             |

## Remove

`tabrika.cmd uninstall` lists what Tabrika put on the PC (the relay, the native host's registry entries, the `Run` entry,
the PATH entry, the skill's links, the files it made) and what stays; `tabrika.cmd uninstall --yes` removes the first, and
the MCP server `tabrika.cmd mcp add` gave Claude Code or Codex. From 0.29.0 your lists of hubs and devices and the files
paired agents sent to upload go too, and the list says what to do before. While agents work, or while an
update runs, it removes nothing and stops with exit code 3: run it again once they are done, or with `--yes --now` to cut the
agents off.

It leaves these to you, with the line for each:

- the extension in each browser, as a browser lets only you remove an extension (**Remove**, on Tabrika's card);
- the code folder, `%LOCALAPPDATA%\Tabrika\app`, and any older copy beside it (`app.old-…`);
- the npm packages, if you installed `tabrika` or agent-browser with npm;
- a link or a file of another program.
