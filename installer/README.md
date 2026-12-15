# tabrika (installer)

Installs [Tabrika](https://github.com/spiceopenlab/tabrika) on a Mac: AI agents use your own browser (Chrome, Brave or
Edge), with your sign-ins, in background tabs that never take your screen.

```sh
npx tabrika install chrome   # or brave, edge
```

It checks the Mac's tools (git, pnpm, agent-browser 0.45 or later: it says the `brew install` line when one is
missing), clones the public repository into `~/.tabrika/app`, and checks that its `main` is a release tag signed by a
key this package carries, and not older than this package, before any of its code runs; a copy that fails is removed.
On a Mac that has Tabrika already (its `tabrika` command), it uses that copy. Then it runs Tabrika's own install, which asks you for the
browser's three clicks once. From then on Tabrika updates itself, to signed releases only. This package holds only the
installer: the guide is the [README](https://github.com/spiceopenlab/tabrika#readme).
