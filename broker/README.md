# The meeting point

The Cloudflare Worker that remote pairings meet through, and, from 0.21.0, the one a phone is added through. Tabrika's
own page calls it a **hub**. Tabrika names none of its own: whoever wants an agent on another computer to use their
browser, or wants to add a phone, deploys this on their own Cloudflare account, then saves its address with
`tabrika meeting-point <host>`.

- **For a pairing**, an agent that runs anywhere and a browser's Tabrika each connect to it, and it passes encrypted
  bytes between them. It never sees a key, a page or a token. One Durable Object holds each pairing: it keeps two hashes
  and nothing else, its sockets sleep when idle, and it deletes itself when the pairing ends, at the latest 7 days and
  10 minutes after it was made.
- **For a phone or another browser**, it serves the page that device opens, checks the email it signs in with, and
  passes sealed bytes between that page and the person's computer. From 0.22.0 an agent's link opened there has a
  button, **Allow from this device**. From 0.24.0 that page can switch on notifications: the hub serves the files they
  need, and the person's computer sends each one itself, so none passes here. One Durable Object holds each computer
  that adds devices: it keeps the hash of a secret and the hash of an email, never the email. It deletes itself with the
  last device, 10 minutes after it was made when none was added, or 90 days after the computer was last there. Until its
  owner sets the sign-in below, it answers no device, and pairs as before.

The files:

- `src/room.ts` and `src/home.ts`: the logic of the two rooms, with no Workers import, tested by
  `node --test test/broker.test.ts test/home-room.test.ts`.
- `src/access.ts`: who signed in, read from the token Cloudflare Access signs (`test/access.test.ts`).
- `src/worker.ts`: the Worker's addresses and the two Durable Objects (`PairingRoom`, `HomeRoom`).
- `src/files.ts` and `src/page.generated.ts`: the pages a device opens, an agent's link's among them, written from
  `page/` by `node scripts/broker-page.ts`.
- `src/types.ts`: the few Workers types it uses, so it needs no dependency.
- `wrangler.toml`: the Worker `tabrika-pair` and its two Durable Objects.

## What it stops, and what it does not

- Only a seat's secret opens a socket, and only the two sockets of one connection meet. When both seats re-register
  after the first handshake, every socket opened with the link's secrets closes and those secrets work no more.
- Under `/v1/` a web page is refused, a body is read only up to 2 KiB, and each address may make 10 rooms and 300 other
  calls a minute. Cloudflare counts this per location, so it slows a flood without stopping it. A room nobody confirms
  deletes itself after 10 minutes.
- When both seats re-register, it closes the relay's control socket and the first connection too (code 4004). The relay
  reconnects with its new secret, and an agent that gets 503 ("the browser is not connected") retries for a few
  seconds.
- It cannot tell who answers a link first. Someone who reads the link before the person opens it can take the
  browser's seat. The 6-digit check number is the defence: the agent and the person's Tabrika page each show one, and
  they differ when anyone sits in between. The skill tells the agent to work only once the person says the numbers
  match.
- An agent's link, `/pair/<id>`, opens a page that is the same for every link and may run no script. Its one button opens
  the same address with `?here=1` (0.22.0), whose one script takes the part after the `#` out of the address before the
  sign-in. No server is sent that part, this one included. A browser with Tabrika shows Tabrika's own page at both
  addresses. Any other query shows the first page.
- Every address of a device (`/device`) needs a sign-in by email, and the Worker checks it itself: the token Cloudflare
  Access signs, its signature, its team, its application and its end. No header that only names an email is read. So the
  Worker's second address (`workers.dev`) opens nothing either.
- What it answers with no sign-in, beside `/v1/`, is the same for everyone and says nothing of anyone: an invite's page
  (`/add`, `/add.js`), a link's two pages (`/pair/<id>`, `/here.js`), the kit's files (`/kit/`), and from 0.24.0 what a
  phone's browser asks for by itself. That is the manifest and the icons of the Home Screen (`/app.webmanifest`,
  `/icons/`), and the script that shows a notification with the page closed (`/push.js`), which says one constant
  sentence whatever comes to it, and may fetch nothing. When the phone's browser ends its address by itself, that script
  asks the browser for another, and the page gives it to the person's computer the next time it is opened.
- A device's socket opens for this server's own page alone, for the email the first device came with, at most 32 at once
  and 10 minutes each. A signed-in device that reaches a room is still a stranger to the computer until its person types
  its code there, and each time after that until its passkey answered.
- It serves the page a device runs. So whoever can deploy this Worker (the account's members, its API tokens, the Git
  repository its Deploy button connects) can change what that page shows and sends, and from 0.22.0 what a passkey is
  asked to sign: see [SECURITY.md](../SECURITY.md) for what still holds then.

