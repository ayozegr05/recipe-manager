# Phase 3 — Auth & Users: diagnosis and implementation plan

> Status: **approved in principle with refinements** — all D-A…D-E
> resolved by the owner; the required refinements below are normative
> for implementation. Awaiting final independent review.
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
| `sessions` model = refresh-token **family**: `_id`=`sid`, `tokenHash` (SHA-256, never plaintext), `previousHashes` bounded `$slice:-10` with `rotatedAt`, `deviceInfo?`, `expiresAt` (TTL idx), `revokedAt`, `revokedReason` | §3.2 |
| Access token: JWT **HS256, 15 min**, `{ sub, sid, typ:"access" }`; refresh: opaque 256-bit, **30 days** (sliding — see D-C2), rotated on every use | §5 |
| Passwords: **argon2id** (D9; bcrypt fallback only if binaries break CI) | D9 |
| Mobile token storage: `expo-secure-store` (Expo Go-compatible) — never AsyncStorage | §5 |
| Endpoint contract: `/api/v1/auth/{register,login,refresh,logout,sessions}` + `/users/me` | §4.1 |
| Integration tests: Jest + Supertest + `mongodb-memory-server` | §8 |
| Layered modules `routes → controller → service → model` | §1.2 |
| Shared Zod schemas in `packages/shared` are the single contract source | §1.2 |

## 4. Resolved decisions (owner-approved this round)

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
- Account switching exposes the same local store to both identities;
  no server data is merged locally in Phase 3, so no cross-account
  leakage is possible.
- Logout revokes the session + clears secure-store and **never deletes,
  claims or uploads** local data; the confirm dialog states this.

### D-B. Lost rotation response → forced re-login — APPROVED

When the server rotates but the response is lost, the client holds a
stale token inside `previousHashes`. On its next refresh it receives
`401` (outside the grace window) → **re-login required**. The API
**never** returns an active refresh token to a stale-token presenter —
no recovery endpoint, no token in the `409`/`401` body.
**Temporary network failures (timeout, no connectivity, 5xx) must not
trigger destructive logout** — see the mobile state machine (§6).

### D-C. `requireAuth` validates live session/user — REVISED & APPROVED

Supersedes Phase 0 §5's stateless-only check. `requireAuth` now:

1. Verifies the JWT with **jose** — explicit `alg: HS256`, `iss`,
   `aud`, `exp`, `typ:"access"` claim validation (no implicit defaults).
2. Looks up `sessions._id = sid`: rejects when `revokedAt` set or
   `expiresAt <= now` — **explicit check; the TTL index is a cleanup
   mechanism, never authorization enforcement** (refinement 1).
3. Looks up `users._id = sub`: rejects when `deletedAt` set.

Cost: one indexed session read (+ cached user read where hot) per
authenticated request — accepted by the owner in exchange for immediate
revocation. The ≤15 min post-revocation window from Phase 0 **closes**.

Documented limitations (normative):
- **In-flight requests**: a request authenticated before a revocation
  completes normally; revocation takes effect on the next request.
  Long-running operations (multipart uploads) are not interrupted
  mid-flight.
- **DB failure behavior**: if the session lookup errors (DB down),
  `requireAuth` returns `503 AUTH_UNAVAILABLE` — **fail closed**; a
  degraded cache of "session known-good as of T-seconds" is explicitly
  *not* introduced in Phase 3.
- Stateless mode remains only for future read-only public endpoints,
  which are none today.

### D-D. JWT via `jose` — APPROVED

`jose.jwtVerify`/`SignJWT` with explicit algorithm allowlist (`HS256`
only), `issuer`, `audience`, `expiration`, and `typ` claim checks.
RS256 remains the documented alternative if tokens must be verified by
a second service later.

### D-E. TanStack Query deferred to Phase 4 — APPROVED

Phase 3 uses existing contexts + `lib/api.ts` patterns.

