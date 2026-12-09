# RecipMe — Smart Recipe Manager

Mobile app to create, organize and import recipes — with AI-powered
extraction from social media posts.

**Monorepo:** `apps/mobile` (Expo + React Native) · `apps/api` (Express +
TypeScript) · `packages/shared` (Zod contracts shared by both ends).

> Phase 1 complete: infrastructure merged and verified on Windows 11 +
> Android (Expo Go). Product features land in later phases — see
> `docs/phase-0-analysis.md` for the approved architecture and
> `docs/follow-ups.md` for pending review items.

## Tech stack

| Layer | Choices |
|---|---|
| Mobile | Expo SDK 58, React Native 0.88, Expo Router, TypeScript strict |
| API | Express 5, TypeScript strict, Zod-validated env, pino logger |
| Contracts | `packages/shared` — Zod schemas compiled to `dist` |
| Tests | Jest, ts-jest, Supertest, jest-expo, RNTL |
| Tooling | npm workspaces (single lockfile), ESLint flat config, Prettier |

## Prerequisites (Windows)

- **Node.js 22.13+ or 24.3+** (LTS; `.nvmrc` pins 22 — dev used v24, CI
  tests on 22). Expo SDK 58 does **not** support Node 20 or earlier —
  <https://nodejs.org>
- **npm ≥ 10** (ships with Node)
- **Git for Windows**
- For mobile dev: **Expo Go** on your Android/iOS device, or an emulator.

## Install

```bash
git clone https://github.com/ayozegr05/recipe-manager.git
cd recipe-manager
npm ci
```

`npm ci` installs every workspace from the single root `package-lock.json`.

## Configure environment

```powershell
# API — PowerShell
Copy-Item apps\api\.env.example apps\api\.env
# cmd:  copy apps\api\.env.example apps\api\.env
# bash: cp apps/api/.env.example apps/api/.env

# Mobile — set the LAN IP of your dev machine (Expo Go needs it;
# localhost on a phone points to the phone itself)
Copy-Item apps\mobile\.env.example apps\mobile\.env
```

`EXPO_PUBLIC_API_BASE_URL` example: `http://192.168.1.20:3000/api/v1`
(find your IPv4 address with `ipconfig`). Expo inlines `EXPO_PUBLIC_*`
at bundle time — no dotenv plugin is used. Never put secrets in
`EXPO_PUBLIC_*`.

## Run (development)

```bash
# 1. Build the shared contracts package (required once; --watch optional)
npm run build -w @recipe-manager/shared
npm run dev   -w @recipe-manager/shared   # watch mode, optional

# 2. API on http://localhost:3000
npm run dev -w @recipe-manager/api
#   → GET http://localhost:3000/health  (and /api/v1/health)

# 3. Mobile app (Expo dev server, scan QR with Expo Go)
npm run start -w @recipe-manager/mobile
```

The home screen calls `GET /health` on the API and validates the payload
with the shared Zod schema — a live demo of the single-contract design.

### Expo Go against a local API (Windows)

- The phone and the PC must be on the **same Wi-Fi network**, and
  `EXPO_PUBLIC_API_BASE_URL` must use the PC's LAN IPv4 (never
  `localhost` — that resolves inside the phone).
- The API listens on all interfaces (`0.0.0.0`), but **Windows Defender
  Firewall may block inbound connections to `node.exe`**. The first run
  usually shows an allow-access prompt — accept it on private networks.
  If the app cannot reach `/health`, check *Windows Defender Firewall →
  Allow an app* and enable Node.js on private networks.

## Verify

```bash
npm run lint            # ESLint (flat config) across the repo
npm run typecheck       # tsc --noEmit in every workspace
npm run format:check    # Prettier
npm test                # Jest in shared + api + mobile
```

## Repository layout

```
apps/api/          Express API — core/ (config, logger, errors) + modules/
apps/mobile/       Expo app — src/app/ (Expo Router) + src/features/ + src/lib/
packages/shared/   Zod schemas + constants → compiled to dist/
docs/              phase-0-analysis.md, phase-1-notes.md, follow-ups.md
.github/           workflows/ci.yml, PULL_REQUEST_TEMPLATE.md
```

## Workflow

- Branches: `feature/*`, `fix/*`, `refactor/*`, `docs/*` — never on `main`.
- Conventional Commits, one scoped PR per feature. See `CONTRIBUTING.md`.
- `main` is protected: PR-only merges, linear history, CI checks required.
- Technical language of the repo (code, commits, docs): **English**.
