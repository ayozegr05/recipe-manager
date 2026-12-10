# Follow-up review items

Items registered by the owner to revisit when the corresponding phase is
implemented. Do not drop silently; check them off (or escalate) in the
phase where they apply. **Nothing below is resolved until implemented
and verified** — ticking a box requires code + tests, not intent.

## Phase 2 — Design system

- [ ] **Accessibility.** Contrast ratios, scalable typography (respect
      OS font scaling), and accessible interactive components (labels,
      focus order, minimum hit targets).
      *Acceptance:* tokens and base components meet WCAG AA contrast and
      remain usable at maximum font scale; verified on a real device.
      *Status (2A):* token-level AA enforced by automated contrast tests;
      roles/labels/44 px targets in base components. **Still open** for
      per-screen checks, focus order and max-font-scale verification as
      screens land in 2B+.
- [x] **Internationalization infrastructure** for English and Spanish —
      implemented in Phase 2A: `expo-localization` + `i18n-js`, persisted
      `auto|en|es`, compile-time + runtime key parity, fallback,
      `%{interpolation}` and plurals (all tested). **Ongoing rule** for
      2B+: no hardcoded user-facing strings — route through `useI18n()`.
- [x] **Request cancellation on unmount** — implemented in Phase 2A:
      `fetchHealth` accepts a caller signal and screens abort it in
      `useEffect` cleanup (pattern documented in
      `docs/design/design-system.md`, covered by tests). **Ongoing rule**
      for new fetch-call sites in 2B+.

## Phase 3 — Auth, users & HTTP client

- [ ] Check `expiresAt` explicitly during refresh — do not rely solely on
      the MongoDB TTL index (TTL deletion is lazy, ~60 s granularity).
- [ ] Reconcile immediate account deactivation with the remaining
      access-token lifetime (≤15 min window documented in §5; decide if
      account deletion warrants an explicit session check on every
      request, a token version bump, or accepting the window).
- [ ] Document the limitations of the bounded `previousHashes` history
      (tokens older than the retained 10 rotations are unrecognizable).
- [ ] Handle **lost responses during rotation** — recovery strategy
      **pending design**. Scenario: the server rotated but the response
      with the new tokens never reached the client (network drop). The
      client's stored token is now in `previousHashes`; within the grace
      window a retry yields `409 TOKEN_ROTATED`, but **re-reading the
      locally stored tokens does not recover anything** — the new token
      only ever existed in the lost response. Open options to decide in
      Phase 3: (a) within the grace window, let the `409` response carry
      the currently active refresh token (single-owner, cryptographically
      bound to `sid`); (b) a dedicated `POST /auth/refresh/recover`
      endpoint with the same grace-window semantics; (c) accept forced
      re-login on lost responses. Choose and document before
      implementing `/auth/refresh`.
- [x] ~~**Handle already-aborted external AbortSignals** in `fetchHealth`~~
      — implemented early in Phase 2A: the signal is checked before
      subscribing, and a regression test asserts the fetch is issued with
      an already-aborted signal.
- [ ] **Review cancellation and timeout semantics** when implementing the
      shared authenticated HTTP client: per-endpoint-class timeouts,
      AbortController composition, and interaction with the token
      refresh flow (a cancelled refresh must not strand callers).
- [ ] **Extend log-redaction tests to real traffic**: the existing test
      only exercises incoming `Cookie`/`authorization`. Add cases for
      response `Set-Cookie` and request `x-api-key`.
      *Acceptance:* a logged request/response pair proves `[Redacted]`
      on every path configured in `logger.ts`.
- [ ] **Sanitize unexpected-error serialization**: prevent sensitive data
      exposure through error messages, custom properties, request bodies
      and nested `cause` chains.
      *Acceptance:* tests assert a controlled log shape for non-Error
      throws, Errors with extra properties, and nested causes.
- [ ] **Regression tests for unexpected HTTP 500**: cover the
      non-`AppError` path end to end — no internal leak in the response,
      stable error contract, exactly-once logging.
