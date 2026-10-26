# websession website

Marketing + docs site for the [`websession`](https://github.com/websession/websession) npm package.
Astro 5 static build, vanilla CSS, no UI frameworks.

```sh
npm install
npm run dev       # http://localhost:4321/websession
npm run build     # dist/ (built under the /websession base)
npm run preview
npm run check     # astro check
```

- Design tokens live in `src/styles/global.css` (`--paper`, `--panel`, `--hairline`,
  `--ink`, `--dim`, `--amber`, `--violet`).
- Fonts: Bricolage Grotesque (display), Spline Sans Mono (body), IBM Plex Mono (code/labels).
- `src/lib/base.js` prefixes internal hrefs with the GitHub Pages base.
- Provider data is duplicated by hand in `src/components/ProviderTable.astro`
  (single source for the landing page, the docs page and `/providers`).
