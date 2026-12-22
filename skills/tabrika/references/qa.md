# QA with tabrika: phone, tablet and desktop, in background tabs

A QA pass checks a screen the way its users see it, in the person's signed-in browser, without taking their screen.

## One agent per format

A format is set on a tab, and mixing them goes wrong: a `set viewport` after a `set device` keeps the phone's user
agent but drops its touch and pixel ratio. So give each format its own agent, and run them side by side:

```bash
TABRIKA_AGENT=qa-desktop tabrika open <url>
TABRIKA_AGENT=qa-desktop tabrika set viewport 1440 900

TABRIKA_AGENT=qa-phone tabrika open <url>          # open first: a device set before the first page is lost
TABRIKA_AGENT=qa-phone tabrika set device "iPhone 16"
TABRIKA_AGENT=qa-phone tabrika reload              # touch and the phone's layout take effect on the next load
```

In PowerShell, set the name first, in each new shell: `$env:TABRIKA_AGENT = 'qa-phone'`.

The format stays with the agent's tab: after a lost connection or a restart, it comes back by itself.

Devices: `iPhone 15`, `iPhone 16`, `iPhone 16 Pro`, `iPhone 17`, `iPad`, `iPad Pro`, `Pixel 9`, `Galaxy S25`. Any other
size: `set viewport <w> <h> [scale]`. Check the format took:

```bash
tabrika eval 'JSON.stringify({w: innerWidth, h: innerHeight, dpr: devicePixelRatio, touch: "ontouchstart" in window, mobile: /Mobile/.test(navigator.userAgent)})'
```

Colour scheme: `set media dark` or `set media light`; reduced motion: `set media light reduced-motion`.

## A pass over one screen

1. `open` the screen; `wait` for its main element (`wait '@e3'` or `wait --text "<heading>"`), not a fixed time and not
   `wait --load networkidle` (an app with a live stream never goes idle).
2. `errors --clear`, `console --clear`, `network har start`.
3. Walk its states: the empty state, a list, a detail, a search with and without results, a dialog opened and
   cancelled (Escape or its Cancel), an error you can cause without saving anything.
4. In each state: `snapshot -i` for what can be done, `screenshot <path>` for how it looks, `get count <css>` for how
   many rows or cards.
5. `errors` and `console` (count errors and warnings), `network har stop <path>.har` (count responses by status; a 5xx
   or 4xx on the screen's own calls is a finding).
6. The same steps in the other formats' agents.

Report each finding with the screen, the format, how to reproduce it and the evidence (a screenshot path, a status
code, a console line), never a person's data. `tabrika done` for each agent at the end.

## On a real app (lessons from a full staging round)

- Read-only means read-only: opening a thread can mark it read, a bell can mark notifications seen. Say which screens
  write on open, and skip what writes.
- A HAR and a screenshot of a record screen hold real data: count from them, then delete them.
- A click refused as `covered by <::after>`: the element's own decoration; click it by CSS selector.
- `fill <css> ""` may leave the field as it was: clear it with `press Backspace`.
- A keyboard shortcut (Cmd+K) may need the page focused first: click the page's body, then press it again.

## Screenshots that show the layout

- `screenshot --full <path>` for the whole page, `screenshot '@e3' <path>` for one element.
- A screenshot is taken at the format's size and pixel ratio (an iPhone 16 is 393 × 852 at 3×).
- Background tabs render normally: there is no need to bring a tab forward, and tabrika will not.

## A pass as a paired agent, local or remote

A paired agent (`tabrika pair`, with or without `--remote`) runs the same pass on the sites the person kept on the card,
as a local agent does (0.14.0): screenshots, PDFs, network mocks (`network route`), extra headers, downloads into the
person's downloads folder, and WebMCP. Its limit is the card: the sites it lists, each Read or Write, and a Write site's
first change, which waits for the person's Allow (a mocked request to a Read site keeps its GET, with no body). A trace
is refused, as it records the person's other tabs. Check each refusal names a site the card did not list, never one it
did.

Clipboard, site permissions and local addresses (0.18.0), on a pairing made on 0.18.0 or later:

- `press Control+c` and `press Control+v` (`Meta` on a Mac) copy and paste in a tab on a card site: check with a text of
  your own, and put nothing of the person's clipboard in a report.
- `set geo <lat> <lng>` grants location on the card's sites: `navigator.permissions.query({name: 'geolocation'})` says
  `granted` there, unless the computer's own location setting is off for the browser. On a site the person set to Block
  it is refused, naming their setting. Once the pairing ends the site asks again.
- A local address on the card (`192.168.1.10`, `[fd00::1]`, `localhost`, `nas`, `nas.local`) opens on each port; its
  neighbour (`192.168.1.11`), a name under a dotless one (`x.nas`) and Tabrika's own port do not.

Frames and workers (0.17.0):

- A frame of a card site inside a card site's page, the two sites apart (a page that embeds a form or a player of
  another site the card lists), reads, clicks and fills as the page does; check its text shows in `snapshot` and a
  click in it lands.
- A frame of a site off the card, and a service or shared worker, stay out of reach: check nothing of an ad or another
  site's embed shows, and that the page still works around it.
- A dedicated worker of a card site's page runs; its requests show in `network requests` as the page's do.
- End the pairing while an agent with the relay token works in the same tab: the page's new frames still load, none
  stays held.

Cookies and storage (0.16.0), on a pairing made on 0.16.0 or later:

- `cookies` lists the cookies the browser sends to the card's sites alone (a parent domain's such as `.example.com`
  included, never another site's). A sign-in (`HttpOnly`) cookie comes with an empty value and `valueWithheld`, for an
  agent with the relay token too, but for a Write site's own cookies once the person allowed its first change there, on
  a pairing made on 0.18.0 or later. Check no cookie of a site off the card shows, and never print a value: check that
  it is empty or not.
- `cookies set` on a Write site runs once the person allowed its first change there; before that, on a Read site, or on
  a parent domain or another site, it is refused, and so is a cookie with neither `domain` nor `url`. `cookies clear`
  deletes only the Write sites' own cookies.
- `storage local` reads a card site's local storage, as page script there can; a change of storage through DevTools
  (`DOMStorage`, `Storage.clearDataForOrigin` without cookies) runs on an allowed Write site alone.
- A pairing made before 0.16.0 is refused cookies and storage as before, until it ends: pair again to check them.

Files cross to the agent's own computer (0.15.0), the same way local or remote:

- Upload: `tabrika upload '@e4' ./report.pdf` sends the file to the person's Tabrika, then puts it in the field; check the
  site shows the file's name. A folder and a file over 100 MB are refused before anything is sent, and a path on the
  person's computer that the agent did not send is refused by the relay ("uploads only files it sent").
- Download: `tabrika download '@e6' <your folder>/` leaves the file in the person's downloads folder and its bytes in
  yours; compare their sizes. `tabrika downloads` lists your pairing's downloads alone, with no path.
