# Security Policy

## Threat model

`aibridge` handles **live browser session cookies and tokens**, which grant the
same access as an account password. It is designed as a **single-user,
local-first** tool:

- Sessions, vault data, config, and blobs live locally under `~/.aibridge/`
  (override with `AIBRIDGE_HOME`, vault key via `AIBRIDGE_KEY`), never uploaded
  to any `aibridge` server.
- Session and key files are written with owner-only permissions (`0600` on POSIX)
  where supported.
- The daemon binds to `127.0.0.1` (default port `8787`) and rejects
  non-loopback hosts unless explicit API auth is configured.
- Control API routes (`/api/*`, `/events`) require the per-session
  `x-aibridge-token` header printed at startup; `/v1/*` can be locked down with
  `server.apiKeys` (or `--generate-key`).
- Prompts leave your machine only to the upstream AI provider you selected.
  Structured logs redact sensitive headers (`authorization`, `cookie`,
  `set-cookie`) by default.

## Responsible use & non-goals

- `aibridge` only automates a user's own logged-in session at human pace.
- We do **not** accept or ship captcha-bypassing, anti-detection spoofing,
  credential harvesting, or paywall-evasion features.
- Do not commit `~/.aibridge/`, `sessions.json`, cookies, tokens, or unscrubbed
  network captures to Git, issues, or PRs. If a credential is accidentally
  exposed, revoke it immediately by signing out on the provider's site.

## Reporting a vulnerability

Please report security issues privately rather than opening a public issue:

- Use GitHub **Security Advisories** (private vulnerability reporting) at
  <https://github.com/A-M-A-N-M-I-T-T-A-L/aibridge/security/advisories/new>.

Include affected version/commit, reproduction steps, and impact. Do **not**
include real session cookies, API keys, or account passwords in the report.
