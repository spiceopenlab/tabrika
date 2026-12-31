# Changelog

Each version of Tabrika, newest first. A change that ships code (`src`, `extension`, `skills`) comes with a new version:
`pnpm run bump patch` (a fix), `minor` (a feature) or `major` (a change that breaks how agents use it), then read the
section it wrote. CI refuses a pull request that ships code with the version of main, and gives each new version on main
its signed tag and its GitHub release.

## 0.32.2 (2026-12-31)

- **An update no longer waits for hours on a busy computer.** It was put in place only once no agent had sent anything for 10
  minutes, which may not come while several take turns all day. Once an update has waited 10 minutes, a pause of 2 minutes is
  enough. Each agent connects again on its next command, to the same tabs in the same format; it takes a new snapshot, and its
  console and request lists start again.
- **Not while the browser works for an agent:** a recording, requests it intercepts or a download still get the full 10
  minutes of silence, and a file on its way to or from an agent is never cut off. A download counted as silence before.

## 0.32.1 (2026-12-30)

- **A tab you open is yours, whatever tab is in front.** A new tab (Cmd+T or Ctrl+T), a link you click in another program, an
  address you open with Alt+Enter, a copy of a tab or the source of its page went to the agent when you opened it while an
  agent's tab was in front: Tabrika put it in the agents' group, behind that tab, and the agent could see it. It now stays in
  front and out of the group, one of your own tabs like any other.
- **It no longer ends a pairing.** With a paired agent's tab in front, such a tab at a site outside the pairing was closed, and
  the pairing with it.
- **New tab in group** in a Tabrika group opens a normal tab too, also in a purple group of that name the
  browser brought back after a restart.
- What the page of an agent opens stays the agent's, as before, a link you Cmd+click there included.

## 0.32.0 (2026-12-30)

- **This computer gives everything.** While it is on, every program on this computer that uses Tabrika may also use the tabs
  you opened, with no click of yours. They stay hidden from an agent that does not ask for them (`TABRIKA_TABS=all`). Only an
  agent you stopped still asks. A new install starts so, and so does This computer when you switch it on, unless you
  had switched **Tabs you opened** off.
- **An update gives nothing new.** A browser where This computer was on already keeps asking you for your own tabs, until you
  switch them on in Settings or click **Allow every agent on this computer** on the page of such an ask.
- **Settings has a card for each hub,** This computer first. Each says the same four things of its agents: how a new one starts,
  which sites, whether the tabs you opened, and until when. This computer's card has a switch for the tabs you opened.
- **A hub you deploy stays stricter.** Its agents need a link you allow, get only the sites you keep, only read each until you
  allow changes there, never see the tabs you opened, and stop at the time you choose. That was so before; the cards
  now show it.
- **You see who can see your tabs.** Tabrika's page lists every agent connected with all your tabs under **Working now**, with
  its Stop, and the icon's badge counts it. An agent that worked only in a tab you opened was missing there.
