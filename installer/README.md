# tabrika (installer)

Installs [Tabrika](https://github.com/spiceopenlab/tabrika) on a Mac: AI agents use your own browser (Chrome, Brave or
Edge), with your sign-ins, in background tabs that never take your screen.

```sh
npx tabrika install chrome   # or brave, edge
```

It checks the Mac's tools (git, pnpm, agent-browser 0.45 or later: it says the `brew install` line when one is
missing), clones the public repository into `~/.tabrika/app`, and checks that its newest commit is a release tag signed
by a key this package carries, before any of its code runs. Then it runs Tabrika's own install, which asks you for the
browser's three clicks once. From then on Tabrika updates itself, to signed releases only. This package holds only the
installer: the guide is the [README](https://github.com/spiceopenlab/tabrika#readme).
