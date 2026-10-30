# aibridge website

Marketing + docs site for the [`aibridge`](https://github.com/aibridge/aibridge) npm package
(repo URL is a publish-prep placeholder).
Astro 5 static build; Tailwind v4 (`@tailwindcss/vite`) powers the React islands;
the legacy pages stay vanilla CSS by design.

```sh
npm install
npm run dev       # http://localhost:4321/aibridge
npm run build     # dist/ (built under the /aibridge base)
npm run preview
npm run check     # astro check
```

- Design tokens live in `src/styles/global.css` (`--paper`, `--panel`, `--hairline`,
  `--ink`, `--dim`, `--amber`, `--violet`).
- Font: Bricolage Grotesque (display) + Spline Sans Mono (body) + IBM Plex Mono (code/labels).
- `src/lib/base.js` prefixes internal hrefs with the GitHub Pages base.
- Tailwind v4 + shadcn components (vendored under `src/components/ui/*.tsx`) are themed
  to the same tokens in `src/styles/tailwind.css`; Tailwind's preflight is NOT imported
  so the legacy markup keeps its exact styling. Islands reset themselves in a scoped
  base layer.
- The AI assistant lives in `src/components/assistant/` (`Assistant.tsx` island,
  `upstream.ts` local-gateway probe + SSE parsing, `renderer.tsx` tiny inline renderer).
  It prefers the local gateway at 127.0.0.1:8787 and falls back to a public keyless
  OpenAI-compatible endpoint; no analytics, no keys.
- Provider data is duplicated by hand in `src/components/ProviderTable.astro`
  (single source for the landing page, the docs page and `/providers`).
- Provider logos are self-contained tiles in `public/logos/*.svg`.