### D-C2. Refresh-lifetime semantics — DEFINED (refinement 2)

- **Sliding**: every successful rotation sets `expiresAt = now + 30d`
  — an actively used session never ages out mid-use.
- **Absolute cap**: 180 days from session creation
  (`createdAt + 180d`); beyond it, refresh → `401` and re-login is
  required. Bound checked explicitly against `createdAt` — no extra
  field needed.
- Idle expiry: a session unused for 30 days dies naturally
  (`expiresAt` unchanged by non-refresh activity).

## 5. Rotation engine — normative spec (refinements 3 & 4)

Atomic rotation — a single per-document operation:

```js
Session.findOneAndUpdate(
  { _id: sid, tokenHash: sha256(presented), revokedAt: null },
  {
    $set: {
      tokenHash: sha256(newToken),
      rotatedAt: now,
      expiresAt: now + 30d,          // sliding
    },
    $push: {
      previousHashes: {
        $each: [{ hash: sha256(presented), rotatedAt: now }],
        $slice: -10,
      },
    },
  },
  { new: true },
);
```

Rotation conditions — **all must hold**, else the update matches
nothing: `sid` exists · `tokenHash` equals `sha256(presented)` ·
`revokedAt` unset · `expiresAt > now` (checked pre-update) ·
`createdAt + 180d > now` (absolute cap).

Rejected-token classification (after the update returns `null`):

| Case | Action |
| ---- | ------ |
| `hash` ∈ `previousHashes`, rotated **< 30 s** ago | Legitimate concurrent refresh → `409 TOKEN_ROTATED`; client retries with newest stored token (mobile also single-flights) |
| `hash` ∈ `previousHashes`, rotated **≥ 30 s** ago | Replay/reuse → `revokedAt=now`, `revokedReason='reuse_detected'`, family dies → `401` |
| `hash` unknown / `sid` unknown / session expired / user deleted | `401` — **no state mutation whatsoever** |

**Refinement 4 (normative):** revocation side-effects are limited to
the single session document whose `previousHashes` contained the
presented hash. An unknown token can never trigger a revocation —
no scanning other users' sessions, no revoke-by-hash guesses.

Bounded-history limitation (documented): a token rotated out more than
10 rotations ago is unrecognizable → classified as unknown → `401`
without revocation. Accepted residual case: the useful theft window is
recent; the absolute cap bounds total exposure.

## 6. Mobile authentication state machine (refinement 5)

```
                 ┌─────────────────────────────────────────┐
                 │              HYDRATING                  │  cold start:
                 │   read secure-store (≤ 1 s timeout)     │  app usable in
                 └───────┬─────────────────┬───────────────┘  guest mode
               no tokens │                 │ tokens found     regardless
                         ▼                 ▼
                   ┌──────────┐     ┌───────────────┐
                   │  GUEST   │     │ AUTHENTICATED │
                   │ (default)│     │               │
                   └────┬─────┘     └───┬───────┬───┘
          login/register│             │401 (not│network error /
                        │             │retryable)│timeout / 5xx
                        ▼             ▼        ▼
                   ┌───────────────┐  ┌──────────────┐
                   │ AUTHENTICATED │  │  DEGRADED    │  session kept;
                   └───────────────┘  │              │  UI marks
                                      │ EXPIRED ─────┤  "offline",
                                      │ _SESSION     │  local data
                                      │ (re-login    │  fully usable;
                                      │  required)   │  auto-retry on
                                      └──────────────┘  connectivity
```

- `HYDRATING` never blocks the UI — guests and users with expired
  secure-store reads land in their state within ~1 s; local content
  renders from AsyncStorage in parallel regardless.
- `DEGRADED` (network failure with valid stored tokens): **credentials
  are never cleared**. Requests retry with backoff; user sees an
  offline indicator but keeps full local functionality.
