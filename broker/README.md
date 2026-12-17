# The meeting point

The Cloudflare Worker that remote pairings meet through, at `pair.spiceopenlab.com`. An agent that runs anywhere and a
browser's Tabrika each connect to it, and it passes encrypted bytes between them. It never sees a key, a page or a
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

## Deploy (a person, with Cloudflare access to the spiceopenlab.com zone)

Wrangler is Cloudflare's own command line tool. These commands run it once without installing it.

1. Sign in once: `pnpm dlx wrangler@4.175.0 login`. It opens Cloudflare in your browser.
2. From this folder: `pnpm dlx wrangler@4.175.0 deploy`. It makes the Worker `tabrika-pair`, its Durable Object
   `PairingRoom`, and the custom domain `pair.spiceopenlab.com`, with its DNS record in the spiceopenlab.com zone. The
   Workers Free plan covers it.
3. From the repo's root: `pnpm smoke-broker`. Every line says `ok`, and the last says the meeting point works.

To take it down: `pnpm dlx wrangler@4.175.0 delete --name tabrika-pair`. Every pairing made through it then ends.
