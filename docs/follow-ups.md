# Follow-up review items

Items registered by the owner to revisit when the corresponding phase is
implemented. Do not drop silently; check them off (or escalate) in the
phase where they apply.

## Phase 3 — Auth & users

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

## Cross-cutting

- [ ] When collaborators join, raise required PR reviews in `protect-main`
      from 0 to 1.
- [ ] Phase 12: audit the full commit history for accidentally committed
      secrets before final publicization (repo is already public).