- `EXPIRED_SESSION`: only on a definitive `401` from `/auth/refresh` —
  tokens are cleared, state drops to GUEST, local data untouched.

**Refinement 6 (normative):** every mutating auth transition (login,
logout, switch) bumps a **generation counter**; in-flight refresh
responses carry the generation they were issued under and are discarded
if it has moved on — a stale response can never resurrect credentials
after logout or a switch. Complementarily, `logout` aborts pending
refresh controllers and clears the token vault **before** calling
`POST /auth/logout` (best-effort call; local state never depends on the
server response).

## 7. Security specification (refinement 9)

| Item | Spec |
| ---- | ---- |
| Password hashing | argon2id, OWASP params: `m=19456 KiB, t=2, p=1`; `argon2.verify` on login (timing-safe) |
| Credential validation | shared Zod: `email` (trim, lowercase, max 254, RFC-5322-ish), `password` min 10 chars / max 128, `displayName` 1–80 visible-chars |
| Generic auth errors | identical `401 INVALID_CREDENTIALS` shape for unknown user and wrong password — no enumeration; registration duplicate → `409 EMAIL_TAKEN` (acceptable disclosure: the email is the identifier) |
| Rate limiting | `express-rate-limit` in-memory per instance: `/auth/register` + `/auth/login` 10 req / 15 min / IP; `/auth/refresh` 60 / 15 min / session-less-IP; `/imports` deferred to its phase |
| Log redaction | extend existing pino redaction: `Set-Cookie`, `x-api-key`, `authorization` responses; never log token bodies, passwords, or request bodies |
| Transport | **HTTPS mandatory in production** (Render terminates TLS); dev uses LAN HTTP; `EXPO_PUBLIC_API_BASE_URL` validated `http(s)` as today; upgrade-insecure not needed (no mixed content in API-only service) |
| Token transport | `Authorization: Bearer` only — no cookies, no query params |
| DB-failure posture | fail closed `503` on session-lookup errors (§ D-C) |

## 8. PR sequence (3A–3E, unchanged) + acceptance criteria

| PR | Scope | "Done" means |
| -- | ----- | ------------ |
| **3A** `phase-3a-models` | Mongoose connection (`core/db.ts`, `MONGODB_URI`), `users` + `sessions` models (indexes, TTL, `$slice` history), shared Zod auth/user schemas, `mongodb-memory-server` harness | Memory-DB lifecycle in tests; unique-email enforcement; models carry all §3 fields; schemas cover invalid payloads; no real DB required |
| **3B** `phase-3b-auth-basic` | argon2id hashing (§7 params), `register`/`login`/`logout`, **`requireAuth` with live session+user checks (D-C)**, `users/me`, helmet, CORS, rate limits, jose issuer/audience claims | Supertest: happy path; uniform 401s; revoked/deleted/expired session → 401 on next request; 503 on DB outage (mocked); rate-limit trips; security headers asserted |
| **3C** `phase-3c-token-lifecycle` | `POST /auth/refresh` with §5 spec: atomic rotation, sliding+absolute expiry, grace `409`, reuse→family revoke, unknown→`401` no mutation | Matrix: rotation success; parallel refresh → one winner + 409; stale<30s → 409; stale≥30s → family revoked; unknown token → 401 + no state change; expired/absolute-cap → 401; TTL never consulted for authz |
| **3D** `phase-3d-mobile-auth` | `expo-secure-store` vault, `AuthProvider` (§6 states), `apiFetch` + single-flight refresh + generation counter, login/register screens (design-system, i18n en/es), Settings entry | RNTL: state transitions incl. DEGRADED/EXPIRED; stale-refresh-after-logout cannot restore tokens (regression test for refinement 6); local recipes/photos/prefs byte-identical across login+logout (refinement 7); **all 516 existing mobile tests still pass** |
| **3E** `phase-3e-account-settings` | `GET /auth/sessions`, `DELETE /auth/sessions/:sid`, account screen (sessions, logout, revoke-others), integration + security regression | Sessions list shows current+others; revoking another session kills it; logout flow verified end-to-end; redaction + error-shape tests; follow-ups checked off or re-registered |

