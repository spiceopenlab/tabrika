# A meeting point of your own

[Back to the README](../README.md)

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/spiceopenlab/tabrika/tree/main/broker)

1. Click the button, sign in to Cloudflare and click **Deploy**. The meeting point ([broker/](../broker/)) runs on your own account,
   on the Workers Free plan, at `tabrika-pair.<your account>.workers.dev`.
2. Optional: give it a name of yours. In Cloudflare, open the Worker, then Settings, Domains & Routes, Add, Custom
   domain, and type a name in one of your domains, such as `tabrika.example.com`.
3. On the computer whose browser the agents will use:

   ```sh
   tabrika meeting-point tabrika.example.com   # checks that it answers, then saves it
   ```

Your browsers then take remote links on the addresses saved here only. `tabrika meeting-point` shows them; with one
saved, `tabrika meeting-point --off` turns remote pairing off. [broker/README.md](../broker/README.md) has the terminal way and the details.

**Before you add a phone or another browser (0.21.0)**, the meeting point needs a sign-in by email, which whoever
deployed it sets once in Cloudflare: [broker/README.md](../broker/README.md) has each step. Until then it pairs as before
and answers no device.

**Deployed before 0.22.0?** A link opened on a phone has no **Allow from this device** there until whoever runs the
meeting point deploys it once more: two commands, no setting to change, and the phones you added stay
([broker/README.md](../broker/README.md#update-a-hub-you-deployed-before-0240)). Until then everything else works as before.
One from before 0.24.0 needs the same for the notifications on a phone (below).

**Adding a phone or another browser (0.21.0).** You add it to a hub once, and it can then allow an agent from where you
are (0.22.0, below). Tabrika's page lists them under **Phones and other browsers**, for the hubs that are on in this
browser, with the day each was added and last used:

1. **Add a device.** Your computer asks for Touch ID, your password or Windows Hello, then the page shows a QR code and
   **Copy the link**. They work for 5 minutes, and for one device.
2. On the phone, scan the code and sign in by email. In another browser, open the link. The page there makes a passkey
   with Face ID, Touch ID or Windows Hello, then shows a code like `482 915`.
3. Type that code on Tabrika's page, look at the device's name and email, and click **Add this device**.

- You may close Tabrika's page meanwhile: opened again, it shows the same invite. **Cancel**, a third wrong code, a fourth
  device that asks, or Tabrika stopping ends it. **Try again** makes a new one.
- In your other browser profiles the page asks about that device once: **Yes, here too**, which asks your computer again,
  or **Not here**.
- **Remove** takes it out of every browser of this computer at once. It names the agents that phone allowed here, with one
  tick to stop them too, on at first, which also counts for your other browsers. The passkey stays on the phone, among its
  passwords: delete it there.
- Switching a hub off in a browser makes that browser forget the hub's devices. Your other browsers keep them.
- **Its hub no longer knows this computer** means the server lost what it kept, or was set up again: remove the device,
  then add it again.

**Allowing an agent from a phone (0.22.0).** Open the agent's link on a phone or a browser you added, and press **Allow
from this device**. Confirm it is you with Face ID, Touch ID or Windows Hello, read what the agent asks, choose its sites
and its time as you would on the computer, and allow it in one of your browsers. Your computer asks nothing: the phone's
own check stands for it.

- That browser must be open, hold that phone and have the hub on. It gives the agent what you allowed on the phone, on no
  site its link did not ask, and checks both itself ([SECURITY.md](../SECURITY.md)).
- A phone allows only the agents that browser already knows. To let it allow a new one too, switch on **New agents may be
  allowed from a device**, under your devices in Settings. It is off at first, for each hub and in each browser, and your
  computer asks for Touch ID, your password or Windows Hello before it goes on. You then type the new agent's code on
  the phone. It goes off again when you switch the hub off there, or remove the last device of that hub.
- An agent allowed so says **Allowed from** and the phone's name under **Working now**, and **Stop** ends it as any other.

**What the phone shows (0.22.0).** Nothing of your computer until you confirmed it is you, and then the question your
computer would show, with the sentence beside **Allow** that says what that click gives.

- Each Allow takes one more look at your face, your finger or its code. If what is asked changes meanwhile, nothing is sent
  and the page says so.
- An agent's first change on a site is asked once more, on the computer and here, unless you ticked **Skip the second
  question** (next part).
- With several browsers open, you pick the one that takes it. When none of them can, the page says to open the link on the
  computer.
- Allowed, it says until when, with **Stop it now**. Answered in another place, over, or refused, it says that.
- With your computer asleep it waits and goes on by itself. After the phone slept, or 10 minutes, it asks you to confirm
  again.
- Open `/device` at the meeting point's address, with no link, to see the agents that wait and those that work, each with
  **Stop**, and your devices, each other one with **Remove**. The agents a device allowed go on when you remove it there.

**An agent's first change, on the phone (0.23.0).** When an agent you allowed on that phone first tries to change
something on a site, the phone's page shows a card at the top: which agent, which site, in which of your browsers, and
until when it could then act as you there.

- **Allow changes** asks for your face, your finger or your code, and opens that one site to that agent, as the same
  button on the computer does. **Keep it read-only** asks for nothing. Your computer's own check at Allow is not asked too:
  the phone's stands for it.
- It is on the page at the meeting point's `/device` address. The question waits 5 minutes, and the agent is told how it
  ended. From 0.24.0 the phone can tell you that it is there (next part).
- It is on your computer at the same time. Answered there first, the card on the phone says so, and the other way round.
- Only the device that allowed the agent shows it. An agent you allowed on the computer asks there alone.
- It needs 0.23.0 on the computer and at the meeting point. With an older one the phone shows no card, and your computer
  asks as before.

**A notification on the phone when an agent waits (0.24.0).** Open `/device` at the meeting point's address on the
phone, and under **Notifications** switch on **Tell me when an agent is waiting**. The phone then tells you when a link
it may answer, or the first change of an agent it allowed, waits for you and you are not looking at that page. Tap it:
the page opens, and you confirm it is you as always.

- It says "An agent is waiting for your answer", and never which agent or which site: whoever sees the phone's lock
  screen reads no more than that, beside Tabrika's name or the meeting point's address.
- **On an iPhone or an iPad**, it needs iOS or iPadOS 16.4 or later, and the page on your Home Screen: tap **Share**,
  then **Add to Home Screen**. Open Tabrika from there: the Home Screen keeps its own sign-in, so the first time it has
  you sign in and confirm it is you again, and the switch is there. The page in Safari says so in place of the switch,
  and one opened from the Home Screen of an older system says to update it.
- It comes once an agent has waited 10 seconds with no answer. A phone gets one every 30 seconds at most, for all that
  waits, and none for what you had in front of you on that page.
- It is off at first, on every device. A device in the lists of two of your computers has it once for each: the page
  turns it on for the computer it opened with.
- The same switch turns it off, and it stays off: no page of that browser turns it on again by itself, after a reload
  or in another tab. If you blocked the notifications of that page, it says so: allow them in the phone's own settings
  first; while they are blocked, the switch still turns off an address the phone kept. A device you remove gets none.
- When the phone's browser replaces its address by itself, your computer has the new one the next time you open the
  page. None comes until then.
- Your computer sends it, so it has to be awake, with the browser that has Tabrika open. It goes encrypted through the
  service that the phone's browser uses for notifications: Apple's, Google's, Mozilla's or Microsoft's, and no other.
  The meeting point is not on the way ([SECURITY.md](../SECURITY.md)).
- It needs 0.24.0 on the computer and at the meeting point. With an older one the page has no **Notifications**, and the
  rest works as before.

**Several, kept apart (0.20.0).** Tabrika's own page calls a meeting point a **hub**: they are the same thing. Save one
for work and one for yourself, each deployed on its own account, up to 20, each with a name of 1 to 40 characters:

```sh
tabrika meeting-point tabrika.example.com --name Work
tabrika meeting-point personal.example.net --name Personal
tabrika meeting-point                              # lists them, name and address
tabrika meeting-point --off personal.example.net   # removes that one; with several saved, --off needs the address
```

- On Tabrika's page they come after **This computer**, the hub of the agents on this computer, which is there from the
  install, needs no server and is not in this list ([use.md](use.md#this-computer-the-first-hub)).
- The first one you save is on in each browser profile. A later one saved by this command is off until you switch it
  on, in Tabrika's own page (click its icon) in each profile that should take its links.
- An address is one hub, however you type it: save it again with another `--name` to rename it.
- Removing one ends the pairings made through it and closes their tabs, and ends the links of it that wait; the others
  go on. Before 0.20.0 a pairing outlived `--off`. The server itself stays on its account until you delete it there.
- The page does the same as the command: Settings, then **Add a hub**, **Rename** or **Remove**. An address that does not
  answer is not saved, and what you typed stays. A second or later hub added there is on in that browser at once, and
  off in your others.
- **On or off, in each browser.** So the work profile can take the work hub's links and the personal one its own. A link
  of a hub that is off opens a page that says so, with a button to that hub's switch, and Tabrika sends the hub nothing.
  Switching a hub off stops its agents in that browser, as Stop does; your other hubs and the agents on this computer
  go on.
- **Forget** is about the agent, not one hub: its access through every hub ends, and it shows its code the next time.
- No hub learns that you saved another ([SECURITY.md](../SECURITY.md)).
- They are kept in `~/.tabrika/hubs.json`. A list Tabrika cannot read is renamed beside it (`hubs.json.damaged-…`),
  never deleted, and the command says so: save your hubs again.
- The phones and other browsers you add to them (0.21.0) are kept in `~/.tabrika/devices.json`, which only you can read,
  up to 10 for each hub. Removing a hub removes its devices; renaming it keeps them. One that was not used for 90 days is
  removed by itself (0.22.0). A list Tabrika cannot read is renamed beside it in the same way, and the relay's log says
  so: add them again.
