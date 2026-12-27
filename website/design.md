# Design: aibridge website

The locked system. Every page under `website/` shares these tokens, faces, controls, and motion rules.

## System
- Genre: modern-minimal
- Shape of the first page: Field + Workbench
- Theme: Cobalt (dealt 1/3, seed `local-openai-compatible-api-gateway-4b03·8518012b·2026-12-27·r0`)
- Axes: light/grotesk-sans/cool · posture: restrained

## Tokens
`src/styles/tokens.css` is the source of truth. Key roles:
- Paper: `--color-paper` (`oklch(98.6% 0.005 250)`), `--color-paper-2`, `--color-paper-3`, `--color-paper-pure`
- Ink: `--color-ink` (`oklch(21% 0.028 262)`), `--color-ink-2`, `--color-muted`
- Rules: `--color-rule`, `--color-rule-2`
- Graphite: `--color-graphite` (`oklch(21% 0.024 262)`), `--color-graphite-2`, `--color-graphite-ink`, `--color-graphite-muted`
- Accent: `--color-accent` (`oklch(50% 0.195 258)`), `--color-accent-2`, `--color-accent-wash`, `--color-accent-ink`, `--color-accent-edge`
- Fonts: `--font-display` (`Familjen Grotesk`), `--font-body` (`IBM Plex Sans`), `--font-outlier` (`JetBrains Mono`, code and ASCII traffic field only)
- Cut corners: `--cut` (8px), `--cut-l` (16px), `--radius-card` (8px), `--radius-input` (6px)

## Controls
- Primary: cobalt keycap (`.key--primary`) · 6px radius · 46px min-height · 3px bottom edge
- Secondary: key-face white keycap (`.key`) · same radius, height, and 3px bottom edge
- Code/command chip: cut-corner border surface (`.install`) with working copy keycap
- Status: plain text with Lucide icon, never filled pills

## Motion
- Calm, minimal: subtle 8px arrival settle, 30 fps pointer-reactive ASCII flow field on hero canvas (paused off-screen and under reduced motion), one ambient log loop with pause control.

## Exports
`src/styles/tokens.css`, `src/styles/base.css`, `src/styles/tailwind.css`, `src/styles/global.css`.