## Deploy your own

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/spiceopenlab/tabrika/tree/main/broker)

1. Click the button, sign in to Cloudflare and click Deploy. It makes the Worker `tabrika-pair` and its two Durable
   Objects on your account, at `tabrika-pair.<your account>.workers.dev`. The Workers Free plan covers it.
2. Optional, a name of your own: in Cloudflare, open the Worker, then Settings, Domains & Routes, Add, Custom domain,
   and type a name in a domain of that account, e.g. `tabrika.example.com`.
3. On the computer whose browser agents will use: `tabrika meeting-point <its address>`. Tabrika checks that it answers,
   then your browsers take remote links on that address. From 0.20.0 you may save several, each with a name
   (`--name Work`); Tabrika's page calls each a hub, and none of them learns of another.
4. Optional, a fuller check from a clone of this repo: `pnpm smoke-broker <its address>`. Every line says `ok`.

From a terminal instead of the button, in this folder: `pnpm dlx wrangler@4.175.0 login`, then
`pnpm dlx wrangler@4.175.0 deploy`. To take it down: delete the Worker in Cloudflare, or
`pnpm dlx wrangler@4.175.0 delete --name tabrika-pair`; every pairing made through it then ends, and
`tabrika meeting-point --off <its address>` stops your browsers waiting for its links.

## Update a hub you deployed before (0.24.0)

A hub updates by itself only where someone set that up (below, "A hub that updates itself"). One from before 0.22.0 works as it did, and has no **Allow from this device**; one from
before 0.23.0 does not show an agent's first change on the phone; one from before 0.24.0 cannot switch on notifications:

1. In this folder of a newer clone of this repository: `pnpm dlx wrangler@4.175.0 login`, then
   `pnpm dlx wrangler@4.175.0 deploy`. It asks nothing. A hub from before 0.21.0 gets its second Durable Object by
   itself.
2. Change nothing in Cloudflare. The two settings of the sign-in stay, the application in Access covers what it did (the
   new pages, `/pair/<id>?here=1` and `/here.js`, come before the sign-in), your devices stay added, and pairings go on.
   Never add `/pair` to that application: agents' links would ask everyone for an email. Nor `/push.js`,
   `/app.webmanifest` or `/icons` (0.24.0): a phone's browser asks for them with no sign-in, and would then show no
   notification, and no icon on the Home Screen.
3. Deployed with the button? It made a Git repository of yours, and Cloudflare deploys that one again at each push to
   it. Put the newer files there too, or the next push brings the older hub back.
