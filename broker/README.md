# The meeting point

The Cloudflare Worker that remote pairings meet through. Tabrika names none of its own: whoever wants an agent on
another computer to use their browser deploys this on their own Cloudflare account, then saves its address with
`tabrika meeting-point <host>`. An agent that runs anywhere and a browser's Tabrika each connect to it, and it passes
encrypted bytes between them. It never sees a key, a page or a
token. One Durable Object holds each pairing: it keeps two hashes and nothing else, its sockets sleep when idle, and it
deletes itself when the pairing ends, at the latest 7 days and 10 minutes after it was made.

- `src/room.ts`: the logic, with no Workers import, tested by `node --test test/broker.test.ts`.
- `src/worker.ts`: the Worker's routes and the Durable Object (`PairingRoom`).
- `src/types.ts`: the few Workers types it uses, so it needs no dependency.
- `wrangler.toml`: the Worker `tabrika-pair`, its Durable Object, and its custom domain.

## What it stops, and what it does not

- Only a seat's secret opens a socket, and only the two sockets of one connection meet. When both seats re-register
  after the first handshake, every socket opened with the link's secrets closes and those secrets work no more.
- A web page is refused, a body is read only up to 2 KiB, and each address may make 10 rooms and 300 other calls a
  minute. Cloudflare counts this per location, so it slows a flood without stopping it. A room nobody confirms deletes
  itself after 10 minutes.
- When both seats re-register, it closes the relay's control socket and the first connection too (code 4004). The relay
  reconnects with its new secret, and an agent that gets 503 ("the browser is not connected") retries for a few
  seconds.
- It cannot tell who answers a link first. Someone who reads the link before the person opens it can take the
  browser's seat. The 6-digit check number is the defence: the agent and the person's Tabrika page each show one, and
  they differ when anyone sits in between. The skill tells the agent to work only once the person says the numbers
  match.

## Deploy your own

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/spiceopenlab/tabrika/tree/main/broker)

1. Click the button, sign in to Cloudflare and click Deploy. It makes the Worker `tabrika-pair` and its Durable Object
   `PairingRoom` on your account, at `tabrika-pair.<your account>.workers.dev`. The Workers Free plan covers it.
2. Optional, a name of your own: in Cloudflare, open the Worker, then Settings, Domains & Routes, Add, Custom domain, and
   type a name in a domain of that account, e.g. `tabrika.example.com`.
3. On the computer whose browser agents will use: `tabrika meeting-point <its address>`. Tabrika checks that it answers,
   then your browsers take remote links on that address. From 0.20.0 you may save several, each with a name
   (`--name Work`); Tabrika's page calls each a hub, and none of them learns of another.
4. Optional, a fuller check from a clone of this repo: `pnpm smoke-broker <its address>`. Every line says `ok`.

From a terminal instead of the button, in this folder: `pnpm dlx wrangler@4.175.0 login`, then
`pnpm dlx wrangler@4.175.0 deploy`. To take it down: delete the Worker in Cloudflare, or
`pnpm dlx wrangler@4.175.0 delete --name tabrika-pair`; every pairing made through it then ends, and
`tabrika meeting-point --off <its address>` stops your browsers waiting for its links.