Explicit **security regression cases** to ship with the suite:
revoked-session token reuse · deleted-user token use · expired-session
bypass attempt · replayed refresh within/beyond grace · concurrent
rotation race · unknown-token revocation attempt (must be a no-op) ·
refresh after absolute cap · post-logout stale-response resurrection ·
enumeration probing (timing + body shape equality).

## 9. Expected dependencies and affected files

### New dependencies (approval list — install deferred to each PR)

**`apps/api`** runtime: `mongoose`, `argon2` (prebuilt binaries OK on
Node 22/24 — bcrypt fallback per D9 if CI binaries fail), `jose`,
`helmet`, `express-rate-limit`.
**`apps/api`** dev: `mongodb-memory-server`.
**`apps/mobile`** runtime: `expo-secure-store` (bundled in Expo Go 58 —
no native build).
**`packages/shared`**: none.

**Compatibility (refinement 10):** all picks support Node ≥18 (CI on
22, engines `^22.13/^24.3/>=26`); `jose` is pure-JS ESM — runs under
Hermes too if ever needed client-side (not planned; verification stays
server-side); `expo-secure-store` via `expo install` pins the SDK-58
line; `mongodb-memory-server` was already validated as feasible on
Windows + Linux CI in Phase 0 §11. No SDK/runtime migration.

### Files touched (per subphase)

- **3A**: `packages/shared/src/schemas/{auth,user}.ts`, `index.ts`;
  `apps/api/src/core/{db.ts,config.ts}` (+`MONGODB_URI` in
  `.env.example`); `apps/api/src/modules/{users,auth}/*.model.ts`;
  `apps/api/tests/helpers/db.ts`; `apps/api/package.json`,
  `package-lock.json`.
- **3B**: `modules/auth/{routes,controller,service}.ts`,
  `core/middleware/{requireAuth,validate,rateLimit}.ts`, `app.ts`,
  `modules/users/*`; `apps/api/tests/auth*`.
- **3C**: `modules/auth/token-service.ts`; rotation/reuse/concurrency
  test matrix.
- **3D**: `apps/mobile/src/lib/{secure-store.ts,api-client.ts}`,
  `src/features/auth/*`, `app/(auth)/{login,register}.tsx`, settings
  entry, i18n keys, tests.
- **3E**: `app/settings/account.tsx`, sessions endpoints + UI,
  regression suite, docs.

## 10. Phase 4 boundary (normative — no sync in Phase 3)

Phase 3 creates **zero** coupling between local recipes and accounts:

- Local records keep the `local-` prefix and **no `ownerId`** — the
  backend never sees them in Phase 3.
- No automatic claim, upload, delete or migration of guest data — ever;
  future migration is an **explicit, user-approved action**.
- Auth architecture deliberately leaves hooks Phase 4 will need:
  `sid`-bound client identity, stable `users._id`, and a documented
  boundary (below) so sync can attach later without retrofit.

Phase 4 requirements registered in `docs/follow-ups.md` + roadmap:
cross-device sync; cloud persistence of recipes, ingredients, steps,
photos, favorites; **explicit opt-in migration** of local recipes (user
chooses "sync now / decide later" after registration); offline-first
edits with re-sync on connectivity; conflict resolution + duplicate
prevention + safe account switching; recovery on a new device.

## 11. Expected impact on the existing mobile app

Near-zero by design: no existing screen, route, store or AsyncStorage
key changes. Additions are additive — `AuthProvider` alongside existing
providers, `(auth)` routes, one Settings row. Demo recipes stay
read-only; local recipes untouched by any auth transition. Standalone
APK pipeline unaffected (same `.env` mechanism; secure-store is bundled
in Expo Go).
