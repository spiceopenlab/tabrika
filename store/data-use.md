# The store's questions on data

The answers for the store's form, each with what the code does. A person reads the form's own words again before they
answer: these were written without it. The long version is the privacy policy, [docs/privacy.md](../docs/privacy.md).

## Does it run code from elsewhere?

No. Every script is in the package. `scripts/store-package.ts` makes no package that loads a script from an address, or
that runs text as code. A page an agent works in runs its own scripts, as in any browser, and the agent may run
JavaScript in that page through Chrome's debugger, as in the browser's developer tools; none of that runs as the
extension.

## What data does it handle?

It hands the data below to Tabrika's program on the same computer, and nothing to its makers. The form counts that as
handling, so the answer is yes for:

- **Personally identifiable information:** the address of the account the browser profile is signed in to, which names
  the browser to the agents. Also what a page an agent works in shows.
- **Web history:** the address and the title of the tabs that are open, as they open and change, so that an agent finds
  its own. Never the browser's history: it does not ask for it.
- **Website content:** what an agent reads of the pages it works in: text, pictures, files it downloads. By the same way,
  the text the person last copied in any program, when an agent pastes it in such a page, and what a page's camera or
  microphone gives where the site may use them. If the form has a line of its own for the clipboard, tick that too.
- **Authentication information:** an agent can read what signs the person in on the pages it works in: a cookie the site
  does not hide from scripts, a token the page keeps, a password in a field or in the form a page sends, and a key or a
  token in a request's header. The value of a sign-in cookie (`HttpOnly`) is withheld from every agent but one the person
  paired, on a site they let it change. Cookie headers are taken out of the traffic for every agent, and `Authorization`
  headers for a paired one alone.
- **Location:** the extension asks for none and keeps none. But an agent the person paired may turn location on for its
  sites and then read it there by JavaScript, and an agent on this computer can on a site the person allowed it for.
- **User activity:** the network traffic of a tab an agent works in, when the agent asks for it. It records no click, key
  or mouse movement of the person.

And yes, as website content only, for **health**, **financial and payment** information and **personal communications**:
the extension looks for none, and an agent the person sends to such a page reads what it shows.

For an agent the person paired, the extension can set whether its sites may use location, notifications, the camera, the
microphone and the clipboard. What it sets holds in the person's own tabs on those sites too, until the pairing ends, at
most 7 days. It never changes one the person chose.

## The three statements

- **Data is not sold, nor given to others beyond what the store allows:** true of the extension and its program, which
  send the makers nothing. The person's agent gets what it reads: one on their computer while This computer is on in
  Tabrika, as it is after a new install and as the store page says, or on their Allow; one elsewhere on their Allow
  alone.
- **Data is not used for anything but the single purpose:** true. All of it serves an agent the person let in.
- **Data is not used to judge credit or to lend:** true.

## Privacy policy

`[public address of docs/privacy.md]`