- **Know what it gives up:** any program running as you that can read Tabrika's token then reads and uses every tab of that
  browser with no click of yours ([SECURITY.md](SECURITY.md#what-it-does-not-promise)). Switch **Tabs you opened** off to be
  asked about those, or This computer off to be asked about each agent.

## 0.31.0 (2026-12-29)

- **This computer is the first hub, and a new install starts with it on.** Agents reach your browser through a hub: This
  computer for every agent on it, and the ones you deploy for other computers and your phones. Tabrika's page lists them
  together, each with its switch. While This computer is on, every program on this computer that uses Tabrika may use the
  browser, in tabs of its own, in any folder, and nothing asks you. Your own tabs, and an agent you stopped, still ask.
- **An existing install keeps its setting.** An update changes nothing: a browser where you had not allowed every agent on
  this computer has This computer off, and each new agent asks you first, as before.
- **You are told.** `tabrika install`, the steps it gives an AI agent, and Tabrika's page say that agents on this computer may
  use the browser now, and where to switch that off.
- **The switch moved.** It was a card of its own in Settings; it is now This computer, first under **Who may ask to use this
  browser** and in Settings under **Hubs**. The icon's menu says **Switch off This computer: each agent asks first**. This
  computer cannot be renamed or removed.
- **Know what it gives up:** after a new install, any program running as you that can read Tabrika's token uses the browser with
  no click of yours, until you switch This computer off ([SECURITY.md](SECURITY.md#what-it-does-not-promise)).

## 0.30.0 (2026-12-29)

- **One Allow for every agent on this computer.** If you work in many folders, click **Allow every agent on this computer** on
  the page of an ask, or turn it on in the settings of Tabrika's page. Every program on this computer that uses Tabrika may
  then use that browser, in any folder, and you are not asked again. It is off until you turn it on, and each browser profile
  has its own.
- **What still asks.** An agent that wants your own tabs, and an agent you stopped. Paired agents keep their link, their sites
  and their time.
- **To take it back,** turn the switch off, or right-click the Tabrika icon and choose **Stop allowing every agent on this
  computer**. The agents that only the switch let in lose their connection at once and must ask; those you allowed by a folder
  or a name go on.
- **Know what it gives up:** while it is on, any program running as you that can read Tabrika's token uses the browser, in
  tabs of its own, with no click of yours ([SECURITY.md](SECURITY.md#what-it-does-not-promise)).

## 0.29.0 (2026-12-28)

- **Ready for a copy from the Chrome Web Store.** None is published: loading Tabrika's folder stays the way to install it.
  A copy from the store will be updated by the browser and never asked to reload itself. Tabrika serves it for as long as
  both speak the same messages, and otherwise says which of the two to update.
- **A privacy policy** ([docs/privacy.md](docs/privacy.md)): what the extension reads, where it goes and what is kept.
- **What an agent sees of your sign-ins, said right.** The security page and the notes of 0.18.0 said that network events
  lose their sign-in headers for every agent. They lose the cookie headers for every agent, and `Authorization` for a
  paired agent only: an agent on this computer gets that one. What Tabrika does has not changed, only what it says.
- **`tabrika uninstall --yes` also removes your lists of hubs and devices, and the files sent to upload.** They used to
  stay behind. The list it shows first says what to note or remove before.

## 0.28.2 (2026-12-28)

- **An agent is told when its tab was closed.** When you close an agent's tab, or a page closes itself, the agent's next
  command says so once, and one that needs the page stops with exit code 3. Until now it went on in a new, empty tab, as
  if that were the page.
  `tabrika open <url>` opens a page again. While the agent has another tab, its command runs, with a line about it. It is
  the same on this computer, for a paired agent and through `tabrika mcp`.

## 0.28.1 (2026-12-24)

0.28.0 was never published: this is the first version out with what it says below.

- **A tab of yours gets its own size back when an agent leaves it.** With Tabrika's own driver, a page an agent had shown
  at a phone's size could stay at that size on a slow computer. Tabrika now lets go of the tab only once it has seen its
  own size again, for up to 5 seconds.

## 0.28.0 (2026-12-24)

- **One Allow for a tool in a project folder.** Allow Claude Code or Codex once in a folder, and its later sessions there no
  longer ask, git worktrees of the same repository included. Another tool, another folder or your own tabs still ask. The
  page names the tool and shows the folder's whole path.
- **Tabrika's page and the icon's menu list what you allowed by tool and folder,** each with Forget, which ends every agent
  of it at once. An agent of this computer now has a Stop of its own: its next command asks you again, and the others of
  its folder go on. Names you allowed before keep working.
- **In your home folder, Downloads, Desktop, Documents or a temporary folder an agent is asked about by its name,** as
  before, so one click never covers everything on the computer.
- **`tabrika done` says when tabs stay open,** and how many, where it could say it closed 0 and end well.

## 0.27.0 (2026-12-24)

- **Asking for help never runs anything.** `tabrika <command> --help` and `tabrika help <command>` explain each command
  and change nothing. Before, `install --help`, `update --help` and `done --help` ran the command, and `unpair <agent>
  --help` ended its pairing.
- **Pairing from another computer says each next step.** `tabrika pair next` waits for the link to be opened, the code to
  be asked and your Allow, and gives the agent the words to tell you and the next command, so it no longer waits in
  silence while a link expires. Once you say you typed the code, `tabrika pair typed` trusts that pairing's browser and
  no other.
- **The agents' skill is short, and Tabrika prints it.** It is less than a quarter as long, with pairing on a page of its
  own, and `tabrika --skill` prints the one of your version, on any computer.
- **A page another extension keeps taking fails at once.** The agent is told which extension holds the page and what to
  do, in about 5 seconds, where some commands said nothing for 25.

## 0.26.0 (2026-12-22)

- **Agents on a Windows PC that blocks agent-browser have its page commands in full.** Tabrika's own driver now also has
  `console` and `errors`, `network` (requests, routes, HAR), `set`, `cookies`, `storage`, `find`, frames, `batch`,
  `--json`, `pdf`, `record`, `upload`, `drag`, `tap`, `swipe`, `mouse`, `keyboard`, `highlight`, `screenshot
  --annotate`, `diff`, `snapshot --delta`, `state`, `trace`, `clipboard`, `a11y`, `vitals`, `webmcp`, init scripts and
  `read <url>`, and the MCP tools work through it. Snapshots show what is inside frames, with refs to act on.
  `tabrika help` lists the commands; one that drives no page says it is not in this driver.
- **It is stricter than agent-browser where a page or a mistake could cost you something.** What an agent sets for its
  own tabs never reaches yours, cookies are those of the page's own site, a password goes to the one site it was set for
  and only when the agent or that site's own pages ask, and files with something private in them are readable by you
  alone. The user guide lists each difference (docs/use.md, "Tabrika's own driver").
- **Your own tabs stay as you left them, when you let an agent use them (`TABRIKA_TABS=all`).** In 0.25.0 and 0.25.1,
  once the agent had looked at one of your tabs, Tabrika's own driver closed that tab's alerts for you and said yes to
  "leave this page?", even after the agent had gone elsewhere. Now a dialog in your tab waits for you, and what an agent
  sets there (a size, a route, a sign-in, a recording) ends as the agent leaves the tab.
- **A page can no longer show the agent a button that is not there.** In 0.25.0 and 0.25.1, a page made for it could add
  lines of its own to what the driver's `snapshot` said of it, so the agent could take a false button for a real one.
  The driver now looks at the page from where the page's scripts cannot reach.
- **A dialog open in one tab no longer holds up the agent's other tabs,** and one that was open before the driver
  started no longer hangs every command: `open`, `reload` and `tab close` go on.
- **An agent removes only the page scripts it added itself, with either driver.** It could remove the one that keeps the
  tabs a page opens in the background, so a page could then come to the front.

## 0.25.1 (2026-12-22)

- **A click is never made twice because of a page's words.** When a command fails and its answer holds words such as "not
  connected", `tabrika` took it for a lost connection, even when the words were the page's own, and ran the command again,
  up to ten times. A failed `batch` could so repeat its clicks and its sends. Now only the error of the driver itself, at
  its start, says that a command never reached the page, and a `batch` is never run again by itself: `tabrika` gets the
  connection back and tells the agent to check the page first. Versions up to 0.25.0 have this fault.

## 0.25.0 (2026-12-22)

- **Agents on a Windows PC with Smart App Control on can browse.** Windows blocks agent-browser there, as its makers do
  not sign it yet, so `tabrika` runs their commands with a driver of its own: a Node program, which Windows lets run,
  that takes agent-browser 0.45's commands and prints its words, so agents and the skill change nothing. Smart App
  Control stays on.
- It runs only where it is needed, by itself: the install picks it when it finds agent-browser blocked, and a command
  Windows refuses to agent-browser runs on it at once, without the agent seeing it. Everywhere else agent-browser
  stays. `TABRIKA_DRIVER=own` runs the driver on any computer; `TABRIKA_DRIVER=agent-browser` keeps agent-browser.
- This release has agent-browser's core: open, back, forward, reload, snapshot, click, dblclick, hover, focus, fill,
  type, press, select, check, uncheck, scroll, scrollintoview, get, is, read, wait, eval, screenshot, tab, dialog and
  done. `tabrika help` lists them with their flags. Any other command says it is not in the driver yet, and 0.26.0
  brings the rest.
- A dialog the page opens as the agent fills, chooses, hovers, focuses or checks ends that command at once and waits
  for the agent's `dialog accept` or `dialog dismiss`; one a field opens as it takes focus says that none of the text
  went in, and one a page opens as it loads ends `open`, `reload` or `tab new` once it asks. A field the browser does
  not focus is refused, as agent-browser refuses it, never typed into the one focused before. Two things are read
  out of the page's reach, in a world of the driver's own that the page's scripts cannot change: the point a click
  lands on, and the check that no other element covers it there. The page's content is still the page's, which may
  change between that check and the click.
- Each agent gets one small process of the driver's on this computer, reached only with a token in Tabrika's folder.
  It sends the browser only what the relay already allowed (SECURITY.md).
- `screenshot` works on a computer with no graphics card, where Chrome at times draws no picture of a background tab:
  the driver asks again after a second, and gets one.

## 0.24.2 (2026-12-22)

- **Security: an agent's blank page has no rights of Tabrika's own.** Up to 0.24.1, a tab an agent sent to `about:blank`
  could use the key your browser profile proves itself with in a pairing; it could not copy it, and a paired agent
  reached no site beyond its own. Such a page now has no origin. An agent's tab left on one is moved off it when Tabrika
  connects, before any command runs there; a tab of your own is never moved, and the agent is refused there instead. An
  agent runs nothing in a page that has Tabrika's origin, a script it set for later pages included, and a command fails
  within 5 seconds when the browser does not say where the tab is. Other `about:` addresses are refused.
- Agents limited to the web, and those of a pairing that names its sites, may open `about:blank#x` and `about:blank?x`
  too, and an agent finds its tab again on such an address.
- **Tabrika no longer installs where your browser cannot see it.** Windows gives some apps, the Claude desktop app among
  them, a private copy of your AppData folder. Run inside such an app, the install and `tabrika update` now stop before
  they change anything, say so, and give the line to run in Windows PowerShell from the Start menu.
- **The install checks everything first and says it all at once**: Node, git, agent-browser, the browser and its version,
  an administrator window and the port Tabrika uses. Nothing is downloaded before the list is empty, and each stop ends
  with the line to run again.
- **Chrome, Brave or Edge must be 128 or later**, and the install says so before it sets anything up. When the browser you
  named is not there, it names one you have, with its line.
- **A command that failed on Windows now says so to the program that ran it.** `tabrika.cmd` could report success after a
  failure to PowerShell or an agent. The next install or update puts the new command in place.
- **The lines for PowerShell are the ones that work there**: `npx.cmd`, `npm.cmd`, `agent-browser.cmd` and `tabrika.cmd`, as
  Windows does not let PowerShell run the scripts npm puts under the short names; a ref in quotes (`'@e3'`), as a bare one
  never arrives; and a variable through `$env:`. The skill and [In PowerShell](docs/use.md#in-powershell) say it once.
- **On Windows, Tabrika also updates itself when every agent runs inside an app that Windows keeps apart**, such as the
  Claude desktop app: the relay that starts when you sign in looks for the update, while agents work, at most every 6
  hours. The same checks hold: the signature, one update at a time, and your switch that turns updates off. If the relay
  was started inside such an app, it looks for none, and `tabrika.cmd status` says so, with what to do.
- On a Mac, the install says at the start when another program holds Tabrika's port, also when Tabrika's own relay is set
  up and waits for that port.
- What agent-browser prints on Windows reaches the agent as it is: only Tabrika's own lines name `tabrika.cmd`.
- **The end of the install opens a first page**: two lines to run, the one **Allow** your browser asks, and what to do if
  no web page loads right after an install (restart the browser once).
- While it waits for your clicks, the install says each minute how long is left. If the time runs out, it lists the
  clicks still to do.
- When another program answers on Tabrika's port, the message says it may be a second copy of Tabrika with another token,
  and how to find it. Your token is still never sent to it.
- A download that failed says to check the connection. Only a copy whose signature is wrong is called unsigned.
- An install whose packages were cut short puts them in place again the next time you run its line.
- `tabrika update` with automatic updates off says that it did not update, and how to allow it.
- `tabrika uninstall` names all that it leaves to you: the extension, the code folder, older copies and the npm packages.
- **The README starts with a short install for each system**, and the details are in pages of their own under `docs/`. The
  documentation no longer says that the install names a company policy that blocks it: it does not.

## 0.24.1 (2026-12-22)

- **Tabrika installs on a Windows PC with Smart App Control on, to the end.** Its setup no longer runs pnpm: the pnpm on
  the PC's own PATH, a newer one, ran it instead of Tabrika's own, and fetched another version's program that Windows
  blocks. Setup now runs with Node and TypeScript's own compiler, which Microsoft signs, on Windows and on a Mac.
- **Tabrika tells every pnpm it runs not to fetch another version of itself**, its own and the one on your PATH; and the
  install says why when Tabrika's own pnpm could not run.
- A copy with no `tabrika` command, older than the installer (an install that stopped early, or one removed), is set
  aside and fetched again, so running the new version's install command is enough.
- Agents on such a PC still cannot browse: Windows blocks agent-browser, which its makers do not sign yet.
- **The agents' tab group is named Tabrika**, in words, where it showed the 🪟 emoji: Chrome gives a group a name and a
  colour, never a picture. Tabrika's logo stays the window and the cursor everywhere else, and a group an older version
  made takes the new name.

## 0.24.0 (2026-12-22)

- **Your phone can tell you when an agent waits.** On a phone or another device you added, open its page and turn on
  **Tell me when an agent is waiting**. When an agent waits for an answer that device may give, and nobody answered in 10
  seconds, it shows "An agent is waiting for your answer", whether or not the page is open. An iPhone or iPad needs the
  page on its Home Screen first, and the page says how.
- The message never names the agent or the site. It comes at most once each 30 seconds, once for each question, and not
  for what you have in front of you on the page.
- Your computer sends it itself, sealed for that device's browser, through that browser's own push service: Apple,
  Google, Mozilla or Microsoft, and no other address. The hub never sees it (SECURITY.md).
- Turn it off on the page, or remove the device. A phone that unsubscribed is turned off by itself.
- Both the hub and your computer need 0.24.0 for it. With an older one, the page shows no such switch.

## 0.23.0 (2026-12-22)

- **An agent's first change on a site can be answered on your phone.** When an agent you allowed from a phone or another
  browser first tries to save, edit or delete something, that device shows the question too while its page is open:
  **Allow changes**, with your passkey, or **Keep it read-only**. Your computer still asks as before, and the first answer
  counts, wherever you give it.
- Only the device that allowed the agent sees the question, and only for that agent. Your browser checks the passkey
  itself before it opens the site.
- When the device answered, the question on your computer goes, or says which device answered if you had it open.
- The page before a phone's sign-in no longer promises a code by email: a hub's owner may have chosen another way in.
- Both the hub and your computer need 0.23.0 for it. With an older one, the question stays on your computer.

## 0.22.1 (2026-12-21)

- **Tabrika installs on a Windows 11 PC whose Smart App Control is on.** Windows blocks programs there that their makers
  did not sign, and the install read a blocked program as a missing one. It now goes on, and your browser is ready for
  agents on another computer, by a remote link.
- **Agents on such a PC cannot browse yet**: Windows blocks agent-browser, which its makers do not sign yet. The install
  says so at its end, and so does a `tabrika` command that needs it. An agent-browser that does not start for another
  reason is no longer called missing: you read what it said.
- **You no longer need pnpm**, on Windows or on a Mac: Tabrika brings its own, for the install and for each update.
- **An update that was cut short is taken up again** by the next check, or by `tabrika update`: it used to be read as
  done, and could leave Tabrika without its packages. `tabrika status` says when one did not finish. A second update
  waits for the first one's install to end, however long it takes, and `tabrika uninstall --yes` waits too.
- On Windows, a release's signature is checked with Windows' own `ssh-keygen`, which Microsoft signs. Git for Windows'
  own checks it only where Windows has none, or one that is too old.

## 0.22.0 (2026-12-21)

- **Allow an agent from your phone.** Open its link on a phone or another browser you added, press **Allow from this
  device**, confirm it's you, choose the sites and the time, and allow it with your passkey. Your computer checks the
  passkey itself: nobody allows an agent there without your face, finger or code. The hub gives the page you do it on,
  so use a hub you trust (SECURITY.md).
- **An agent the browser does not know** still needs your computer, unless you turn on **New agents may be
  allowed from a device** for that hub in Tabrika's page, **Settings**. It is off at first, and your computer asks you
  before it turns on.
- **The phone's page lists your agents**, those that wait and those at work, with **Stop** beside each, and can remove
  another device.
- **Tabrika's page says which device allowed an agent**, and when each device was last used. **Remove** can stop the
  agents a device allowed too. A device nobody used for 90 days is removed by itself.
- A command of an agent you have not allowed yet says so in seconds: allow it in the browser, or you refused it or did
  not answer. It used to try for 30 seconds and say that the browser did not come back.
- An agent's link that was answered on a phone says so on the computer too, with the phone's name.
- A link opened in a browser that has Tabrika goes to Tabrika's own page, as before.
- A hub deployed before 0.22.0 needs one more deploy for it: two commands, no new setting, and your devices stay
  (broker/README.md).

## 0.21.0 (2026-12-21)

- **Add your phone, or another browser, to a hub of yours.** In the Tabrika page, **Settings**, then **Add a device**:
  confirm on your computer, scan the QR code (or open the link), sign in there by email, make a passkey, and type on
  your computer the 6 digits the device shows. In this version a device cannot allow an agent yet: that comes next.
- **Your computer always asks first.** A device is added only after Touch ID, your password or Windows Hello, and a
  link works for 5 minutes and one device. Your other browsers on this computer ask once whether to take it too.
  **Remove** takes it out of all of them.
- **A hub signs people in by email**, with Cloudflare Access, for the pages a device opens. You choose who may sign in.
  Agents reach the hub as before. A hub deployed before 0.21.0 needs a new deploy to take devices (broker/README.md).
- What a device and your computer say to each other is encrypted from one to the other: the hub passes it on and cannot
  read it. SECURITY.md says what a hub could still do, and what the check at each step proves.
- Switching a hub off in a browser makes that browser forget its devices; removing a hub removes them all. They are kept
  in `~/.tabrika/devices.json`, on your computer.

## 0.20.1 (2026-12-21)

- **The Tabrika page is one page again, and easier to read.** What waits for you, then the agents at work, then who may
  ask to use this browser, then the agents allowed before. A hub is a row with its switch instead of a tab of its own,
  and **Settings** is a view of its own behind the link at the top. The text and the buttons have a computer's size in
  the narrow side panel; they were a phone's.
- **Stop works on an agent of this computer too.** It forgets the agent's name, so the agent must ask you again. **Stop
  all** now stops every agent at work, whichever hub each came through, and those of this computer with them.
- **Keep it at Read** is now **Keep it read-only**, and an ask says how many minutes it still waits.

## 0.20.0 (2026-12-21)

- **Use several hubs, kept apart.** A hub is a meeting point you deployed, the server a link from another computer goes
  through. Save one for work and one for yourself, each with a name: in the Tabrika page, **Settings**, then **Add a
  hub**, or `tabrika meeting-point <host> --name <name>`. Each has its own tab, with its agents at work and the ones you
  allowed before. No hub is told of another.
- **Each browser chooses its hubs.** A switch in the hub's tab says whether its agents may use this browser. The first
  hub is on everywhere, as it was; a later one is on only where you switch it on. A link of a hub that is off opens
  Tabrika's page, which says so, and sends nothing. Switching a hub off ends its agents' access in that browser.
- **Removing a hub ends what came through it**: its pairings end and their tabs close; before, they outlived `--off`. The
  server itself stays until you delete it. With several saved, `tabrika meeting-point` lists them and `--off` needs the
  address.
- Your browser shows each hub's agents a key of its own. The first hub keeps the one your agents know; an agent that
  comes through another hub shows its code once more.
- The saved meeting point moves to `~/.tabrika/hubs.json`. Going back to 0.19.0 finds none: save it again. A damaged
  list is kept aside and said, never guessed at.

## 0.19.0 (2026-12-21)

- **Click the Tabrika icon to see who is using your browser.** The side panel opens with the agents at work, their sites
  and until when, and **Stop** for each (**Stop all** from two on), the agents you allowed before, with **Forget**, and
  the settings: a name for this browser, and the check at every Allow. Right-click the icon and choose **Open Tabrika**
  for the same page in a tab. An agent on this computer shows there too; to stop it, forget it.
- **Answer an agent's first change from that page too**: **Allow changes** or **Keep it at Read**, as on the
  card its notification opens.
- **The icon says when an agent waits for you**: its badge counts the asks, or shows a dot while an agent works.
- **The Allow page has a new look.** Each site has one choice, **Off**, **Read** or **Change** (Write until now), and a
  sentence beside Allow says what that click gives. Change says plainly that the agent can act as you there and read the
  site's sign-in cookies.
- **You can answer the second question in advance.** Under a site set to Change, tick "Skip the second question at its
  first change on" it: the agent can then change things there from the start. It is off at first, one per site. With the
  check at Allow on, that one check covers it, and its prompt names the site.
- Tabrika's pages now draw with a design kit (`extension/kit`), in light and dark, and `pnpm check` refuses a page that
  draws with anything else.
- The extension asks the browser for one more permission, `sidePanel`, to show its own page there. It reads nothing.

## 0.18.1 (2026-12-21)

- Nothing changes for you: every page, question and Allow works as it did in 0.18.0.
- Inside, the code that asks for your Allow, in the relay and in the extension, has files of its own, so that a later
  version can change it safely. The extension's own pages now also ignore a message from a frame or from a tab an agent
  drives; none of its pages is ever either.
- The skill no longer tells an agent that it cannot ask for a local address, which it can since 0.18.0.

## 0.18.0 (2026-12-21)

- **On a Write site, a paired agent reads the sign-in cookies in full, once you allowed its first change there.** It
  gets the value of that site's own `HttpOnly` cookies, its subdomains' included. The value stays hidden, marked
  `valueWithheld`, on a Read site, before the first change's Allow, for a parent domain's cookie, and for an agent with
  the relay token; network events still lose their cookie and sign-in headers. That value is your sign-in and outlives
  the pairing: signing out on the site ends it. The card says so beside Write.
- **A paired agent copies and pastes.** The copy, cut and paste keys work in a tab on its sites, and reach your
  clipboard.
- **A paired agent sets its own sites' permissions.** Location (with the computer's own location setting on),
  notifications, camera, microphone and clipboard, with `Browser.setPermission`, `Browser.grantPermissions` and
  `Browser.resetPermissions`, which `set geo` sends too. It never changes a setting you chose, never another site's, and
  what it set is undone when the pairing ends. While it lasts it holds in your own tabs on that site too. The extension
  asks Chrome for one more permission, `contentSettings`: if the browser turned Tabrika off after the update, turn it on
  again on its extensions page.
- **A paired agent opens a local address you keep on the card.** An agent may ask for an IP address, `localhost`, a name
  with no dot (`nas`), or a name under `.local`, `.lan`, `.internal` or `.home.arpa`, and the card says it is on this
  computer or your own network. An IP address and a name with no dot open exactly, never a neighbour; every other local
  address stays closed.
- **Tabrika's own port is closed to a pairing's tabs.** The browser blocks it there on every host, and the relay refuses
  it by name.
- **A pairing keeps the rules it was allowed under.** One made before 0.18.0 gets no sign-in cookie's value, no copy or
  paste key and no site permission until it ends; make a new one to have them. One that kept a local name such as
  `nas.lan`, which never opened, ends with the update.

## 0.17.0 (2026-12-20)

- **A paired agent, local or remote, works in the frames and workers of its sites.** Tabrika attaches the frames and
  workers of the agent's tabs itself, each held before it starts while Tabrika readies it: a frame whose own address is
  on a site you kept on the card, and a dedicated worker of its pages whose own address is on one too (for a `blob:`
  worker, the site that made it), reach the agent as sessions of their own. The agent's own ask to attach them is
  answered without reaching the browser.
- **A kept frame starts without its service worker.** Tabrika turns a kept frame's service worker off before the frame
  runs, as it does for the agent's tabs, so each of its requests stays under the card's rules.
- **Another site's frame stays out of reach.** A frame or a worker of a site not on the card, a frame with no address
  yet, a service or shared worker, one Tabrika could not ready within 5 seconds, and one the browser would not let run
  run as the page wants and are detached; the agent never hears of them. A frame that moves to another site, even while
  it is held, is never shown or is taken from the agent at once.
- **A frame holds to its own address.** Its commands are checked against the frame's own site, its events reach the
  agent without their cookie and sign-in headers, and its paused requests of other sites go on unseen.
- **An agent with the relay token keeps its own frames.** On a tab it shares with a paired agent, it hears of the frames
  and workers it asked for, those attached before it asked too, also after the browser attaches to the tab again; one
  Tabrika does not keep for the pairing waits for it when it asked to hold each one at its start, and runs if it leaves
  first. One Tabrika keeps for the paired agent runs even then, though the agent hears of it as waiting. The paired
  agent may not turn on Fetch in a frame where it already intercepts requests, and its Fetch off there leaves it on.
  Once the paired agent is off the tab, the tab gets back its own way of attaching them, or none, so no new frame stays
  held.

## 0.16.0 (2026-12-20)

- **A paired agent, local or remote, reads and changes cookies and site data on its sites.** It reads the cookies the
  browser sends to the sites you kept on the card, a parent domain's such as `.example.com` included, never another
  site's. It changes cookies, local storage and site data only on a Write site once you allowed its first change there,
  or on one of its subdomains, never on a parent domain or another site. An agent with the relay token now reads and
  changes them on every site.
- **No agent gets a sign-in cookie's value.** The value of an `HttpOnly` cookie comes empty, marked `valueWithheld`, to
  a paired agent and to an agent with the relay token alike: the agent works signed in through your browser and takes
  no sign-in away. Network events still lose their cookie and sign-in headers.
- **Deletes and clears stay on the pairing's sites.** A cookie delete names its exact domain. Clearing every cookie
  deletes only those of its allowed Write sites, each with its partition key; a cookie partitioned under another site
  is neither listed nor changed; clearing a site's data by origin leaves cookies out; a storage key partitioned under
  another site is refused; and clearing every site's cache is refused by name.
- **What stays closed.** Site permissions, your clipboard and the browser's certificate checks stay closed to paired
  agents; the permissions and certificate checks to every agent.
- **A pairing keeps the rules it was allowed under.** Each pairing records the Tabrika version it was made under, and
  one made before 0.16.0 keeps refusing cookies and site data until it ends.
- **A command sent to the whole browser runs in a tab.** A cookie or storage command with no tab runs in the agent's
  newest tab.

## 0.15.0 (2026-12-20)

- **A paired agent, local or remote, uploads files.** With `tabrika upload <selector> <file…>` the agent names its own
  files: Tabrika sends each to your relay, through the meeting point for an agent on another computer, and puts your
  relay's copy in the form's file field in place of the agent's path.
- **A paired agent takes its downloads.** `tabrika download` saves the file in your downloads folder as before, then
  brings its bytes to the path the agent named, on its own computer. An agent with the relay token uploads and
  downloads as before.
- **Uploads stay in the pairing's own folder.** Your relay writes the files a pairing sends in `uploads/<pairing>/` in
  Tabrika's folder, private to you, each a new file noted by the path it was sent from. The browser gets only files
  there: a path the agent names that it did not send is refused, never another file of your computer.
- **Uploads have caps.** At most 100 MB a file and 500 MB and 100 files a pairing, with 1 GB always left free on your
  disk. A file name that could reach out of the folder, or that Windows keeps for itself, is refused, and a file cut
  short, stalled or sent too slowly is deleted. The folder goes when the pairing ends, and at the relay's start for a
  pairing that no longer exists.
- **A download's bytes go only to the pairing whose tab started it, once.** They come from a regular file with one
  name, never through a symlink, at most 4 at a time, and never again after a fetch that sent every byte. Another
  pairing, under any name, gets none. A fetch the agent stops reading for a minute is cut, and so is every fetch and
  upload when the pairing ends.
- **An older Tabrika on your computer is named.** Against a relay older than 0.15.0, `tabrika upload` and a paired
  agent's `tabrika download` ask the agent to have you update Tabrika.

## 0.14.0 (2026-12-20)

- **A paired agent, local or remote, does on its sites what an agent on your computer does.** On the sites you kept on
  the card it now gets the relay's whole list: network rules and mocks, extra headers, PDFs as streams, downloads and
  WebMCP. The card stays its only limit: its sites, each Read or Write, and a Write site's first change, which still
  waits for your Allow.
- **Network mocks hold to the card.** The agent hears only the paused requests of its sites; Tabrika lets every other
  one go on unseen. Its answers run only on a request it was shown, never send it to another host, and on a Read site,
  or a Write site before you allowed its first change, change no method and send no body or method-override header.
  When the agent leaves or its pairing ends, Tabrika turns its interception off.
- **Downloads land in your downloads folder, as yours do.** Each belongs to the pairing whose tab started it: the agent
  hears of its own alone, never another pairing's under the same name, and not where it was saved. A file the person
  downloaded from the same address at the same time is never taken for the agent's.
- **Not yet, or not for a pairing.** Uploads come in 0.15.0, of files the agent sends itself; until then a pairing's
  upload is refused with that line. Cookies and site storage stay refused to every agent, and a tab's frames get no
  session of their own yet. A trace is refused to a pairing: taken from a tab, it records your other tabs.
- **A stopped link leaves the next link's file alone.** A `tabrika pair` stopped while a new one with the same token
  file had started deleted the new one's file a moment later. It now deletes its files only while they are still its
  own.

## 0.13.3 (2026-12-20)

- **A link from another computer can be answered again.** Since 0.13.0 the card of a link through your meeting point
  showed, but took no answer: typing the code, Allow and Refuse all ended in "Tabrika does not answer". Chrome keeps
  the address a page opened with, and Tabrika refused the card's messages because that address carried the link.
  Nothing was ever paired by mistake. The card now answers.

## 0.13.2 (2026-12-20)

- **A paired agent opens tabs again.** Since 0.11.0 Chrome refused the rule that keeps a paired agent off local and
  private addresses, as its pattern compiled past Chrome's limit, and with it every rule of the pairing: the agent could
  open no tab at all. Nothing was let through. The rule is now four smaller ones, which Chrome takes.
- **An update restarts a relay older than 0.11.0.** Such a relay cannot prove itself to newer code, which took it as
  busy and left it on its old code until an agent left, and then refused it as "another program". An update now
  restarts it at once.

## 0.13.1 (2026-12-20)

- **Optional: Touch ID or Windows Hello at Allow.** Right-click the Tabrika icon and tick "Ask Touch ID or Windows Hello
  at Allow" (off until you do; shown on a Mac or Windows PC that can ask, never on Linux). With it on, Tabrika records
  an Allow, of a pairing link or of an agent's first change on a Write site, only once your computer's own check passes.
  Its prompt names the agent, the browser profile and the end of the pairing.
- **A no is a no.** A no, no answer in 60 seconds, or a check that fails pairs nothing: the page says "Not confirmed",
  and the agent asks again with a new link. A first change stays at Read. When the computer cannot ask right now, the
  page says so and waits; untick the item to go on without it.
- **Turning it on or off asks too.** Ticking the item asks your computer's check once, and it turns on only if you
  pass (else it stays off and says why). Unticking it asks first while your computer can ask, so a program that clicks
  for you cannot turn it off and then click Allow. If the check ever refuses everything, deleting the file `os-check`
  in Tabrika's folder turns it off. SECURITY.md says what the check proves and what it does not.

## 0.13.0 (2026-12-20)

- **A Write site starts at Read until you allow the agent's first change there.** The first time an agent tries to
  save, edit or delete on a Write site of its pairing, your computer shows a notification ("my-agent wants to change
  things on crm.example.com (save, edit, delete). Until now it could only look."). Click it to open the ask in a new
  tab; Tabrika never opens it by itself and never in one of your own tabs. **Allow** lets that site write for the rest
  of the pairing; **Refuse**, or no answer in 5 minutes, keeps it at Read. Each Write site asks for itself.
- **The agent is told.** It hears `Tabrika.firstWriteAllowed {site}` and redoes the change (the blocked try is not
  repeated for it), or `Tabrika.firstWriteRefused {site, reason}` with `refused` or `no answer`. After no answer it may
  ask again, but never sooner than 10 minutes after the ask. The skill says what to do on each.
- **A pairing link no longer loads the meeting point's page.** A link of your meeting point opens Tabrika's own page
  before the meeting point's page loads, so none of its script runs. Its server may still see the request for the link.
- **Two new permissions.** `notifications` (the first-change notification and its click) and `webRequest` (to see that
  an agent's change was blocked: its tab, method, address and error, never a body, a header or a cookie).
  SECURITY.md says what each reads.

## 0.12.0 (2026-12-20)

- **Breaking: the number check is gone.** A remote pairing no longer asks you to compare a number. At an agent's first
  contact you type the 6-digit code the agent prints (`tabrika pair` and `<token file>.check`), and the code is made so
  that neither side, nor a meeting point in the middle, can pick it. An agent that reads the number from
  `<token file>.check` now reads a code, and the person types it instead of clicking "Same number".
- **Both computers should update.** A pairing between a 0.12.0 side and an older one still works, with the number check
  of 0.11.0: the agent prints `tabrika: this pairing is not bound to a key`, and an older agent's card in a 0.12.0
  browser says "did not show who it is. It may be an older Tabrika" (the code field, no name, nothing saved). Run
  `tabrika update` on both computers. Refusing agents with no key is planned for a later release.
- **`tabrika pair --require-keys`.** The agent refuses a browser whose Tabrika is older than 0.12.0, which cannot prove
  its key, and prints `tabrika: the browser's Tabrika is older than 0.12.0 and cannot prove its key; ask the person to
  update it, or pair without --require-keys`. Without it, a 0.12.0 agent still pairs with an older browser, with no key
  proof and the weaker number check of 0.11.0, which a party in the middle that holds the link could match.
- **An older extension cannot open a remote link.** A 0.12.0 relay refuses a remote link opened in an extension older
  than 0.12.0. They update together on one computer, so this lasts only until the extension reloads itself.
- **Agents are known by a key of their own.** Each agent makes a key on its own computer (`agent.key` in Tabrika's
  folder, mode 600; `--key <file>` or `--key-signer <socket>` name another; `tabrika key` prints its fingerprint), and
  each browser profile makes one in the extension, which nothing can read out. Before you can click Allow, each proves
  its key over the connection they share. There is no account or organisation behind either.
- **A known agent pairs in two clicks.** The card says "my-agent, known since 19 Dec" and asks no code, when the
  browser saved the agent and the agent trusts the browser and was started with `--skip-known-code`. Without that flag
  the card says "my-agent is known, but needs its code once more". The agent trusts a browser only when you say you typed
  its code: `tabrika keys trust <fingerprint>`, printed by the command that pairs.
- **A new key never wears a known name.** A key the browser has not saved shows "An agent this profile has never paired
  with" in the warning colour and asks for the code and a name of yours. A new key whose link name looks like a saved
  agent's (`my_agent`, `MY-AGENT`, `my-agent-2`, look-alike letters) gets a red card: Refuse, or "This is a different
  agent" if it truly is one.
- **Forget.** The Tabrika icon's menu lists each known agent as "Forget my-agent (ends its access now)": it ends its
  pairings, closes their tabs and any open card, and the agent can pair again only as a new one.
- **A token file is bound to its key.** A pairing records the key that made it (`keyRef` in the token file) and every
  connection proves that key, so a copy of the token file on another computer connects nothing; you are notified once
  when that is tried. Going back to an older release unbinds token files.
- **The card waits for the agent.** A remote link's card says "Waiting for my-agent to connect…" until the agent has
  connected and proved its key (it ends after a minute), Allow turns on a moment after it is offered, and a sixth link
  waiting at once is refused ("Too many links at once"). The agent keeps waiting while the card is open.
- **The install guide names its version.** `npx --yes tabrika@0.12.0 guide` and the README and skill's install lines
  pin the version they were written for, and the guide prints the fingerprint of each release key the package carries.
  `pnpm run bump` keeps the pins current and `node src/version/main.ts check` fails when one differs.

## 0.11.0 (2026-12-19)

- **Breaking: a pairing names its sites.** `tabrika pair` now needs `--read <site,…>` and `--write <site,…>` (each a
  comma list, given as often as needed). With neither it exits 2 (`tabrika: name the sites my-agent needs`): there is no
  ask for every site. A remote link carries its sites too, and an edited list never pairs. A site covers its
  subdomains; at most 20 sites; an IP address, `localhost`, a name with no dot, a `.local` or `.internal` name, a `*`,
  and a shared name such as `github.io` or `co.uk` are refused with the reason, and a pasted web address is cut to its
  host.
- **Both computers need 0.11.0 for a remote pairing.** An older Tabrika reads no sites in the link and pairs nothing;
  the agent is told to update. A pairing made before 0.11.0 ends when 0.11.0 starts, with the usual notification.
- **A pairing lasts 1 hour unless the agent asks for more.** `--for` still takes 1 minute to 7 days; the default was 8
  hours.
- **The Allow page lists the sites, and you may keep less.** Each site shows Read or Write; untick a site, lower a Write
  site to Read, or pick another length (15 minutes, 1 hour, 8 hours, 1 day, 7 days, or the agent's own). You can never
  give more than the agent asked, and Allow stays off while no site is ticked.
- **The browser holds the agent to its sites.** In the pairing's own tabs (never yours), a page or a request to any
  other site is blocked; other sites give those tabs only scripts, styles, images, fonts and media, with no sign-in. A
  Read site gets only GET, HEAD and OPTIONS requests and no live socket from them. Addresses of this computer, a private
  network and a link-local one are blocked for them.
- **The agent can no longer read a sign-in through the browser's debugging channel.** A pairing that names sites gets a
  short list of browser commands: no cookies or site data, no download commands, uploads or pasting from your clipboard, no
  request interception, and response bodies only from its own sites. Cookie and `Authorization` headers are taken out
  of the network events it hears.
- **A tab a page of the agent's opens stays in its sites.** If it starts outside them, Tabrika closes it and ends the
  pairing; a tab already in the pairing that goes elsewhere shows Chrome's blocked page and stays open.
- **The Tabrika icon's menu names each pairing's sites.** The End item reads "End my-agent: crm.example.com (read) ·
  until 10:45 · closes 2 tabs", and the notification says when a pairing ended because its time ran out or a tab left its
  sites. Tabrika needs Chrome's Site access On all sites to hold a pairing; without it the agent waits and the menu says
  so.
- **The agent is told what you kept and until when.** `tabrika pair` and `tabrika status` print `Allowed until
  2026-12-18 10:45 +04:00: crm.example.com (read), mail.example.com (write)`. A refused command says what it may not do
  and what to ask for.
- **An answer that gives more than was asked is refused, and tabs close first.** An answer that keeps a site that was not asked, Write
  on a Read site or a length off the menu is refused with the reason; when a pairing ends, its tabs close before its
  rules go.
- **The busy answer names no browser.** When tabs of a name are open, the relay's answer to `tabrika pair` says only
  that they are open in another browser, and the relay's proof is labelled; a Tabrika older than 0.11.0 on the other end
  of a tunnel refuses it, so update both.
- The extension now needs Chrome 128 or later (or a Brave or Edge built on it), for the rule that blocks a file a site
  sends to save in an agent's tabs.

## 0.10.2 (2026-12-19)

- **A new agent on this computer waits for one click.** The first time a program with the relay token connects under a
  name, and the first time that name asks for every tab, the extension opens its own page in a new tab: "A program on
  this computer wants to use your browser as claude-1", Allow or Refuse. Until then the agent is answered 503
  (`tabrika: allow claude-1 in the browser`); Refuse, or no answer in 2 minutes, answers 403, and that name gets 403
  with no new page for 10 minutes. Allow and Refuse answer 1.5 s after the page shows, the browser asks about one name
  at a time (the others wait their turn), the page never stays hidden in the agents' group, and a click in its last
  seconds still counts. Each browser profile keeps the names you allowed, listed in the Tabrika icon's menu with
  Forget, which also ends that name's live connections. Commands that do not drive the browser ask nothing;
  `tabrika done` and `tabrika downloads` work only for a name you allowed or a live pairing's, and say why otherwise.
- **Pairing pages answer at once.** A pairing page's request lost its id to the link's own, so every page update waited
  30 s and was logged as unanswered; the relay now keeps its request id, and refuses arguments that carry one.
- **A remote link whose room is gone is never offered.** The relay asks the meeting point first: an ended or foreign
  link says "This link expired" with nothing to allow. A link Tabrika cannot take says why ("This link can't be used":
  `tabrika: my-agent already has a pairing`, tabs of that name still open, another meeting point).
- **A remote pairing that stalls ends.** After Allow, an agent silent for 60 s ends the pairing and its room ("my-agent
  stopped. Nothing was shared."), the page has Cancel while it waits and during the number check, and a page whose
  relay or extension restarted says so instead of loading for good.
- **The agent hears the person.** A Refuse ends the link's room, and `tabrika pair --remote` exits 3 with `tabrika: the
  person refused` at once, not after 10 minutes. It writes the number to `<token file>.check` (mode 600) while the
  person compares it, removes it at every exit and a stale one at its start, and ends its room when it gets SIGTERM,
  SIGINT or SIGHUP.
- **A paired agent keeps off addresses that name your own network.** It may not open `localhost`,
  `localhost.localdomain`, a name with no dot (`router`, `ip6-localhost`), `.localhost`, `.local`, `.lan`, `.internal`
  or `.home.arpa` names, loopback, private (10/8, 172.16/12, 192.168/16, 100.64/10, fc00::/7) or link-local
  (169.254/16, fe80::/10) addresses, by navigation, a new tab or a page's new-tab request. It is a guard on the
  addresses the agent names, not a sandbox: a public name that resolves to a local address, or a redirect to one, is
  not caught. An agent with the relay token is unchanged.
- **An ended pairing stops at once.** Its connections are cut instead of closing over up to 30 s, and the relay checks
  the pairing before every command.
- **No consent page in a tab an agent ever had.** The extension remembers, for the browser session, every tab an agent
  owned, attached to or opened, popups included, and never shows a pairing page there, also after its opener closed.
  While it cannot read that list it shows no pairing page anywhere, and a tab it cannot add to it is not debugged.
- **A new tab of yours stays yours.** A new tab at the browser's new-tab page that Chrome puts in the agents' group
  leaves the group at once and stays in front.
- The pairing page names no product but Tabrika.

## 0.10.1 (2026-12-18)

- **An AI agent knows exactly how to install Tabrika.** `npx --yes tabrika@latest guide` prints the steps for the
  computer it runs on, with its own folders: the tools to check (and to ask the person before installing), the install
  line that never stops on a question, to start it in the background as it waits for the person's clicks, the clicks to
  tell the person (never to make for them), and how to check, also from a shell whose PATH is older than the install.
  `npx tabrika` with no command says the same. The npm page, the README and the skill give the same steps.

## 0.10.0 (2026-12-18)

- **Tabrika on Windows.** Windows 10 (1809 or later) and 11, x64, with Chrome, Edge or Brave: the same install line
  (`npx tabrika install chrome`), the same three clicks in the browser, and the same signed updates as on the Mac. It
  lives in `%LOCALAPPDATA%\Tabrika`, starts when you sign in from your own `Run` key, adds its `bin` folder to your own
  PATH, works from PowerShell and Git Bash, and refuses an administrator window. `tabrika uninstall` takes it all away.
  See "Install (Windows)" in the README.
- **What keeps it yours on Windows.** Tabrika's folder gets an access list for you and SYSTEM alone, checked each time
  the relay and the host start. The browser's host and the relay meet on a loopback port and each proves it holds the
  token, tied to that very connection, before any message passes. Tools run by their full path, never through a shell
  and never from the current folder or a project's `node_modules`. Releases are checked with Git for Windows' own
  `ssh-keygen`, with line-end conversion off.
- On the Mac nothing changes: the same files, the same launchd job, the same socket.

## 0.9.1 (2026-12-18)

- **A token file must hold a whole token.** An empty or unreadable `~/.tabrika/token` made the token empty, and the
  relay then took a request that sent none. The token is now written whole and linked into place, so no reader finds it
  half made, and a file that does not hold 64 hex characters stops the relay, setup and the CLI with one line: remove
  that file, then run `tabrika install <browser>` again to make a new one. `tabrika uninstall` still runs past it.
- **No shared folders on another computer.** No agent, local, paired or the MCP server's, opens a `file://host/`
  address, a `\\host\share` or `//host/share` path, uploads from one or downloads to one: on Windows such a path sends
  the person's sign-in to that host. Local files (`file:///…`) open as before.

## 0.9.0 (2026-12-18)

- **A meeting point of your own.** Tabrika names no meeting point any more: whoever wants an agent on another computer
  to use their browser deploys broker/ on their own Cloudflare account with the README's Deploy to Cloudflare button
  (the Workers Free plan; `tabrika-pair.<account>.workers.dev`, or a custom domain added in Cloudflare), then runs
  `tabrika meeting-point <host>` on the computer whose browser agents will use. It checks that the host answers before
  saving it; the browser then takes remote links on that host only, and `tabrika meeting-point --off` turns remote
  pairing off. A live pairing keeps the meeting point it was made on.
- The agent names the meeting point: `tabrika pair <agent> --remote <host>` (or `--remote` with
  `TABRIKA_MEETING_POINT` set to the host). `--remote` with no host is refused with the way to deploy one. Both
  computers need 0.9.0 or later.
- The project names no one: the examples use `my-agent`, and the code and tests carry no internal reference.
- The README's pairing part says when to pair (an agent on another computer, or in a sandbox), the steps, what Allow
  grants and how it ends; the skill gives agents the same steps.
- `pnpm smoke-broker <host>` takes the host it checks.

## 0.8.0 (2026-12-17)

- **Pairing an agent on another computer.** `tabrika pair <agent> --remote --token-file <path>` gives a link through
  the meeting point `pair.spiceopenlab.com`, which passes encrypted bytes between the two ends and nothing else. You
  open the link in the profile the agent may use: the page names the agent, how long, and the meeting point. After
  Allow, the page and the agent each show a 6-digit number; click Same number only if the agent shows the same one.
  The two ends talk TLS with a pre-shared key (the link's code, then a key of their own), and the relay serves the agent
  nothing until you confirm; different numbers end the pairing. Then it works like a local pairing: one profile, the
  web only, its own tabs, until it ends. Both computers need 0.8.0 or later.
- `tabrika tunnel <token file>` serves a remote pairing on 127.0.0.1 with a local token of its own; the CLI and the MCP
  server start it when they need it, and it needs nothing from `~/.tabrika`.
- The meeting point (broker/) cuts a confirmation past its 7-day limit to that limit instead of refusing it.

## 0.7.0 (2026-12-17)

- **Pairing by a link.** An agent that cannot read this Mac's Tabrika token (a sandboxed one) runs
  `tabrika pair <agent> --token-file <path>` and gets a link that works once, for 10 minutes. You open it in the browser
  profile the agent may use: Tabrika's own page says what Allow grants, and only your click on Allow pairs it. The agent
  then works with `TABRIKA_TOKEN_FILE=<path>` in that profile alone, on the web only (no `file:` page, no file of the Mac
  in a form), in its own background tabs, for 8 hours by default
  (`--for`, up to 7 days), until you end it from the Tabrika icon's menu or with `tabrika unpair <agent>`; its tabs
  close when it ends. The Mac shows a notification at every Allow and every end. `tabrika pairings` lists them. The
  relay keeps only hashes of the link's code, the asker's claim and the token (`~/.tabrika/pairings.json`, yours alone).
- No agent may open an extension's page or a pairing link (`chrome-extension:` addresses and the relay's `/pair/`), so
  none can answer a link in your stead from its tabs.
- The extension keeps a random id per browser profile, which a pairing binds to, and uses the `contextMenus`
  permission for the End items in its icon's menu.
- The skill and the extension's button title name the agents' group 🪟, as the code does since 0.6.2.

## 0.6.4 (2026-12-17)

- The browser's downloads bubble stays quiet while an agent's download runs and five seconds after, whatever the
  browser says of its focus. This was meant to stop a download in an agent's tab from bringing the browser to the front,
  seen on 17 Dec in Chrome 159 on macOS (3 of 4 test downloads took the front for 1 to 3 s). It does not: measured after
  this release, the bubble was quiet at every download (the log line below) and 3 of 4 downloads still took the front
  for 1 to 2 s, about 2 s after they began, before the person's app took it back. The cause is not the bubble and is not
  found yet; see the known limits in the README.
- The relay's log says, as each agent download begins and ends, whether the bubble is quiet and how many browser windows
  say they have focus, so a download that still takes the front shows why.

## 0.6.3 (2026-12-15)

- Updates no longer wait on an agent that stays connected and sends nothing: once every connected agent has been silent
  for 10 minutes and the folder holds newer code, the relay closes their connections (code 1012), then restarts on the
  newer code and the extensions reload, as when the last agent leaves. Each reconnects and resumes on its next command.
  A daemon left connected had held the relay and Chrome's extension on 0.5.2 for hours.

## 0.6.2 (2026-12-15)

- Tabrika's logo is a window and a cursor, in the extension's
  icons, the README and the site; the pepper stays Pepper's. The agents' tab group is titled 🪟 to match, and a group an
  earlier version titled 🌶️ takes the new title the next time an agent opens a tab there.
- `pnpm icons` draws each size from the SVG at its own density: sharper at 16 and 32 px.

## 0.6.1 (2026-12-15)

- `npx tabrika install chrome` is the install line of the README, the agents' skill and SECURITY.md; git stays the
  install by hand. The first npm version, 0.6.0, was published by hand; this one is the npm job's first.
- On a Mac that has Tabrika already (the folder its `tabrika` command runs, a git install included), the installer
  uses that copy instead of setting up a second one.
- The type stripping that builds the installer no longer prints Node's experimental note.

## 0.6.0 (2026-12-15)

- An npm installer, `tabrika` (`installer/`, no dependencies): `npx tabrika install chrome` checks the Mac's tools
  (and says the `brew install` line for what is missing), then clones the public repository beside `~/.tabrika/app`
  with no checkout and no git hooks, checks that its newest commit on main is a release signed by a key the package
  carries and not older than the installer, and only then checks it out and moves it in: a copy that fails is removed,
  none of its code run. Then it runs Tabrika's own install. Updates stay the signed releases of the folder.
- A new `npm` job publishes the installer with npm's trusted publishing (a short-lived token from GitHub, none stored),
  apart from the release job and its secrets, with no package installed: Node strips the installer's types itself and
  npm publishes with its scripts off. Only a clean tree at the signed tag of its version is published. Its first
  version is published by hand with `pnpm run publish-installer`; its version moves with Tabrika's (`pnpm run bump`).

## 0.5.2 (2026-12-15)

- The release pages of the public repository are made at last: `gh api` takes no `--repo` (0.5.1's run stopped
  there). The steps have their own module and a test against a `gh` stand-in that refuses what the real one refuses.

## 0.5.1 (2026-12-15)

- The release job reads the public repository's tags through the API, so its release pages are made (0.5.0's run
  stopped there: git sent two sign-in headers). The pages of v0.4.2, v0.5.0 and v0.5.1 come with this release.

## 0.5.0 (2026-12-15)

- A new Mac installs from the README alone, by a person or by a coding agent given the README's prompt: numbered
  steps, what to do when the install stops, and removal.
- `tabrika install` checks agent-browser first (missing, or older than 0.45) and says how to get it; any command says
  the same instead of a bare error when agent-browser is missing. The install and setup say how to put `~/.local/bin`
  on the PATH when it is not there.
- `tabrika uninstall` lists what Tabrika put on the Mac; `--yes` removes it, once no agent works (`--now` cuts them
  off): the relay stopped first (its job kept when it will not stop), only the files Tabrika writes in its state
  folder, only links into this code folder, and the MCP server `tabrika mcp add` made. The code folder and each
  browser's extension stay, and it says how to remove them.
- Each release also gets its release page in the public repository, and a release tag there without one gets it.

## 0.4.2 (2026-12-15)

- Each release is copied to the public repository, `spiceopenlab/tabrika`: one commit of the release's tree on top of
  the last public release (none of the private history), with its own signed tag, checked as an install checks it and
  pushed with the release in one step. The release job pushes it with a short-lived token of
  `spiceopenlab-tabrika-release`, a GitHub App installed on that repository alone (contents and workflow files), whose
  key is held in the main-only `release` environment.

## 0.4.1 (2026-12-15)

- An update takes effect at once when no agent is connected: setup restarts an idle relay on the new code, instead of
  waiting for an agent to connect and leave (the next agent then worked on the old relay). A relay with agents at work
  still keeps running and takes the new code once they leave.
- `pnpm smoke` passes: it no longer blocks the page it serves while a command runs (every step timed out), its page has a
  phone viewport, and it reads `eval`'s JSON output.

## 0.4.0 (2026-12-15)

- Updates come from signed releases only. An install moves to the highest release tag above its own version whose
  signature `git verify-tag` finds made by a key in the `release-signers.txt` the installed copy already holds (setup
  keeps it in `~/.tabrika`), and whose commit is on main; each tag left aside is logged with why. The release job signs
  each tag with a key that only main may use, and checks the tag the same way before it pushes it. A merge reaches no
  one until its release is signed.
- The relay runs only the DevTools methods on its allow list, the ones agent-browser sends for its commands, and
  refuses any other by name. Writing a site's stored data (`DOMStorage.setDOMStorageItem`) joins the cookies and site
  data it always refuses.
- `pnpm smoke <browser>`: a smoke test a person runs against a connected browser (open, read, click, type, phone
  format, screenshot, done), which also checks that the app at the front stays the same.
- Ready to be open: an MIT licence, a security policy, a README for anyone (installed with git, no GitHub CLI), and CI
  on GitHub's own runners.
- From the security review before opening it:
  - an agent named like a property every object has (`constructor`, `__proto__`) is refused; such a name could stop
    the relay, and with it every agent's session;
  - the person's cookies, HttpOnly ones included, are taken out of the network events an agent gets, and cookie
    headers out of those it sets;
  - the MCP server's agents are held to the web by the relay too (web addresses only, no file of the Mac in a form),
    run each command only with its own flags (no `click --new-tab`, which opened a link outside the address check, no
    `wait --download`, which could write anywhere), never see the person's tabs whatever their environment says, and
    get none of the person's agent-browser settings;
  - a tab is sent no browser-wide `Target` or `Browser` method;
  - an update checks a tag's own name, its signature kind (SSH only, never the person's gpg keys), and the version its
    commit declares, and moves only forward, to the commit it checked;
  - SECURITY.md says what the token, a command-line agent and the release key can and cannot be held to.

## 0.3.3 (2026-12-15)

- No step can hold an agent's tab forever. The relay waits at most 10 s for its own work on a tab (readying it, giving
  an agent its look back: that work still lands when it answers late) and cuts after 10 s a command that sets an
  agent's state again after a reattach. The extension's script injections stop waiting after 5 s and its debugger
  attaches and detaches after 10 s; an attach that answers later is ended, and a debugger of its own left on a tab
  that way is ended and attached again. Each wait past its limit is logged with its operation, method and tab. Two
  phone-format runs after a relay restart had waited 90 s with nothing in the log.

## 0.3.2 (2026-12-15)

- A page where another extension keeps putting its frame back (a password manager on a sign-in or confirm page) is
  left to that extension and to the person after 20 drops in 60 s, instead of a fight that could keep them from
  using it; the agent is told which extension it is and to let the person do that step in a tab of their own. Drops
  count per page, so an agent going through many pages is never given up on. A command that fails there prints why.

## 0.3.1 (2026-12-15)

- Newer code waits until no agent has been connected for 10 seconds: one command connects several times in a row,
  and an update no longer lands between two of its connections.

## 0.3.0 (2026-12-15)

- Newer code reaches every browser by itself: the extension's build carries a fingerprint of its code, and any other
  code in the folder, at the same version too, makes it reload itself once no agent works; the relay restarts on newer
  code of its own the same way.
- An extension too old to reload itself (before 0.2.0, or the first 0.2.0 builds), or one that reloaded and came back
  still running other code, is refused for agents, and a notification on the Mac (at most hourly) says the one click to
  make: Reload on Tabrika, on the browser's extensions page.
- An update never cuts an agent off: an extension is asked to reload only once no agent is connected, and a relay
  that restarts for newer code of its own leaves the asks to the new one. A new agent goes to a browser it can work in.
- A browser with no identity API (Brave, with no Google sign-in) still connects.

## 0.2.0 (2026-12-14)

- The pepper logo, and the agents' tab group titled 🌶️.
- Agents keep working on pages where another extension puts its own frame (most https pages when a grammar checker or a
  password manager is on): the extension keeps such frames out of the agents' tabs and attaches again if one slips in.
- A tab that a page opens waits for its first real page before the agent attaches to it.
- `tabrika download` and `tabrika downloads`, for a download the agent's own tab starts. A download no longer brings
  the browser to the front: while an agent works and you are in another app, the browser's downloads bubble stays
  quiet, and it is back the moment you return to the browser.
- `tabrika version`, and `tabrika status` says when the relay or a browser's extension runs other code than the folder.
- `tabrika install <browser>`: sets Tabrika up and walks you through loading the extension, once per browser.
- Automatic updates: the folder follows main (at most every 6 hours, when an agent uses Tabrika), and the extension in
  each browser reloads itself for the newer code. `tabrika update` updates now.
- The `tabrika` skill, linked for Claude Code, Codex and other agents by setup, with a QA recipe for phone and desktop.
- All TypeScript: the command and the icon renderer are TypeScript too.
- Agents resume by themselves: the extension attaches again up to ten times after a drop and never gives up on a living
  tab of an agent's; a command reconnects up to ten times to the agent's own browser; the relay keeps each agent's look
  of its tabs and its browser across reconnects and its own restarts; an update restarts the relay only when no agent
  works.
- Modes: `tabrika mcp` (a local MCP server, `tabrika mcp add claude|codex`), screenshot-then-act with numbered labels,
  browser profiles as browsers of their own (`tabrika install chrome --profile ...`), and `TABRIKA_PACE=polite`; every
  agent leaves a site alone when it says "too many requests".

## 0.1.0 (2026-12-14)

- First version: agents use your own Chrome, Brave or Edge, with your sign-ins, in background tabs, through an
  extension, a native host and a local relay, with the `tabrika` command over agent-browser.
