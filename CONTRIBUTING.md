# Contributing to `aibridge`

Thanks for contributing! `aibridge` turns AI chat websites into local
OpenAI-compatible APIs while keeping credentials strictly local.

## Branch & workflow

- Base PRs against **`master`**.
- Keep changes focused, run checks locally, and update relevant docs (including
  `research/providers/<id>.md` when a wire protocol changes).

## Local checks

```bash
npm install
npx tsc --noEmit    # strict typecheck
npm test            # offline vitest suite (msw + fake transports/terminal)
npm run build       # tsup ESM + dts + postbuild smoke import
```

When touching `website/`:

```bash
cd website
npm install
npm run check       # astro check
npm run build       # static build → website/dist
```

Note: Everyday users and CI do **not** need `npx playwright install`. Local
login and browser-context fallbacks auto-detect installed Chrome, Brave, Edge,
Chromium, or Vivaldi (override with `AIBRIDGE_BROWSER_EXECUTABLE`).

## Adding or updating a provider

1. Document the reverse-engineered wire format in `research/providers/<id>.md`
   (URLs, headers, request/response schemas, SSE/WS frames, error codes, auth).
2. Implement `src/providers/<id>.ts` strictly from that spec; export pure wire
   helpers (parsers, body builders) for unit tests.
3. Register the provider in `src/core/registry.ts` (and capability overrides in
   `src/providers/adapter-bridge.ts` if applicable).
4. Add offline tests in `tests/<id>.test.ts` using `msw` or an injectable fake
   socket/browser transport.
5. Update provider status tables in `README.md`, `AGENTS.md`, and `TASK.md`.

## Safety & privacy rules

- **Never commit live cookies, tokens, HAR files, or `sessions.json`.** Scrub
  fixtures before committing; always use an isolated `AIBRIDGE_HOME` temp
  directory when testing locally.
- **No anti-bot evasion or captcha forging.** Do not add stealth spoofing,
  captcha-solving bypasses, or copied code from untrusted/malicious repos.
- Keep unit tests completely offline — no live network calls in `npm test`.
