# Phase 3 — Auth & Users: diagnosis and implementation plan

> Status: **owner-approved with audit refinements applied** — all
> D-A…D-E resolved; the specification below is normative for
> implementation. Awaiting final independent review.
> Written against `main` @ `2042144` (post PR #22 merge).
> This document is planning-only: no code, dependencies or migrations.

---

## 1. Baseline and repository status

| Item | State |
| ---- | ----- |
| `main` head | `2042144` — `feat(mobile): add signed standalone Android build` (PR #22 squash merge confirmed) |
| Working tree | clean (two untracked review artifacts at repo root, outside the tree) |
| Test baseline | **537 pass** — 516 mobile (37 suites incl. 7 signing-plugin tests) + 16 api (4 suites) + 5 shared |
| CI | `protect-main` ruleset active (PR-only, linear history, required `ci` check); CI runs **Node 22**; `engines` = `^22.13.0 \|\| ^24.3.0 \|\| >=26.0.0`; local dev on Node 24 |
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

## 3. Confirmed architectural decisions (Phase 0 — settled)

| Decision | Source |
| -------- | ------ |
| **MongoDB + Mongoose**, `timestamps: true`, ObjectIds serialized as `string` | §3 |
| `users` model: `email` (unique, lowercase, idx), `passwordHash`, `displayName`, `avatarUrl?`, `locale` (default `"es"`), `deletedAt?` (soft delete, GDPR purge after 30 days) | §3.1 |
| `sessions` model = refresh-token **family**: `_id`=`sid`, `userId`, `tokenHash` (SHA-256, never plaintext), `previousHashes` bounded `$slice:-10` with `rotatedAt`, `deviceInfo?`, `expiresAt` (TTL idx), `revokedAt`, `revokedReason` | §3.2 |
| Access token: JWT **HS256, 15 min**, `{ iss, aud, sub, sid, typ:"access", exp, iat }`; refresh: opaque 256-bit (§5.1), rotated on every use | §5 |
| Passwords: **argon2id** (D9; bcrypt fallback only if binaries break CI) | D9 |
| Mobile token storage: `expo-secure-store` (Expo Go-compatible) — never AsyncStorage | §5 |
| Endpoint contract: `/api/v1/auth/{register,login,refresh,logout,sessions}` + `/users/me` | §4.1 |
| Integration tests: Jest + Supertest + `mongodb-memory-server` | §8 |
| Layered modules `routes → controller → service → model` | §1.2 |
| Shared Zod schemas in `packages/shared` are the single contract source | §1.2 |

## 4. Resolved decisions (owner-approved; audit-refined)

### D-A. Optional authentication — guest mode — APPROVED

Guest mode means **using RecipMe without an account**: no anonymous
users, no temporary sessions, no ghost entities on the backend. A guest
simply never calls `/auth/*`.

Local-first invariants (normative):

- No mandatory authentication screen on startup, ever.
- Full local recipe management without registration or connectivity.
- Login/registration reached via Settings → Account and online features
  that genuinely need an account (social import, sync).
- Local recipes, photographs, favorites and preferences survive every
  auth transition — registration, login, logout, account switching —
  **unchanged and untouched** (acceptance tests in §8).
- Phase 3 boundary (precise): local recipes are **device-level and
  unowned by design** — every signed-in account sees the same device
  store. This is not a proven isolation guarantee; it is the declared
  boundary. Account-scoped cloud data does not exist until Phase 4.
- Logout revokes the session + clears secure-store and **never deletes,
  claims or uploads** local data; the confirm dialog states this.

### D-B. Lost rotation response → forced re-login — APPROVED

When the server rotates but the response is lost, the client holds a
stale token inside `previousHashes`. On its next refresh it receives
`409`/`401` per §5.3 — **re-login required once retries are bounded out**.
The API **never** returns an active refresh token to a stale-token
presenter — no recovery endpoint, no token in any error body.
**Temporary network failures (timeout, no connectivity, 5xx) must not
trigger destructive logout** — see the mobile state machine (§6).

### D-C. `requireAuth` validates live session + user — REVISED & APPROVED

`requireAuth` on every authenticated endpoint performs, in order:

1. **JWT verification via jose** — explicit `algorithms: ["HS256"]`,
   `issuer`, `audience`, `exp` enforcement, and required claims:
   `sub`, `sid`, `typ: "access"`. Malformed/missing claims → `401`.
2. **Session lookup** (`sessions._id = sid`): rejects when `revokedAt`
   is set or `expiresAt <= now` — **explicit expiration check; the TTL
   index is a cleanup mechanism, never authorization enforcement**.
3. **Identity binding**: `session.userId` must equal the verified JWT
   `sub` — mismatch → `401` (a valid JWT can never ride another user's
   session document).
4. **User lookup** (`users._id = sub`): rejects when `deletedAt` set —
   **live read every request; no cached-user allowance in Phase 3**.

Cost: two indexed reads per authenticated request — accepted in exchange
for immediate revocation. The ≤15 min post-revocation window from
Phase 0 **closes**.

Documented limitations (normative):
- **In-flight requests**: a request authenticated before a revocation
  completes normally; revocation takes effect on the next request.
  Long-running operations (multipart uploads) are not interrupted
  mid-flight.
- **DB failure behavior**: any session/user lookup error →
  `503 AUTH_UNAVAILABLE` — **fail closed**. No degraded
  "known-good-as-of" cache in Phase 3.
- Stateless JWT-only verification is reserved for future read-only
  public endpoints; none exist today.

### D-D. JWT via `jose` — APPROVED

`jose.jwtVerify`/`SignJWT` with the allowlist and claims above. The
**HS256 secret comes from `JWT_SECRET` (env), ≥ 256-bit random,
generated per environment — no insecure development default**: the API
refuses to boot when it is unset or below minimum entropy; local dev
generates one in `.env` (never committed). RS256 remains the documented
alternative if a second service must verify tokens later.

### D-E. TanStack Query deferred to Phase 4 — APPROVED

Phase 3 uses existing contexts + `lib/api.ts` patterns.

## 5. Token lifecycle — normative spec (audit refinements 1–4)

### 5.1 Refresh-token shape and session identification

Opaque refresh token = **`{sid}.{secret}`** — 24-hex-char session id +
url-safe 256-bit random secret. Parsing:

- malformed (no separator, bad `sid` shape, empty secret) → `401`,
  no state mutation;
- `sid` not found → `401`, no state mutation;
- `sha256(secret)` ≠ current `tokenHash` and ∉ `previousHashes` →
  `401`, no state mutation — **an unknown token can never trigger a
  revocation** (refinement 4: no revoke-by-guess, no cross-session
  scanning).

### 5.2 Expiration semantics

- **Sliding with absolute cap**: each successful rotation sets
  `expiresAt = min(now + 30 days, createdAt + 180 days)` — active use
  renews, but a family can never outlive 180 days from creation.
- **Idle expiry**: `expiresAt` is only advanced by rotation; 30 days
  without a refresh ends the session.
- **Enforcement points**: the idle (`expiresAt`) and absolute
  (`createdAt + 180d`) checks live **inside the atomic update filter**
  (§5.3) for refresh, and inside `requireAuth`'s session lookup for
  every request — not merely in a preliminary read that could race.

### 5.3 Atomic rotation — conditions in the filter (refinement 1)

```js
const now = new Date();
const updated = await Session.findOneAndUpdate(
  {
    _id: sid,
    tokenHash: sha256(presentedSecret),
    revokedAt: null,
    expiresAt: { $gt: now },          // idle check INSIDE the filter
    createdAt: { $gt: now - 180d },   // absolute cap INSIDE the filter
  },
  {
    $set: {
      tokenHash: sha256(newSecret),
      rotatedAt: now,
      expiresAt: minDate(now + 30d, createdAt + 180d), // sliding, capped
    },
    $push: {
      previousHashes: {
        $each: [{ hash: sha256(presentedSecret), rotatedAt: now }],
        $slice: -10,
      },
    },
  },
  { new: true },
);
```

Document-level atomicity guarantees **one winner** under concurrency.
A `null` result is classified by a follow-up read of the same session:

| Condition observed | Action |
| ------------------ | ------ |
| `presented ∈ previousHashes`, `rotatedAt` **< 30 s** ago | **Ambiguous** (legit race *or* attacker replay inside the window) → `409 TOKEN_ROTATED`, **no token disclosure**; client applies §6 retry rules |
| `presented ∈ previousHashes`, `rotatedAt` **≥ 30 s** ago | Replay/reuse → set `revokedAt`, `revokedReason='reuse_detected'` → `401` |
| Session `revokedAt` already set | `401` |
| `expiresAt <= now` or `createdAt + 180d <= now` | `401` (expired) |
| `presented` unknown to this session | `401`, **zero mutation** |
| `sid` unknown / malformed | `401`, zero mutation |

### 5.4 Active-user verification during refresh (refinement 1d)

After the atomic update wins, the service loads the owning user:
- `deletedAt` set → **revoke the just-rotated family** (`revokedAt`,
  `revokedReason='user_deleted'`) → `401`. A deletion racing a refresh
  never yields usable new tokens.
- Concurrent account deletion semantics: once `deletedAt` is set, no
  new tokens are issued for that user — the window between rotation
  commit and user check is closed by the compensating revocation above.
  `requireAuth`'s live user check (D-C.4) independently rejects on the
  next request regardless.

### 5.5 Documented residual limitations

- Grace-window `409`s are **ambiguous by design**: a stolen stale token
  presented within 30 s of a rotation is indistinguishable from a
  legitimate racing client. Window size balances false-revocation risk
  vs. detection lag; the absolute cap + family revocation on
  after-window replay bounds exposure.
- `previousHashes` bounded to 10 rotations: older rotated tokens are
  unrecognizable → treated as unknown → `401` without revocation
  (accepted residual case; theft windows are recent).

## 6. Mobile auth states, retry bounds and vault discipline

### 6.1 State machine (refinement 5)

```
                 ┌─────────────────────────────────────────┐
                 │              HYDRATING                  │  cold start: vault
                 │   read secure-store (≤ 1 s timeout)     │  read ≤ 1 s; UI
                 └───────┬─────────────────┬───────────────┘  renders from
               no tokens │                 │ tokens found     local data
                         ▼                 ▼                  regardless
                   ┌──────────┐     ┌───────────────┐
                   │  GUEST   │     │ AUTHENTICATED │
                   │ (default)│     │               │
                   └────┬─────┘     └───┬───────┬───┘
          login/register│             │definitive│network error /
                        │             │ 401 from │timeout / 5xx
                        ▼             │ refresh  ▼
                   ┌───────────────┐  │     ┌──────────────┐
                   │ AUTHENTICATED │  │     │  DEGRADED    │ session kept;
                   └───────────────┘  │     │              │ offline badge;
                                     ▼     │ EXPIRED ─────┤ local data
                                   ┌────────┐ _SESSION    │ fully usable;
                                   │(re-login│  required) │ auto-retry on
                                   └────────┘             │ connectivity
                                                          └──────────────┘
```

- `HYDRATING` never blocks the UI; late vault reads are discarded if a
  transition already ran (see generation counter).
- `DEGRADED` (network failure with stored tokens): credentials **never
  cleared**; backoff retries; full local functionality.
- `EXPIRED_SESSION`: only on a definitive `401` from `/auth/refresh` —
  tokens cleared, state → `GUEST`, local data untouched.

### 6.2 `409 TOKEN_ROTATED` retry bounds (refinement 3)

- A `409` may trigger retry **only if the vault now holds a genuinely
  newer refresh token** (different secret, written by the winning
  refresh after our request was issued).
- If the stored token is unchanged, **exactly one** re-read of the vault
  is permitted (the winner may still be persisting); if still unchanged
  → `EXPIRED_SESSION` → re-login. No polling loop, no unbounded retry.
- Single-flight: concurrent `apiFetch` callers share one refresh
  promise; waiters of a cancelled/failed refresh get the rejection,
  re-check state once, then degrade or expire per the same rules —
  **cancelled waiters never silently retry**.

### 6.3 Vault discipline (refinement 3d)

- **Serialized mutations**: all secure-store writes and clears go
  through one promise-chain mutex — a `clear()` can never interleave
  inside a `write()`.
- **Generation counter**: every mutating auth transition (login,
  logout, switch, forced expiry) bumps a generation; async results
  carrying an older generation are discarded — a stale refresh response
  cannot resurrect credentials after logout or a switch.
- **Hydration ordering**: the initial vault read completes (or times
  out at ≤1 s) before any transition may consume credentials; a
  transition during hydration cancels the hydration result.
- **Failed credential writes**: if the vault `write()` rejects, the
  freshly-received tokens are **dropped, not kept in memory** — state
  falls to `EXPIRED_SESSION` rather than running an in-memory-only
  session the OS cannot persist.

## 7. Logout semantics (refinement 4)

- `POST /auth/logout` authenticates with **the refresh token in the
  request body** (`{ refreshToken }`), not the access token — so logout
  works even when the access JWT has already expired, and the server
  revokes exactly the family that token belongs to. Unknown/malformed
  refresh → `401`, no mutation (consistent with §5.1).
- **Local logout always succeeds**: the client (1) captures the current
  refresh token, (2) clears the vault via the serialized mutex,
  (3) bumps the generation so no in-flight response can repopulate it,
  (4) issues the remote call best-effort.
- **Remote outcome is reported honestly**: `LOGGED_OUT` (confirmed
  revocation, HTTP 200) vs `LOGGED_OUT_LOCAL` (network/server failure —
  local credentials gone, server-side family remains until its next
  refresh attempt or expiry; the settings UI may note this).
- **Refresh racing logout**: if the remote call lands after a rotation
  won, the presented token resolves via §5.3 classification — a stale
  one inside the window gets `409` (still treated as locally logged
  out); outside it triggers `reuse_detected` revocation, which is
  correct and desired.
- All local recipe data survives every logout path — asserted by
  acceptance tests.

## 8. Security specification

| Item | Spec |
| ---- | ---- |
| Password hashing | argon2id, OWASP params `m=19456 KiB, t=2, p=1`; `argon2.verify` on login |
| Credential validation | shared Zod: `email` (trim, lowercase, ≤254), `password` 10–128 chars, `displayName` 1–80 visible chars |
| Generic auth errors | identical `401 INVALID_CREDENTIALS` for unknown user / wrong password — no enumeration; duplicate email → `409 EMAIL_TAKEN` |
| Rate limiting | `express-rate-limit`: register+login 10 req/15 min/IP; refresh 60/15 min/IP; sessions endpoints 60/15 min/user |
| Session endpoints ownership | `GET /auth/sessions` filters `userId === sub`; `DELETE /auth/sessions/:sid` matches `{ _id: sid, userId: sub }` → **404 when not owned** (no existence leak) |
| Log redaction | pino redaction extended: `authorization`, `x-api-key`, `Set-Cookie`; never log tokens, passwords, request bodies |
| Transport | **HTTPS mandatory in production** (Render TLS); dev LAN HTTP; Bearer tokens only — no cookies, no query params |
| DB-failure posture | fail closed `503 AUTH_UNAVAILABLE` |
| Secrets | `JWT_SECRET` env ≥256-bit random, boot fails if absent/weak — no dev default |

## 9. PR sequence (3A–3E, unchanged) + acceptance criteria

| PR | Scope | "Done" means |
| -- | ----- | ------------ |
| **3A** `phase-3a-models` | Mongoose connection (`core/db.ts`, `MONGODB_URI`), `users` + `sessions` models (indexes, TTL, bounded history), shared Zod auth/user schemas, `mongodb-memory-server` harness, graceful shutdown (Express + Mongo drain) | Memory-DB lifecycle; unique email; all §3 fields; schema negatives; `JWT_SECRET` boot guard; SIGTERM/SIGINT drain test |
| **3B** `phase-3b-auth-basic` | argon2id (§8 params), register/login, **`requireAuth` with live session+user+identity-binding checks**, `users/me`, helmet, CORS, rate limits, jose iss/aud/typ claims, bounded request lifecycle (headers+body timeout), log-redaction extension | Supertest: happy path; uniform 401s; revoked/deleted/expired/idle → 401; `session.userId≠sub` → 401; DB outage → 503; rate-limit trips; redaction asserts on real traffic; body-read timeout test |
| **3C** `phase-3c-token-lifecycle` | `POST /auth/refresh` per §5: atomic filter conditions, sliding+absolute expiry in one update, ambiguous `409`, reuse→family revoke, unknown→`401` no mutation, active-user check + deletion race | Matrix: rotation success; parallel → one winner; stale<30s → 409 no token leak; stale≥30s → family revoked; unknown token → 401 + zero mutation; expired/idle/absolute-cap → 401; deleted-user refresh → revoke+401; ownership checks on sessions list/delete |
| **3D** `phase-3d-mobile-auth` | `expo-secure-store` vault w/ serialized writes + generation counter, `AuthProvider` (§6 states), `apiFetch` + single-flight bounded refresh, login/register screens (design-system, i18n), Settings entry, logout per §7 | RNTL: full state machine; `409` retry only with genuinely newer token, bounded; stale-response-after-logout cannot restore (refinement regression); vault write failure → EXPIRED; cancelled waiters handled; logout offline → `LOGGED_OUT_LOCAL`; local data byte-identical across all transitions; **516 existing tests still pass** |
| **3E** `phase-3e-account-settings` | `GET/DELETE /auth/sessions`, account screen (sessions, logout, revoke-others), cancellation/timeout semantics for the shared client, error-sanitization + HTTP-500 regression suite, security regression | Session list/revoke end-to-end w/ ownership 404s; aborted-refresh does not strand callers; 500s expose no internals; the explicit regression list below all green |

**Explicit security regression suite** (ships in 3C/3E): revoked-session
token reuse · deleted-user token use · expired/idle session bypass ·
absolute-cap expiry · replayed refresh within grace (→409, no leak) and
beyond (→family dead) · concurrent rotation single-winner ·
unknown-token revocation attempt (no-op) · deleted-during-refresh race ·
post-logout stale-response resurrection · vault write-during-logout
interleave · late hydration override · failed credential write ·
cancelled refresh waiters · sessions ownership probing · enumeration
probe (identical 401 shape/timing for unknown vs wrong password).

## 10. Expected dependencies and affected files

### New dependencies (approval list — exact versions pinned at each PR)

**`apps/api`** runtime: `mongoose`, `argon2` (prebuilt binaries; bcrypt
fallback per D9), `jose`, `helmet`, `express-rate-limit`.
**`apps/api`** dev: `mongodb-memory-server`.
**`apps/mobile`** runtime: `expo-secure-store` (Expo Go 58-compatible
via `expo install`).
**`packages/shared`**: none.

Compatibility verified **at each implementation PR** (refinement 10):
all picks support Node ≥18 (CI 22); `jose` pure-JS ESM;
`mongodb-memory-server` feasible on Windows+Linux per Phase 0 §11.
No SDK/runtime migration.

### Files touched (per subphase)

- **3A**: `packages/shared/src/schemas/{auth,user}.ts`, `index.ts`;
  `apps/api/src/core/{db.ts,config.ts}` (+`MONGODB_URI`, `JWT_SECRET` in
  `.env.example`); `modules/{users,auth}/*.model.ts`;
  `tests/helpers/db.ts`; `server.ts` shutdown hooks; manifests.
- **3B**: `modules/auth/{routes,controller,service}.ts`,
  `core/middleware/{requireAuth,validate,rateLimit}.ts`, `app.ts`,
  `modules/users/*`; `tests/auth*`; redaction config in `core/logger.ts`.
- **3C**: `modules/auth/token-service.ts`; rotation/reuse/concurrency
  test matrix; sessions endpoints.
- **3D**: `apps/mobile/src/lib/{secure-store.ts,api-client.ts}`,
  `src/features/auth/*`, `app/(auth)/{login,register}.tsx`, settings
  entry, i18n keys, tests.
- **3E**: `app/settings/account.tsx`, sessions UI, regression suite,
  docs updates.

## 11. Phase 4 boundary (normative — no sync in Phase 3)

- Local records keep `local-` prefix and **no `ownerId`** — the backend
  never sees them in Phase 3.
- No automatic claim, upload, delete or migration of guest data;
  migration is an **explicit, user-approved** Phase 4 action.
- Hooks left for Phase 4: `sid`-bound client identity, stable
  `users._id`, declared boundary below — sync attaches later without
  retrofit.

Phase 4 requirements registered in `docs/follow-ups.md` + roadmap:
cross-device sync; cloud persistence of recipes/ingredients/steps/
photos/favorites; **explicit opt-in migration** ("sync now / decide
later" after registration); offline edits + re-sync; conflict
resolution + duplicate prevention + safe account switching; new-device
recovery.

## 12. Expected impact on the existing mobile app

Near-zero by design: no existing screen, route, store or AsyncStorage
key changes. Additions are additive — `AuthProvider` alongside existing
providers, `(auth)` routes, one Settings row. Demo recipes stay
read-only; local recipes untouched by any auth transition. Standalone
APK pipeline unaffected (same `.env` mechanism; secure-store bundled in
Expo Go).
