# Pairing: their browser, from another computer or a sandbox

A pairing lets you use a few named sites in one profile of the person's browser, for a set time. You ask with a link; they
open it and click Allow. `tabrika help pair` shows every option.

## 1. Choose what to ask for

- **The fewest sites the task needs**, at most 20. Each is `--read` (open and read); `--write` only for a site where you must
  send a form or save. A site covers its subdomains, so name the one host you need, never a parent, and no `*`. For a shared
  name such as `github.io`, name the exact site (`app.github.io`).
- **The shortest time that does it:** `--for 30m`. With none you get 1 hour; the most is 7 days.
- **An address of their own computer or network** (`localhost`, `192.168.1.10`) only when the task is on it.

## 2. Make the link

Whichever way you make it:

- Send it to the person in a private message, never a channel, and say why you need each site. It works once, for 10 minutes.
- Never open it yourself, never type its code, and never click Allow for them, by any means.
- When its page says that its hub is off in that browser, switching it on or using another browser is their choice; the link
  still works.

**From another computer.** Start this in the background and leave it running; it ends by itself within 22 minutes:

```bash
tabrika pair <agent> --remote <meeting point> --read <site,...> [--write <site,...>] \
  --for 1h --token-file <path> --require-keys
```

- The meeting point is the address the person gave you. They may have several, one for work and one of their own: use the one
  they named for this task. With none, point them to "A meeting point of your own" in the README.
- Use a new `<path>`, outside any repo.
- Keep `--require-keys`: it refuses a browser too old to prove who it is. Drop it only when they say that their browser
  cannot update yet, and tell them that the pairing is then not bound to a key.
- Never add `--skip-known-code` unless they asked you to.

**On the person's own computer**, from a sandbox: the same without `--remote` and `--require-keys`, in the background too. It
prints the link, asks no code and ends once they click Allow. Then go to section 4.

## 3. Follow it, one step at a time

```bash
tabrika pair next --token-file <path>                  # the step now
tabrika pair next --token-file <path> --after <step>   # waits for the step after that one
```

It waits up to 90 seconds, says what to do and gives the next command. Exit 7 is no failure: nothing yet, run the same command
again. Go on until it says `ready` or `ended`. `--json` gives the same as one object.

**The link and the code go in the last message of your turn.** They do not see what a command prints, and what you write
between two commands may not reach them. So start the next `pair next` in the background, then end your turn with the link (or
the code) in your message. With no background, end your turn all the same and run it once they answer.

| Step     | You do                                                                                                               |
| -------- | -------------------------------------------------------------------------------------------------------------------- |
| `link`   | End your turn with the link in your message, and why you need each site                                              |
| `code`   | End your turn with the 6 digits in your message, in the same conversation: they type them where they opened the link |
| `paired` | They clicked Allow. Ask whether they typed that code. On their yes only: `tabrika pair typed --token-file <path>`    |
| `ready`  | Work                                                                                                                 |
| `ended`  | It says why. When they refused, do not ask again unasked                                                             |

- Why you ask whether they typed it: someone else who opened the link first would have paired you with their own browser.
- A browser that already knows you may ask no code: then the step after the Allow is `ready`.
- To take back a link, stop the `tabrika pair` command: the link stops working at once.

## 4. Work

```bash
tabrika --token-file <path> status       # the sites they kept, and until when
tabrika --token-file <path> open <url>   # every command the same way
```

- **They may have kept less than you asked:** a site left out, Write lowered to Read, less time. Work with that list. When the
  task needs more, say which site and why, and ask for a new pairing once this one has ended.
- **The first change on a Write site** is blocked (`net::ERR_BLOCKED_BY_CLIENT`) until they allow it from a notification. Tell
  them, and do it again once they say that they allowed it. When they say no, stop writing on that site. With no answer in 5
  minutes, try again after 10 minutes or when they say so, not in a loop. (A program on the raw connection hears
  `Tabrika.firstWriteAllowed` or `Tabrika.firstWriteRefused`.) They may allow it with the link: that tick is theirs, so never
  ask for it.
- **That is not their yes to a message.** Sending, posting and deleting still wait for it, with the exact text.
- **Files:** `upload` sends your own file to their computer first (at most 100 MB each, 100 files and 500 MB in all).
  `download` gives you the bytes once: keep the file.
- **Cookies:** a sign-in cookie comes empty, but for a Write site's own once its first change is allowed. That value is the
  person's sign-in: never print, log or save it, and take it out of the browser only when they asked you to.
- **Site permissions** you set (location, camera and the like) also hold in their own tabs until the pairing ends, so set only
  what the task needs. One they set themselves stays as it is.
- **Never reach their computer or network another way.** What Tabrika refuses there is a guard, not a sandbox.
- **Blocked page, or a refused command:** the site is not on your list, or is Read only. Do not look for another way round.

## 5. Keep it safe, and end it

- The token file, and the files beside it, are secrets: never print, copy or commit them. `readable by others` or
  `can be read by others`: `chmod 600` it. `can be reached by others`: a key signer's socket is mode 600, in a folder of mode 700. Never loosen either.
- Use the pairing with the key it was made with. `bound to the key it was made with`: use the same `--key`, or ask for a new
  pairing.
- It ends at its time, or when they end it. `tabrika done` closes your tabs. `pairings`, `unpair` and `meeting-point` are the
  person's commands, on their own computer.
