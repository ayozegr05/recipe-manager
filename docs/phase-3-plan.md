# Phase 3 — Auth & Users: diagnosis and implementation plan

> Status: **draft for owner approval + independent technical review**.
> Diagnosis and planning only — no implementation in this document's PR.
> Written against `main` @ `2042144` (post PR #22 merge).

---

## 1. Baseline and repository status

| Item | State |
| ---- | ----- |
| `main` head | `2042144` — `feat(mobile): add signed standalone Android build` (PR #22 squash merge confirmed) |
| Working tree | clean (two untracked review artifacts at repo root, outside the tree) |
| Test baseline | **537 pass** — 516 mobile (37 suites incl. 7 signing-plugin tests) + 16 api (4 suites) + 5 shared |
| CI | green on PR #22; `protect-main` ruleset active (linear history, PR-only, required `ci` check) |
| Expo Go workflow | preserved — `android/` is gitignored; development continues via `npx expo start` |

## 2. Current state of the code (what exists)

- **`apps/api`**: Express 5 + pino + zod skeleton. `app.ts` (no `listen()`)
  mounts `apiV1.use('/health')`; `core/` has env config, error handler
  (`AppError` + normalized `{ error: { code, message } }`), redacting
  pino logger. **No database driver, no auth, no users module.**
- **`packages/shared`**: Zod contracts only — `health` schema + enums.
- **`apps/mobile`**: complete offline-first UI. Local recipes live in
  AsyncStorage via `features/recipes/lib/local-recipe-store.ts`
  (`@recipe-manager/local-recipes/v1`, versioned payload, hydration
  states `empty|ready|corrupt|error`, serialized writes) merged with
  read-only `DEMO_RECIPES` by `RecipesProvider`. Photos are files under
  `documentDirectory/recipe-photos/` referenced by filename.
  `lib/api.ts` exposes only `fetchHealth` (lazy `EXPO_PUBLIC_API_BASE_URL`,
  composed timeout + caller AbortSignal). **No auth context, no
  expo-secure-store, no TanStack Query installed yet.**

## 3. Confirmed architectural decisions (already approved in Phase 0)

These are **settled** — implementation follows them, they are not reopened:

| Decision | Source |
| -------- | ------ |
| **MongoDB + Mongoose**, `timestamps: true`, ObjectIds serialized as `string` | §3, D-level |
| `users` model: `email` (unique, lowercase, idx), `passwordHash`, `displayName`, `avatarUrl?`, `locale` (default `"es"`), `deletedAt?` (soft delete, GDPR purge after 30 days) | §3.1 |
| `sessions` model = refresh-token **family**: `_id`=`sid`, `tokenHash` (SHA-256, never plaintext), `previousHashes` bounded `$slice:-10` with `rotatedAt`, `deviceInfo?`, `expiresAt` (TTL idx), `revokedAt`, `revokedReason` | §3.2 |
| Access token: JWT **HS256, 15 min**, `{ sub, sid, typ:"access" }`; refresh: opaque 256-bit, **30 days**, rotated on every use | §5 |
| `requireAuth` is **stateless** (signature + `exp` + `typ` only); session lookup only at `/auth/refresh` and sensitive operations | §5 |
| Documented trade-off: revocation does not invalidate an already-issued access token (≤15 min window) | §5 |
| Atomic rotation via `findOneAndUpdate` on `(sid, tokenHash, revokedAt:null)`; classification of rejected tokens (grace window 30 s → `409 TOKEN_ROTATED`; real reuse → family revoke + `401`; unknown → `401`) | §5.1 |
| Passwords: **argon2id** (D9) | D9 |
| Mobile token storage: `expo-secure-store` (works inside Expo Go) — never AsyncStorage | §5 |
| API hardening: helmet, restricted CORS, `express-rate-limit` (auth 10/15 min/IP), body-size limits | §5 |
| Endpoint contract: `/api/v1/auth/{register,login,refresh,logout,sessions}` + `/users/me` | §4.1 |
| Integration tests: Jest + Supertest + `mongodb-memory-server` | §8 |
| Layered modules `routes → controller → service → model`; services never see `req/res` | §1.2 |
| Shared Zod schemas in `packages/shared` are the single contract source | §1.2 |

## 4. Open decisions requiring owner approval

### D-A. Guest/local mode vs mandatory authentication — **RECOMMENDED: guest mode**

The app today is fully functional offline with zero account. Forcing
registration at startup would regress that and contradict the
"standalone without PC" story validated in Phase 2E.3.

| Option | Offline startup | Local recipes kept | Risk |
| ------ | --------------- | ------------------ | ---- |
| **A. Guest mode (recommended)** | Yes, always | Yes, unchanged | More states to test (guest → register/login) |
| B. Mandatory auth | No — login wall on cold start | Migration forced at first login | Breaks airplane-mode usage; losing recipes on logout risk |

Recommended semantics under **A**:
- App boots into guest mode exactly as today; all local CRUD, photos,
  favorites, settings work without an account.
- `POST /auth/*` is invoked only from a Sign-in/Create-account surface
  (Settings → Account, and the import feature later — imports need
  server-side `userId` anyway).
- **Anonymous → authenticated**: on first login/register, local recipes
  stay local (Phase 3 does not sync — Phase 4 migration path in
  `docs/local-recipes-storage.md` already reserves this). Nothing is
  uploaded without an explicit user action later.
- **Account switching**: each user sees the same local store; server
  data is never merged into it in Phase 3, so no cross-account leakage
  can occur.
- **Logout**: revokes the session, clears secure-store tokens, and
  **never deletes or exposes local recipes** — they belong to the
  device, not the account. Copy in the confirm dialog must state this.

### D-B. Lost-response recovery during rotation — choose one

Registered follow-up: server rotated, response with new tokens never
reached the client; stored token is now in `previousHashes`.

| Option | Behavior | Trade-off |
| ------ | -------- | --------- |
| (a) `409` carries the current refresh token, bound to `sid` | Self-healing client | Attacker presenting a stale token inside the 30 s grace window also receives the live token — widens the theft window |
| (b) `POST /auth/refresh/recover` endpoint | Explicit, auditable recovery | Same exposure as (a) unless additionally bound (e.g. device-attested proof, which we do not have) |
| (c) Forced re-login (recommended) | No recovery path | A lost response logs the user out once — rare event (mobile refresh is single-flight, ~15 min cadence); zero added attack surface |

**Recommendation: (c)** for Phase 3, revisiting (a) only if field
telemetry shows real churn. The grace-window `409` already prevents
false positives for *concurrent* requests, which is the common case.

### D-C. Account deletion vs the ≤15 min access-token window

Phase 0 already documents the window. Options: (a) accept it (simplest;
a deleted account's token can still read public-ish surface for ≤15 min
but all mutating/owner-scoped ops re-check the session), (b) `tokenVersion`
claim + user lookup on every request (breaks the stateless guarantee),
(c) session check only on *sensitive* endpoints (already decided).
**Recommendation: accept the window (a+c)**, consistent with §5 — the
sensitive-operations session check covers deletion, password change and
revocation, which are the ops where staleness matters.

### D-D. JWT library: `jose` vs `jsonwebtoken`

Both are fine for HS256. **Recommendation: `jose`** — actively
maintained, strict `typ`/claim validation, ESM/TS-first, smaller API
surface than jsonwebtoken's callback-legacy. No repo constraint either
way.

### D-E. TanStack Query for server state

Phase 0 proposes it for server state (~90 % of app state). Phase 3's
mobile surface is small (auth + sessions list). **Recommendation:
defer** — introduce it with Phase 4 recipes, where caching/pagination
actually pay off; Phase 3 uses the existing context + `lib/api.ts`
pattern. *Requires owner sign-off since it deviates from the Phase 0
timeline, not from the decision itself.*

## 5. Proposed subdivision and PR sequence

Sequential PRs, each independently green (tests + lint + typecheck +
format) and small enough to review. Naming: `feature/phase-3a-*` …

| PR | Scope | Depends on |
| -- | ----- | ---------- |
| **3A** `phase-3a-models` | Mongoose connection (`core/db.ts`, env `MONGODB_URI`), `users` + `sessions` models with indexes/TTL, shared Zod auth schemas (`register`, `login`, `refresh`, user DTO), `mongodb-memory-server` test harness | — |
| **3B** `phase-3b-auth-basic` | `argon2id` hashing, `POST /auth/register`, `POST /auth/login`, `POST /auth/logout`, `requireAuth` middleware, `GET/PATCH /users/me`, auth rate-limit + helmet + restricted CORS | 3A |
| **3C** `phase-3c-token-lifecycle` | `POST /auth/refresh`: atomic rotation, `previousHashes` history, grace-window `409`, reuse detection → family revocation, explicit `expiresAt` check (follow-up), dedicated concurrency/reuse test matrix | 3B |
| **3D** `phase-3d-mobile-auth` | `expo-secure-store` token vault, `AuthProvider` (guest + authenticated states), authenticated `apiFetch` with single-flight refresh, login/register screens (design-system components, i18n en/es), route guard wiring | 3C + D-A approved |
| **3E** `phase-3e-account-settings` | `GET /auth/sessions`, `DELETE /auth/sessions/:sid` (both sides), account settings screen (sessions list, logout, revoke), full integration/security regression, docs | 3D |

Rationale for the order: models before endpoints; plain auth before the
rotation engine (3C is the highest-risk piece and gets its own PR with
the dedicated test matrix); mobile last so it integrates against a
stable contract; 3E consolidates.

## 6. Expected dependencies and affected files

### New dependencies (not installed yet — listed for approval)

**`apps/api`** (runtime): `mongoose`, `argon2`, `jose` *(or
`jsonwebtoken`)*, `helmet`, `express-rate-limit`.
**`apps/api`** (dev): `mongodb-memory-server`.
**`apps/mobile`** (runtime): `expo-secure-store` (Expo Go-compatible —
bundled, no native build needed).
**`packages/shared`**: none (zod already present).

All pinned per the repo's ≥7-day-age rule; exact versions resolved at
implementation time via `npm install` / `expo install` (which pins the
SDK-58-compatible secure-store).

### Files touched (per subphase)

- **3A**: `packages/shared/src/schemas/{auth,user}.ts`, `index.ts`;
  `apps/api/src/core/{db.ts,config.ts}` (+`MONGODB_URI` in
  `.env.example`); `apps/api/src/modules/{users,auth}/*.model.ts`;
  `apps/api/tests/helpers/db.ts` (memory server lifecycle);
  `apps/api/package.json`, `package-lock.json`.
- **3B**: `apps/api/src/modules/auth/{routes,controller,service}.ts`,
  `core/middleware/{requireAuth,validate,rateLimit}.ts`, `app.ts`
  (mount `/auth`, `/users`), `modules/users/*`; tests under
  `apps/api/tests/auth*`.
- **3C**: `modules/auth/token-service.ts` (rotation/classification),
  `sessions` repository functions; tests: rotation, reuse, grace window,
  concurrent refresh (parallel `Promise.all` against memory server).
- **3D**: `apps/mobile/src/lib/{secure-store.ts,api-client.ts}`,
  `src/features/auth/{AuthProvider,api,hooks}`, new routes
  `app/(auth)/{login,register}.tsx`, settings entry point, i18n keys
  (`en.json`/`es.json`), tests (RNTL + mocked store).
- **3E**: `app/settings/account.tsx`, sessions UI, API sessions
  endpoints, full-suite re-run, `docs/phase-3-plan.md` status updates +
  follow-ups checkoff.

## 7. Security risks and mitigations

| Risk | Mitigation (planned) |
| ---- | -------------------- |
| Refresh-token theft → silent long-lived access | Rotation + bounded `previousHashes` reuse detection → family revocation; 30 s grace window for legitimate concurrency |
| Token leak via storage | Server: SHA-256 only. Client: `expo-secure-store`, never AsyncStorage/logs |
| Credential brute force | argon2id + auth rate limit (10/15 min/IP) + no user-enumeration signals (identical 401 shape) |
| Partial revocation gap (≤15 min access TTL) | Accepted + documented; session check on sensitive ops (D-C) |
| Concurrent refresh race | Single atomic `findOneAndUpdate` winner + mobile single-flight mutex + `409 TOKEN_ROTATED` client retry |
| Lost rotated response | D-C decision (recommended: forced re-login) |
| TTL-index laziness (~60 s) | Explicit `expiresAt` check in refresh path (registered follow-up) |
| Error/log leakage | Existing pino redaction + planned hardening items (Set-Cookie, x-api-key, nested causes, 500 shape) — scheduled inside 3B/3E |
| Logout data loss (guest recipes) | Guest-mode semantics: logout never touches the local store (D-A) |
| `EXPO_PUBLIC_API_BASE_URL` misuse | Existing lazy validation pattern extended to the auth client |

## 8. Acceptance criteria and testing strategy per subphase

| PR | "Done" means |
| -- | ------------ |
| 3A | Memory-DB harness up; model unit tests (unique email, TTL field, hash-only tokens); schemas validate good/bad payloads; nothing listening on a real DB in tests |
| 3B | Supertest: register → login → `users/me` happy path; wrong password / duplicate email → uniform 401/409; `requireAuth` rejects missing/malformed/expired JWT; helmet headers present; rate limit trips |
| 3C | Dedicated matrix: rotation rotates; stale token inside grace → 409; outside → family revoked + 401; unknown → 401; two parallel refreshes → exactly one winner; expired session → 401 even if TTL hasn't swept |
| 3D | RNTL: login/register forms validate + i18n; AuthProvider persists session across remount (mocked secure-store); single-flight refresh; **existing 516 mobile tests keep passing** (guest mode untouched) |
| 3E | Sessions list + revoke flow end-to-end; logout keeps local recipes (asserted); security regression (log redaction, error shape); all follow-ups addressed or explicitly re-registered |

## 9. Expected impact on the existing mobile app

Under recommended D-A (guest mode): **near-zero**. No existing screen,
route, store or AsyncStorage key changes. Additions are additive:
`AuthProvider` wraps the root layout alongside existing providers, one
new Settings entry point, two new auth routes. The local-recipe store
contract (`hydrate → status → save`) is untouched — Phase 4's documented
migration swaps the store implementation, not the consumers. Demo
recipes remain read-only. The standalone APK pipeline is unaffected
(same `.env` mechanism; secure-store is bundled in Expo Go).

## 10. Follow-ups disposition (existing Phase 3 section)

Already registered and addressed by this plan: `expiresAt` explicit
check → 3C; account deactivation window → D-C; `previousHashes`
limitations → documented in 3C; lost-response recovery → D-B; request
lifecycle bounding, cancellation semantics, log-redaction tests, error
serialization, 500 regression, rate limiting/helmet, graceful shutdown →
distributed into 3B/3E scopes. Newly registered this round (Phase 2
section): signing-plugin template-drift hardening and real
user-recipe-with-photos update verification — both gated on the next
necessary native build, none triggered now.