4. Check it: `pnpm smoke-broker <its address>` from the clone's root. Every line says `ok`; on an older hub, `its button
   allows from a device` says `FAIL`, and on one from before 0.24.0, `the script of the notifications comes with no
   sign-in` does.
5. On a phone you added, open an agent's link: the page has the button **Allow from this device**. The first time, it
   asks for the passkey you made as you added the phone, to find your computer. Nothing is added again.
6. The page a phone has open is the older one until it is loaded again. From 0.24.0 its list at `/device` has
   **Notifications** at the end.

The hub and the computer need not be updated together. Nothing is lost while they differ:

| The hub       | The computer  | What you see                                                                                                                                                                                                                                                          |
| ------------- | ------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| before 0.22.0 | 0.22.0        | Links open in the browser with Tabrika, and phones are added and removed, as before. On a phone, a link's page has no button and says to open it where Tabrika is installed: update the hub.                                                                          |
| 0.22.0        | 0.21.0        | The same in the browser with Tabrika, and for adding and removing. On a phone the button is there, but after the sign-in the page says that the computer did not let it in, and to update its Tabrika: run `tabrika update` there, then ask the agent for a new link. |
| before 0.23.0 | 0.23.0        | An agent's first change is asked on the computer alone, as before: the phone says nothing of it. Everything else works. Update the hub.                                                                                                                               |
| 0.23.0        | before 0.23.0 | The same: the phone shows no question, and your computer asks. Run `tabrika update` there.                                                                                                                                                                            |
| before 0.24.0 | 0.24.0        | No **Notifications** on the phone's page. Everything else works. Update the hub.                                                                                                                                                                                      |
| 0.24.0        | before 0.24.0 | The same: the page shows no switch for a computer that cannot send any. Run `tabrika update` there.                                                                                                                                                                   |

## A hub that updates itself

A copy of this repository on GitHub can keep your hub up to date. After each push to its `main` whose checks pass, its
workflow's `hub` job deploys the hub if the hub changed, tests it, and puts the version before back if the test fails.

First deploy it once by hand (above), so the Worker `tabrika-pair` is on your account and your hub's address leads to it.
A hub from before 0.21.0 needs that hand deploy too, if you want a way back at every later one: 0.21.0 adds a kind of
room, and Cloudflare takes no version back across that. Then:

1. In Cloudflare: My Profile, API Tokens, Create Token, Custom token. One permission, **Account**, **Workers Scripts**,
   **Edit**, on the one account the Worker is on. Whoever holds this key can change every Worker of that account.
2. In your copy's settings on GitHub: **Environments**, **New environment**, `hub`, with `main` as its only deployment
   branch. Add the key as its secret `CLOUDFLARE_API_TOKEN`, and two variables: `HUB_HOST`, your hub's address
   (`tabrika.example.com`), and `CLOUDFLARE_ACCOUNT_ID`, your account's ID: 32 characters, which Workers & Pages shows.
   With a sign-in for phones, add `ACCESS_TEAM` and `ACCESS_AUD` too (next part), and the job sets them on the Worker.
3. Run the workflow on `main`, by hand (Actions, ci, Run workflow) or with a push. With no `HUB_HOST` or no key, the job
   does nothing and says so.

What to know:

- A deploy restarts the hub: open pairings drop their connection for a moment, and take it up again by themselves.
- A setting changed in Cloudflare stays, but the ones the job sets win. To take a sign-in away, delete the two variables
  here **and** in Cloudflare: the job never removes one from the Worker.
- A version put back is not remembered: each later push tries it again, and drops the connections for a moment each time,
  until `main` has a hub that passes. The job is red until then.
- One thing deploys a hub. If the button made you a repository that Cloudflare deploys, disconnect it there first.

## Let people add a phone (0.21.0)

A phone signs in by email before it sees anything of the person's computer. Cloudflare Access sends the code and keeps
the list of who may, and it is set once, in Cloudflare's dashboard:

1. Give the hub a name in a domain of your Cloudflare account (step 2 above), and save it in Tabrika under that name:
   `tabrika meeting-point tabrika.example.com`. Access covers names of a domain that is active on your account; none of
   Cloudflare's pages says whether it can cover one path of a `workers.dev` address, which this needs.
2. Open **Zero Trust**. The first time, choose a team name: your team's domain is `<team>.cloudflareaccess.com`. The
   name shows later under Zero Trust, Settings.
3. Turn on the code by email: Zero Trust, **Integrations**, **Identity providers**, **Add new identity provider**,
   **One-time PIN**. A new team does not have it by itself.
4. Zero Trust, **Access controls**, **Applications**, **Create new application**, **Self-hosted and private**. Make one
   for this hub alone.
5. **Add public hostname**: the hub's name, with the path `device`.
6. **Add public hostname** again: the same name, with the path `device/*`. Both are needed: a wildcard does not cover
   the path above it. Never add the whole name: computers and agents call `/v1/` with no sign-in, and it would shut them
   out.
7. **Access policies**: one policy, action **Allow**, that includes **Emails** (each address) or **Emails ending in**
   (`@example.com`). Everyone else is refused by default.
8. Sign-in: select **One-time PIN** alone.
9. **Session Duration**: 24 hours or less. Leave the policy's own duration the same as the application's: where it has
   one, that one counts.
10. **Cookie settings** (under Additional settings; another of Cloudflare's pages calls it Advanced settings): turn
    **HttpOnly** on. It is off by default. Leave the others as they are.
11. **Create**. Then edit the application and copy its **Application Audience (AUD) Tag**, under Additional settings.
12. Tell the Worker: **Workers & Pages**, this Worker, **Settings**, **Variables and Secrets**, **Add**, type Text,
    twice: `ACCESS_TEAM`, your team's domain (`<team>.cloudflareaccess.com`, with no `https://`), and `ACCESS_AUD`, the
    tag. Then **Deploy**. Neither is a secret, and a later `wrangler deploy` keeps both.
13. Check it. `https://<hub>/v1/hub` says `{"v":1,"devices":"ready"}`: `no-email` means one of the two settings is
    missing, `no-keys` that the team's domain is not one or could not be read. In a private window,
    `https://<hub>/device` asks for an email. A pairing link still opens with none.

What to know once it is on:

- **An address you take off the list keeps what it had until its session ends**, 24 hours at most: Access reads the list
  again only then. **Remove**, on Tabrika's own page, counts at once.
- **The email opens the page, and adds or allows nothing.** A device is added by the person at their computer: they pass
  its own check, and type the code the device shows. It then allows an agent with its own passkey, each time (0.22.0).
- **Keep the hub's name.** A passkey works at the very address it was made for. Under another name, each phone has to be
  removed and added again.
- **Do not use the Worker's own Access tab** (Protect this Worker behind Access). It covers every address, `/v1/`
  included, and Cloudflare refuses a WebSocket there. If your account protects all its Workers that way, this hub needs
  to be left out of it.
- **To stop devices**, delete the two settings: the hub answers none from then on, and pairings go on.
