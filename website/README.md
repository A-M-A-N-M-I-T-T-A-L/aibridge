# aibridge website

Marketing and docs site for [`aibridge`](https://github.com/A-M-A-N-M-I-T-T-A-L/aibridge).
Astro 5 static build with Tailwind v4 (`@tailwindcss/vite`) and React islands,
styled with the Hallmark Cobalt theme (`design.md`).

```sh
npm install
npm run dev       # http://localhost:4321/aibridge
npm run build     # dist/ (built under the /aibridge base)
npm run preview
npm run check     # astro check
```

- Design tokens and base rules live in `src/styles/tokens.css`, `src/styles/base.css`,
  `src/styles/tailwind.css`, and `src/styles/global.css`.
- Typography: Familjen Grotesk (display), IBM Plex Sans (body), JetBrains Mono (code/wire).
- `src/lib/base.js` prefixes internal hrefs with the GitHub Pages base (`/aibridge`).
- `src/lib/providers.ts` is the single source of truth for provider rows, tiers, and notes
  shared across `/`, `/providers`, and `/docs`.
- The AI assistant lives in `src/components/assistant/` (`Assistant.tsx` island,
  `upstream.ts` local-gateway probe + SSE parsing, `renderer.tsx` tiny inline renderer).
  It prefers the local gateway at `127.0.0.1:8787` and falls back to a public keyless
  OpenAI-compatible endpoint; no analytics, no keys.
- Provider logos are self-contained assets in `public/logos/`.
