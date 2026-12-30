# Why the extension asks each permission

One reason for each permission of the extension's manifest, as the store asks for it. `scripts/store-package.ts` reads the
headings: a permission with no reason here, or a reason for one the extension does not ask, stops the package.

The single purpose they all serve: the AI agents a person uses work in their browser, in background tabs of their
own.

## `debugger`

An agent works in a page through Chrome's debugger: it reads the page, clicks, types and takes a screenshot with Chrome
DevTools Protocol commands, which `chrome.debugger` runs in one tab. By default that is a tab the agent opened itself, and
an agent of this computer reaches the person's own tabs only when it asks for every tab. A switch in the extension's
settings, on after an install, allows that for the agents of this computer; off, the person allows each agent. The
browser shows its "started debugging this browser" bar all the while. No other extension API gives a page the clicks and
keys it takes for a person's, nor does this work in a tab that stays in the background.

## `tabs`

The extension opens the agents' tabs in the background and closes them, and tells Tabrika's program on the same computer
the address and the title of the open tabs, so that an agent finds its own and can be given the person's when they allowed
that. It reads a tab's address, too, to know a link that asks to pair an agent.

## `tabGroups`

The agents' tabs stay in one collapsed group titled Tabrika in each window, so that the person sees which tabs are the
agents' and can take one back by dragging it out.

## `storage`

It keeps what the person decided in this browser profile: the agents, the tools in a folder and the agent keys they
allowed, whether every agent of this computer is let in (yes after a new install), the hubs switched on, the name they
gave the browser, and the rules of each pairing that is live. It keeps the downloads and the tabs it gave to agents
until the browser closes.

## `alarms`

Three things happen at a time, though the browser stops an idle extension: each pairing ends when its hours are over, an
agent's ask to change a site ends after 5 minutes, and once a minute the extension connects again to Tabrika's program if
the connection was lost.

## `nativeMessaging`

The extension's one connection is to Tabrika's own program on the same computer, which the agents talk to. It opens none
to the network itself.

## `scripting`

Chrome lets no extension debug a page that holds a frame of another extension, and grammar checkers and password managers
put one in every page. In the agents' tabs alone, a script of this package takes such frames out and watches for new ones,
and a second one reads which extensions they were of. A third runs an empty function in a tab an agent works in, to learn
whether the page there is still the same one. None reads what the page says.

## `downloads`

When a download that a tab of an agent's started is done, the extension looks in the browser's list of finished downloads
for the one from the same address since then, and gives Tabrika's program its path and size, so that the agent gets its
file. It reads the list at no other time, and starts, changes and removes no download.

## `downloads.ui`

The browser opens its downloads bubble over the person's work at each download. While an agent works and the person is in
another app, and while an agent's download runs, the extension keeps the bubble quiet. Every download stays in the
browser's list.

## `identity`

With `identity.email` below: `chrome.identity.getProfileUserInfo` is the one call it makes. It never asks for a sign-in or
an access token.

## `identity.email`

A person with several profiles must tell them apart, and so must their agents: a browser is named by the account its
profile is signed in to, such as "Google Chrome (ana@example.com)". The extension reads that address and gives it to
Tabrika's program on the same computer, which shows it to the agents. With no account, a random name takes its place.

## `contextMenus`

A right click on the extension's icon opens its menu: the agents at work, each with what ends it, what switches off the
Allow for every agent of this computer, and the agents allowed before, each with Forget. It adds nothing to the menu of
a page.

## `declarativeNetRequestWithHostAccess`

A person allows a paired agent some sites, each to read or to change, for a time. Rules of the browser hold that agent's
tabs to it: they open no other site, which may only give a page its scripts, styles, pictures, fonts and media, and they
send no request that changes something on a site the agent may only read. They are session rules, for those tabs alone,
and go when the pairing ends.

## `webNavigation`

Two events. When a link that asks to pair an agent, of a hub the person saved, is about to load, the tab goes to the
extension's own page where they answer. When an agent's tab opens another, that one gets the same rules before it is given
to the agent.

## `webRequest`

One event, `onErrorOccurred`, and no request is ever changed or held. It tells the extension that its own rules blocked a
paired agent's first change on a site, so that the person is asked whether to allow it. Every other request that failed is
passed over at once: nothing of it is kept or sent.

## `notifications`

It tells the person that an agent waits for their answer before its first change on a site, that an agent they chose to
forget is forgotten, and that an Allow given from their phone was not taken.

## `contentSettings`

A site an agent was paired with may need the location, notifications, the camera, the microphone or the clipboard, which
an agent cannot answer the browser's own question for. For the sites of its pairing alone, the agent may set these. The
extension never changes one the person chose, and puts back what it set when the pairing ends, after 7 days at most. Until
then it holds in the person's own tabs on that site too, as the browser keeps one setting for a site.

## `sidePanel`

A click on the extension's icon opens its page beside the person's own: the agents at work, what each may do, Stop, and
the settings.

## `<all_urls>`

An agent works on the sites the person sends it to, and nobody can list those beforehand. The rules that hold a paired
agent to its sites need every address, since what they block is all the others, and so does the script that takes other
extensions' frames out of the agents' tabs, on whatever site they are.
