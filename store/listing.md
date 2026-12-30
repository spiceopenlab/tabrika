# The store page: its words

Prepared, and sent to no store. A person copies these into the store's form, with the reasons in
[permissions.md](permissions.md), the answers in [data-use.md](data-use.md), the two pictures of this folder and the zip
that `pnpm run store-package` makes. What stands in square brackets is theirs to fill in.

## Before it is sent

- The publisher's name and a contact address: `[publisher's name]`, `[contact address]`. Neither is in this repository.
- The privacy policy at a public address: [docs/privacy.md](../docs/privacy.md), its own brackets filled in first.
- Once the store gives its copy an id, that id alone goes into `store/id.txt`, 32 letters, and a release follows: until a
  computer has it, the store's copy cannot reach Tabrika's program there.
- The publisher's account needs two-step verification and a contact address the store has verified, before it can publish.
- An unlisted page gets the same review as a public one. `<all_urls>` may make that review longer.
- The form's own labels must be read again as it is filled in: they are not on the store's public pages, and these answers
  were written without them.

## Name

Tabrika

## Short description

Lets AI agents on this computer use this browser in background tabs, through the local Tabrika relay.

## Category and language

Developer Tools. English.

## Single purpose

It lets the AI agents a person uses work in that person's own browser, in background tabs, and lets the person choose, see
and stop them.

## Description

Let AI agents use your own browser, with your sign-ins, in background tabs.

This extension needs Tabrika's program on the same computer (macOS, or Windows 10 and 11 on x64). Alone it does nothing.
Install the program first: https://github.com/spiceopenlab/tabrika

WHAT IT DOES

- An agent on your computer, such as a coding agent in a terminal, works in tabs of its own. They stay in one collapsed
  group titled Tabrika, behind your work.
- Once installed, every agent on your computer that uses Tabrika may use this browser. It works in tabs it opened,
  and one that asks for every tab can use the tabs you opened too, with no click of yours. To be asked about each agent first, with Allow and Refuse, click the
  icon and switch off This computer. To be asked about your own tabs alone, open Settings and switch off Tabs you opened.
- Click the icon to see who is at work and what each may do, and to stop one or all.
- An agent on another computer asks by a link. You choose the sites, whether it may read or change each, and for how long.

WHAT TO KNOW BEFORE YOU INSTALL IT

- An agent acts as you on the sites it opens, with your sign-ins. It can read what those pages show and act on them.
  After the install no page asks you about the agents on your computer: any program that runs as you there and can read
  Tabrika's key can use this browser, every open tab included. Switch off This computer if you run programs you do not
  trust.
- What an agent reads goes to that agent, and to the AI service it works with. Tabrika does not decide what they do with
  it.
- On those pages it can also get what signs you in: a token the page keeps, or the password a form sends.
- An agent can paste in a page it works in, and so read what you last copied in any program, a password included. Nothing
  asks you first.
- An agent on another computer that you allowed can turn on location, notifications, camera, microphone and clipboard for
  its sites. That holds in your own tabs on those sites too, until its access ends, 7 days at most.
- While an agent works, the browser shows that Tabrika started debugging it. That is how the agent works in a page.
- The extension opens no connection to the network itself. It talks to Tabrika's program on your computer, which can
  reach another computer or your phone only through a server of your own, once you set one up.

IF YOU HAVE TABRIKA'S FOLDER COPY ALREADY

Remove it from this browser profile first, on the extensions page: with two copies in one profile, an agent may reach
either. The store's copy starts empty, with This computer on: the agents you allowed, the hubs you switched on and the
devices you added are all set up again, and an agent on another computer asks you again by a new link.

The code is open: https://github.com/spiceopenlab/tabrika

## Pictures

Both are 1280 by 800 px, drawn from the extension's own pages with made-up names (`node scripts/store-pictures.ts`):

1. `home.png`: who is at work, what each may do, and Stop.
2. `pair.png`: the page that asks before an agent from elsewhere gets any site.
