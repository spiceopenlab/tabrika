# The design kit's style files

Copied unedited from `@spiceopenlab/ui` 0.99.0 and `@spiceopenlab/tokens` 0.99.0 (Apache-2.0, `LICENSE`):

- `reset.css`, `base.css` and `classes.css` are the first package's `dist` files of the same names.
- `tokens.css` is the second package's `dist/salt.css`.
- `theme.css` is what its `createTheme` makes of: name `tabrika-indigo`, action `#4f3fd6`, accent `#9b4bea`, neutral hue
  285, radius 0.5, font Inter. Its `checkTheme` finds nothing wrong with it.

SPICE Open Lab, Copyright 2026 SPICE Finance Ltd and the SPICE Open Lab contributors.

- `inter.woff2` is the Latin file of `@fontsource-variable/inter` 5.2.8, the Inter typeface, Copyright 2016 The Inter
  Project Authors (SIL Open Font License 1.1, `inter-LICENSE`). `font.css` names it.

`node scripts/kit-check.ts` refuses a file here that differs from `hashes.json`, and a page of ours that uses anything
but the kit's classes. A part the kit lacks is asked of the kit, never drawn here.