- [ ] **Rate limiting and HTTP security headers**: per-route limits on
      auth endpoints at minimum; helmet-style headers (CSP is
      API-appropriate subset).
- [ ] **Graceful shutdown** for Express and MongoDB: SIGTERM/SIGINT drain,
      in-flight request completion, connection close, bounded shutdown
      timeout.

## Phase 4/5 — Recipes, search & pagination

- [ ] Pagination is **not immutable**: items whose `updatedAt` changes
      during a scroll may reappear on later pages or be skipped. This is
      inherent to cursor-by-updatedAt ordering; document it in the API
      contract and consider `createdAt`-based ordering for stable feeds
      if it becomes a UX problem.

## Phase 6 — Social import

- [ ] **SSRF protection** when fetching user-provided URLs: allowlist
      schemes (https only), resolve and block private/reserved IP ranges
      (127.x, 10.x, 172.16.x, 192.168.x, link-local, `localhost`,
      metadata endpoints like `169.254.169.254`), timeouts, max response
      size, and no redirect-following into blocked ranges.
- [ ] Do **not** assume Instagram oEmbed guarantees caption access even
      with an approved Meta app — keep the manual-paste fallback always
      available.

## Phase 7 — AI extraction

- [ ] Review the necessity and retention period of `rawInput` (GDPR
      minimization): currently kept while the associated recipe exists
      (§3.8); reassess whether a shorter window or user-controlled purge
      is needed once traceability value is measured.

## CI & dependency hardening

- [ ] **Least-privilege GitHub Actions permissions**: explicit
      `permissions:` blocks at workflow/job level — `ci.yml` currently
      relies on the default token scope.
- [ ] **Action version review**: pin third-party actions to immutable
      SHAs (with version comments) instead of mutable tags.
- [ ] **Add `.gitattributes` with `* text=auto eol=lf`**: on Windows,
      `core.autocrlf=true` checks files out as CRLF, which makes
      `npm run format:check` fail locally while CI passes (blobs are
      LF). Enforcing LF at checkout aligns local runs with CI.
- [ ] **Reevaluate the residual `glob@7.2.3` advisory**
      (GHSA-c6wh-w8c3-cv3g) and the parent-scoped `overrides`
      (`glob→14.0.6`, `minimatch→11.0.12`) at every Expo SDK / Jest
      upgrade and at the Phase 10 dependency audit. Removal conditions
      are documented in `SECURITY.md` — drop each override when its
      parent ships a range that already resolves patched.
- [ ] **Track the new `css-what` advisories** (GHSA-4x64-245j-54h4,
      GHSA-2xp8-p559-r942, GHSA-9j36-46c5-8qff — moderate, no fix
      available): reached via `react-native-svg → css-select@5 →
      css-what@6`. Exploitable only through attacker-controlled CSS
      selectors; lucide icons ship static SVG, so real exposure is low.
      Re-check when `react-native-svg` bumps `css-select`.
- Standing constraint (not a checkbox): **the required `ci` status check
  in `protect-main` must remain enabled** — do not remove it when
  editing branch protections or CI job names (a rename would orphan the
  required context).

## Cross-cutting

- [ ] When collaborators join, raise required PR reviews in `protect-main`
      from 0 to 1.

## Pre-release

- [ ] **End-to-end tests for critical user journeys** (device-level:
      auth, recipe CRUD, import, offline behavior) — Phase 1 verified
      connectivity only.
- [ ] **Full commit-history and secret audit** (target: Phase 12 /
      pre-release) — the repo has been public since Phase 1, so history
      must be scrubbed-verified, not just the tree. Consolidates the
      previously registered Phase 12 audit item.
- [ ] **Review dependency risks and all outstanding security
      follow-ups**: npm audit state, Dependabot backlog, residual
      advisories, and override debt.
- [ ] **Gate:** no unresolved critical or high-severity issues may remain
      before public distribution.
