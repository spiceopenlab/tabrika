# Updates

[Back to the README](../README.md)

## Automatic, and signed

When an agent uses `tabrika`, at most every 6 hours, a folder that is a clean
checkout of `main` fetches the release tags and moves to the highest one above its own version that it can trust: its
signature must be made by a key in the `release-signers.txt` that the installed copy already holds (setup keeps it in
`~/.tabrika`, so a new tag can never bring its own key), checked by `git verify-tag`, and its commit must be on `main`.
Then it sets itself up again (install, build, relay restart), and the extension in each browser sees the newer code and
reloads itself from the folder. The tag must be that version's own (a signed tag copied under another name is
refused) and carry an SSH signature (no other kind is accepted). Each release's tag is signed by the release job, with
a key only `main` may use; a merge reaches no installed copy until its release is signed. A folder on another branch or with changes of its own (a developer's
checkout) is left alone. An update that did not finish (no network, the computer turned off) is taken up again by the next
check, its packages and its setup, before it looks for a newer release; `tabrika status` says so meanwhile. `tabrika update` updates now
(`tabrika.cmd update` in PowerShell); the log is `~/Library/Logs/tabrika-update.log` (in `logs`, in Tabrika's folder, on Windows), with the reason
for any release left aside; `touch ~/.tabrika/no-auto-update` turns it off, for `tabrika update` too, which then says so and gives the line that turns it on again. An update to 0.20.0 moves the meeting point
you saved into a new file (`hubs.json`): a folder you take back to 0.19.0 yourself finds none, so save it there again.

## What reaches the browser, and the one click that may be left

The build gives the extension's code a fingerprint
(`scripts/build-id.ts`), and the relay keeps the one of its own code. Whenever the folder holds other code than runs,
the same version or a newer one, the relay restarts on it once no agent is at work (none connected, or every one
connected but silent for 10 minutes: its connection is closed and it reconnects on its next command; once the new code has
waited 10 minutes, 2 minutes of silence are enough, but not while the browser records, intercepts requests or saves a download for an agent), and then each
browser's extension reloads itself from the folder, also only then (`chrome.runtime.reload`, the same as its Reload button; a restart of the browser is
not enough, as a browser keeps running an extension's cached code). An extension too old to reload itself (before
0.2.0, or the first 0.2.0 builds) cannot be updated from outside: the relay refuses agents in that browser, says so to
each agent, and shows a notification on your computer (at most hourly) with the one click to make on the browser's extensions
page. After that click it updates itself.

## A copy from the browser's store

There is no store page yet. A copy of the extension from the store (0.29.0) takes its updates there: the relay asks it for
no reload, it answers one with no, and `tabrika status` does not compare its version with the folder's. What must agree is
the number of the messages they exchange (`PROTOCOL` in `extension/src/protocol.ts`), which goes up only when a message is
removed or changes shape. When the relay does not speak the copy's number, that browser takes no agent, and `tabrika
status` names what to wait for: the browser's own update of the copy, which it may put in place only when it restarts,
or `tabrika update` on the computer when the copy is the newer one. A copy that a policy or another program put in the
browser goes by the same rules: only one loaded from the folder can reload itself from there.

## The skill

Setup links `skills/tabrika` into the skills folder of each coding agent on the computer (`~/.claude/skills`,
`~/.codex/skills`, `~/.agents/skills`; junctions on Windows), so every agent knows every command, the QA recipe for phone and desktop
([references/qa.md](../skills/tabrika/references/qa.md)) and the rules; it follows the folder's updates.

## On Windows

The same, with Windows' own `ssh-keygen` checking each release's signature (Git for Windows' own on a PC where Windows
has none, or one older than 8.2). The log is `%LOCALAPPDATA%\Tabrika\logs\update.log`, and the file that turns updates
off is `%LOCALAPPDATA%\Tabrika\no-auto-update`.

An app that Windows keeps apart, such as the Claude desktop app, cannot update Tabrika: what an update puts in place
there, your browser would not see ([why](install-windows.md#inside-the-claude-desktop-app)). So on Windows the relay looks
for updates too, while agents work and at most every 6 hours for both together: it starts when you sign in, outside every
app. A relay that an agent inside such an app had to start itself looks for none, and `tabrika.cmd status` says so: sign out
of Windows and in again, or update now with `tabrika.cmd update` in Windows PowerShell.
