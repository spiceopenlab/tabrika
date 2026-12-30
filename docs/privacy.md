# Privacy policy of Tabrika

[Back to the README](../README.md)

This policy is for the Tabrika browser extension and the Tabrika program it works with on your computer.

- Publisher: `[publisher's name]`
- Contact, for a question or a request: `[contact address]`
- In force since: `[date]`

**In short:** Tabrika lets AI agents work in your browser: those on your computer from the install on, unless you switch
that off, and one elsewhere only when you allow it. What it reads goes to its own program on your computer, and from
there to those agents. It sends nothing to the people who make it: no account, no statistics, no advertising. Data
leaves your computer through Tabrika only when you pair an agent or add a device through a hub you set up, and what an
agent does with what it reads is up to that agent.

## What the extension reads

- **Your open tabs:** the address and the title of each web page, local file and blank page open in the browser profile,
  yours included, as they open and change. The program uses them to tell the agents' tabs from yours. An agent gets those
  of its own tabs. It gets yours only when it asks for every tab, on this computer, and you allowed that: for that agent,
  or for every one with This computer and its **Tabs you opened** on, as they are after a new install.
- **The pages an agent works in:** what the agent asks for: the page's text, pictures of it, its cookies and site data,
  its network traffic, and the files it downloads. By default those are the tabs the agent opened. You are signed in there
  as you are in your own tabs, so an agent sees what you would see.
- **What signs you in on those pages:** an agent can read a cookie the site does not hide from scripts, a token the page
  keeps in the browser, a password in a field of the page, one your browser filled in too, and what the page's requests
  carry: the password a form sends, and a key or a token in a header. Two things are held back. The value of a sign-in
  cookie that sites hide from scripts (`HttpOnly`) is withheld from every agent but one you paired, on a site you let it
  change. And cookie headers are taken out of the traffic every agent gets; for an agent you paired, `Authorization`
  headers are too, but an agent on your computer gets those.
- **Your clipboard, when an agent pastes:** any agent, on your computer or paired, can paste in a page it works in, and so
  read what you last copied in any program, a password included. Nothing asks you first. It can copy or cut too, which
  replaces what you had copied. The extension never reads the clipboard by itself.
- **Your location, camera and microphone, through a site:** the extension asks for none of them. A site may use one once
  your browser's settings allow it there, and an agent at work on that site can then read it as the site does. An agent on
  your computer cannot change those settings. An agent you paired can, for its sites: location, notifications, camera,
  microphone and clipboard, but never one where you chose Allow or Block yourself. What it turns on there holds in your
  own tabs on that site too, and is undone when its pairing ends, 7 days at most.
- **The account of the browser profile:** its email address, to name the browser: "Google Chrome (ana@example.com)".
  Every agent sees that name, and so can another program of yours on this computer that can read Tabrika's token. With no
  account, a random name takes its place.
- **The list of finished downloads:** only to find the file an agent downloaded.
- **Requests that failed:** the browser tells the extension of each, and it keeps only that a paired agent's change was
  blocked by its own rules, to ask you about that site.

It does not ask for your browsing history, your bookmarks or your saved passwords, and it records none of your keys,
clicks or mouse movements.

## Where it goes

- **To Tabrika's program on your computer.** The extension's one connection is to it. The extension opens no connection to
  the network itself.
- **From the program to the agents you let in.** An agent on your computer connects to the program on your computer.
  After a new install every agent on your computer is let in, with no click of yours. Switch off This computer on
  Tabrika's page, and the browser asks you before it lets a new one in. An agent is a program of its own, and usually
  sends what it reads to the AI service it works with: its own policy says what happens there. Tabrika neither sees nor
  limits that.
- **To an agent on another computer, only when you pair one by a link through a hub.** A hub is a server you, or someone
  you trust, set up; Tabrika has none of its own and comes with none. What passes through is encrypted from end to end, so
  the hub cannot read it. The hub sees the internet addresses of both ends, when each connects, and how many bytes pass.
  It also serves the page a phone opens, which whoever controls the hub could change: use only a hub of someone you trust.
- **To a phone or another browser, only when you add one through a hub.** What passes is encrypted from end to end. The
  hub, and the service it signs people in with, also see the email that device signs in with. If you switch notifications
  on there, your computer sends them through the push service of that browser (Apple, Google, Mozilla or Microsoft): the
  words are the same each time, sealed, and name no agent and no site. The service sees your computer's internet address
  and when each is sent.
- **For updates, the program contacts GitHub,** where its releases are, and the npm registry when a release needs other
  packages. Like any server, they see your internet address. No data of the browser is sent with it. A copy of
  the extension from a browser's store is updated by that browser, from its store.

No data is sold, used for advertising, or used to judge credit.

## What is kept, and where

All of it is on your computer.

- **In the browser profile, by the extension:** the agents, tools and folders you allowed, whether every agent on this
  computer is allowed, the keys of agents you know, a key of this profile for each hub, the hubs switched on, the
  devices you added, a name you gave the browser, a random id of this copy, and the rules of each pairing that is live.
  The page contents an agent reads are not kept there.
- **In Tabrika's folder, by the program** (`~/.tabrika`, or `%LOCALAPPDATA%\Tabrika` on Windows): the token agents
  connect with; the browser and the page format each agent uses, with the browser's name; the tool and folder each agent
  said it works for; your pairings, with their sites and end; your hubs and devices; and the files a paired agent sent to
  upload, until its pairing ends.
- **In its log:** when browsers and agents connected, with the browser's name; the names of agents, hubs and devices; and
  the names of some sites, such as one where an agent's first change waited for you or whose page did not load in time.
  It is made to hold no page's content. An agent, its tools or the files it saves may keep more: that is theirs.

## Your choices

- **Stop or Forget an agent,** on Tabrika's page (click its icon) or in the icon's menu: Stop ends its access now, and it
  must ask again; Forget takes back what you allowed. A pairing also ends at the time you chose.
- **This computer,** the first hub on the same page, lets in every agent on this computer. It is on after a new install; a
  browser that had Tabrika before 0.31.0 keeps its setting. Switched off, each agent that nothing else lets in must ask.
- **Remove a hub or a device** on the same page.
- **Private windows:** the extension works there only if you switch that on for it, on the browser's extensions page. What
  this policy says then holds for them too.
- **Remove everything:** remove your devices and hubs on Tabrika's page, so that each hub deletes what it keeps for this
  computer at once and not when its time runs out, 90 days at most; then remove the extension in your browser, which
  deletes what it kept there. `tabrika uninstall` (`tabrika.cmd` on Windows) lists what the program put on your computer,
  and with `--yes` removes it: your lists of hubs and devices and the files sent to upload too. Then delete Tabrika's
  folder, which may still hold the program's code, the key this computer's agents prove themselves with, a list that was
  damaged and set aside, and whether Allow asks for your computer's own check. Files an agent downloaded or saved stay
  where they are.

What Tabrika protects, and what it does not, is in [SECURITY.md](../SECURITY.md).

## Limited use

The use of information received from Google APIs will adhere to the Chrome Web Store User Data Policy, including the
Limited Use requirements.

## Changes

A change to this policy comes with a release, in the same repository as the code, where each earlier version can be read.
