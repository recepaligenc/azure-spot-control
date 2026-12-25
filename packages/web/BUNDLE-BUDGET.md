# Web bundle budget

Owner decision, 2026-11-03: **400 KiB (409,600 bytes), warning only**.

`corepack yarn workspace @idlezero/web build` measures the production output automatically.
To measure an existing build, run `corepack yarn workspace @idlezero/web bundle:budget`.
The build writes `dist/bundle-budget.json` with each counted asset and its size.

The metric sums separately gzip-compressed (level 9) JavaScript and CSS files in
the Vite manifest's static entry/import graph. Shared files count once. Dynamic
imports, fonts, images, source maps, API traffic and HTTP headers are excluded.
This is a reproducible build metric; deployed HTTP compression may differ.

An over-budget build prints `WARNING: bundle budget exceeded` and succeeds.
Missing or incomplete build evidence fails measurement instead of reporting zero.
The original Vite raw chunk-size warning is a separate check.

Baseline after integration: 395,453 bytes of startup JS+CSS gzip, below the budget.
The build changes no application behavior or visual layout.
