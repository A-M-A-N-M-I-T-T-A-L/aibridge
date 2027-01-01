# Releasing `aibridge` on the npm Registry

This guide walks through publishing **`aibridge@0.1.0`** (and future releases) to [npmjs.com](https://www.npmjs.com/) from this repository.

> **Current repo state:**
> - Unscoped `aibridge` was rejected by npm typosquat protection (`403 Package name too similar to existing package ai-bridge`).
> - Package name in `package.json` is now **`ai-bridge-router`** (all variants — `ai-bridge-router`, `aibridgelocal`, `ai-bridge-local`, `ai_bridge_local`, `aibridge.local` — return `404`), while the CLI command remains **`aibridge`** (`"bin": { "aibridge": "dist/cli.js" }`).
> - Alternative if you prefer a scoped name: **`@shinyuu/aibridge`** (explicitly suggested by npm).
> - GitHub repo About metadata, Topics, CI (`Core Node 20`, `Core Node 22`, `Website`), and Release `v0.1.0` are live.
> - Tarball preview (`npm pack --dry-run`): **1.6 MB compressed / 5.7 MB unpacked / 50 files** (`dist/`, `assets/`, `README.md`, `LICENSE`).
> - Local npm auth status: signed in as **`shinyuu`**.
> - Note: the GitHub repo is currently **Private**. Making it **Public** in GitHub *Settings → General → Danger Zone* is recommended before publishing so links in `package.json` (`repository`, `bugs`, `homepage`), GitHub Pages, and npm Provenance work for external users.

![GitHub repository ready with About, topics, green CI, and v0.1.0 release](images/npm-guide/04-github-repo-ready.png)

---

## Step 1 — Create or sign in to your npm account & enable 2FA

1. Open [https://www.npmjs.com/signup](https://www.npmjs.com/signup) (or [login](https://www.npmjs.com/login)) in your normal browser and verify your email address.
2. Enable **Two-Factor Authentication (2FA)** under *Account Settings → Two-Factor Authentication* (use an authenticator app or passkey; npm enforces 2FA/passkeys for publishing).

---

## Step 2 — Confirm the package name is still available

Run:

```bash
npm view ai-bridge-router
```

An `E404` response means `ai-bridge-router` is free to claim (note: unscoped `aibridge` returns 404 on `GET` too, but fails on `PUT` because `ai-bridge` already exists — always check hyphenated variants as well):

![npm view aibridge confirming 404 availability](images/npm-guide/02-name-available.png)

If someone claims `aibridge` before you publish, change `"name"` in `package.json` to a scoped name such as `"@a-m-a-n-m-i-t-t-a-l/aibridge"` and publish with `--access public`.

---

## Step 3 — Verify `package.json` & inspect the exact tarball

Everything you need to ship is already configured in `package.json`:

- `"bin": { "aibridge": "dist/cli.js" }`
- `"exports"` for `.`, `./gateway`, and `./control`
- `"files": ["dist", "assets", "README.md", "LICENSE"]` — ships the compiled CLI/library, offline dashboard (`dist/ui/`), DeepSeek PoW wasm (`assets/deepseek-pow.wasm`), and TinyASR wasm/worker (`assets/tinyasr/`), while excluding `tests/`, `dashboard/` source, `website/`, and any local sessions.
- `"engines": { "node": ">=20.10" }`

Run the pre-flight checks and inspect the tarball:

```bash
npx tsc --noEmit
npm test
npm run build
npm pack --dry-run
```

Confirm no `.env`, `sessions.json`, `vault.json`, or unrelated folders appear:

![npm pack --dry-run output showing 50 clean files and 1.6 MB tarball](images/npm-guide/01-pack-dry-run.png)

---

## Step 4 — Authenticate locally and publish `v0.1.0`

In PowerShell (from `D:\projects\websession_as_api`):

```bash
npm login
npm whoami
npm publish --access public
```

- `npm login` opens your browser for authentication and 2FA confirmation.
- `npm whoami` prints your npm username once signed in.
- `npm publish --access public` uploads `aibridge-0.1.0.tgz` to `https://registry.npmjs.org`.

![Commands to authenticate, verify, publish, and smoke-test on npm](images/npm-guide/03-publish-commands.png)

> **Optional tip — smoke-test the tarball locally before publishing:**
> ```bash
> npm pack
> npm install -g ./aibridge-0.1.0.tgz
> aibridge --version
> Remove-Item ./aibridge-0.1.0.tgz
> ```

---

## Step 5 — Verify the live package & GitHub release

```bash
npm view ai-bridge-router version bin dist.tarball
npm i -g ai-bridge-router
aibridge --version
```

You should see `0.1.0` and the package page live at `https://www.npmjs.com/package/aibridge`. Your matching GitHub Release `v0.1.0` is already published:

![Published GitHub Release v0.1.0](images/npm-guide/05-github-release.png)

---

## Step 6 — Publishing future releases

```bash
# 1. Bump version (updates package.json + creates a git commit & tag)
npm version patch   # or minor / major

# 2. Build, test, and verify tarball
npx tsc --noEmit && npm test && npm run build
npm pack --dry-run

# 3. Publish to npm and push commit + tag
npm publish --access public
git push origin master --follow-tags
```

### Optional: Automated publishing from GitHub Actions (Trusted Publishing / OIDC)

Once the repo is public and you have published `v0.1.0` once manually:

1. On `npmjs.com` → open `aibridge` → *Settings → Trusted Publisher* → connect `A-M-A-N-M-I-T-T-A-L/aibridge` with a workflow filename such as `publish.yml`.
2. Add a tag-triggered workflow (`.github/workflows/publish.yml`) with `permissions: { contents: read, id-token: write }` that runs `npm ci`, `npm --prefix dashboard ci`, `npm run build`, and `npm publish --provenance --access public` on `v*` tags — zero long-lived npm tokens stored in GitHub Secrets.
3. Alternatively, if you prefer a token, create a **Granular Access Token** on `npmjs.com` scoped strictly to `aibridge` (Read & Write, short expiration), store it as `NPM_TOKEN` in GitHub *Settings → Secrets and variables → Actions*, and pass `NODE_AUTH_TOKEN: ${{ secrets.NPM_TOKEN }}`.

---

## Troubleshooting

| Error | Cause & fix |
|---|---|
| `ENEEDAUTH` / `need auth` | Run `npm login` and verify with `npm whoami`. |
| `E403 Forbidden` on publish | Package name is taken or your account email/2FA isn't verified; verify email, enable 2FA, or use a scoped name (`@your-user/aibridge`). |
| `EOTP` | npm requested a one-time 2FA code — approve in browser or pass `--otp=123456`. |
| `E402 Payment Required` | Publishing a scoped package without `--access public` — always pass `--access public`. |
| `Missing dist/` after install | Make sure `npm run build` ran before `npm publish` (`files` includes `dist/`). |
