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
      roles/labels/44 px targets in base components.
      *Status (2E.2):* per-screen semantics pass — coherent composite
      labels on checklist rows, `header` roles on section titles,
      decorative imagery/icons hidden, `accessibilityViewIsModal` on
      dialogs/sheets/popovers, reorder position announcements, bounded
      font loading. **Still open** for real-device verification.
- [ ] **Real-device accessibility verification (Phase 2E)** — exercise the
      shipped screens with TalkBack, maximum system font scaling, focus
      order and real touch interaction. Simulator checks and prop-level
      tests do not cover gesture navigation, screen-reader traversal or
      clipped text at 200 % font scale.
      *Status (2E.3):* font scaling verified on the standalone APK at
      100/150/200 % and **owner-approved**. Audible TalkBack session on
      the standalone build remains **DEFERRED — not passed** (no audio
      channel through ADB; needs an owner session).
- [ ] **Ingredient photo quality pass (Phase 2E)** — homogenize the visual
      quality of the bundled ingredient photographs. Replace weak or
      unrepresentative shots — the chickpeas, avocado and rice photos in
      particular — prioritizing recognizable subjects, clean framing and
      visually consistent backgrounds. Progressively extend photographic
      coverage across the catalog. Every replacement must keep full
      provenance: author, source, license, license URL, modifications and
      attribution in the folder's `CREDITS.json`.
      _Done in PR #19: catalog coverage went from 20/45 to 45/45 images,
      all reprocessed to uniform 384×384 JPEGs with complete provenance.
      The final pass added `fish-sauce` (Commons, CC0) and `mascarpone`
      (Commons, CC BY-SA 4.0) and replaced the chicken-stock and
      black-olives shots with more representative photographs._
- [ ] **TalkBack coverage for ingredient rows (Phase 2E)** — verify on a
      real device that each prepared-ingredient row announces its name,
      quantity, preparation note and checked/prepared state in the right
      order. The three-line layout plus drawn strikethrough must not
      fragment or drop announcements.
      _Code side done in Phase 2E.2: `IngredientRow` and
      `PreparationStep` now compose one accessibilityLabel with name,
      quantity, note / step number + heading + instruction; the checked
      state comes from `accessibilityState` and the action from
      `accessibilityHint`. Physical TalkBack acceptance **DEFERRED —
      not passed** in Phase 2E.3 (see the deferred audible-verification
      item above)._
- [x] **Verify unknown-authorship image credits (Phase 2E)** — audit
      `assets/demo/ingredients/CREDITS.json` (and the recipes registry)
      for entries whose author or provenance cannot be confirmed, and
      replace those images when attribution cannot be verified.
      _Done in PR #19: the chickpeas photo (author "Unknown") was
      replaced, two BY-ND picks (bread, cocoa) were rejected because
      NoDerivatives forbids the crop/resize derivative, and the
      `image-credits-test` suite now enforces complete provenance for
      every bundled asset._
- [x] ~~**Extend the custom-font fallback beyond `AppText`**~~ — implemented
      in Phase 2E.2: `TextInput` now gates `fontFamily` on
      `useFontsLoaded()` like `AppText`/`FieldLabel`/`PhotoManager` — no
      consumer names the bundled families unconditionally.
- [x] ~~**Bound font-loading startup**~~ — implemented in Phase 2E.2:
      `useFontReadiness` (`design-system/fonts.tsx`) releases the root
      layout gate after `FONT_LOAD_TIMEOUT_MS` (5 s) when `useFonts()`
      never settles; a late resolution still flips `fontsLoaded` for the
      `FontsProvider`, and the timer is cleaned up on unmount. Covered
      by deterministic fake-timer tests.
- [x] ~~**Gallery permission minimization (Phase 2E)**~~ — verified in
      Phase 2E.3 on the merged release manifest of the standalone APK:
      `expo-image-picker` contributes `READ/WRITE_EXTERNAL_STORAGE`
      capped at `maxSdkVersion=32`, so API 33+ devices use the native
      photo picker with no media permission prompt. `RECORD_AUDIO` is
      blocked (`microphonePermission: false` + `blockedPermissions`);
      `SYSTEM_ALERT_WINDOW` and `VIBRATE` are also blocked. Effective
      declared set: `INTERNET`, `CAMERA`, storage ≤32 only. See
      `docs/standalone-build.md`.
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

- [ ] **Reduce chef-hat size ~20 % in brand assets (next necessary native
      build)** — the owner-supplied master PNG
      (`apps/mobile/assets/brand/recipme-icon-master.png`) is registered
      as the **approved visual reference**; the toque in the current
      launcher icon sits slightly large inside the tile. On the next
      build that requires native regeneration anyway, shrink the toque
      ~20 % within the same tile/outline/colors — no design change, no
      functional change; regenerate derivatives with
      `apps/mobile/scripts/apply-master-icon.py` and re-verify
      icon/splash on device.
- [ ] **Long single-word titles wrap their last character at font
      150 % (cosmetic)** — observed on the standalone battery: a card
      title like "RecetaADBtest" wraps its final "t" to a second line
      in the home grid at 150 % system font scale. No overlap or
      breakage; decide whether to fix the card layout or accept.
- [ ] **Further harden `with-release-signing.js` against future Gradle
      template drift (next native build)** — the plugin validates every
      substitution and fails on incompatible templates, but future
      `expo prebuild` template changes or a partially modified
      `build.gradle` (e.g. upload block present but release not
      retargeted, or vice versa) could still produce a half-configured
      signing graph. Extend the regression tests to cover partial-state
      fixtures and re-verify the fail-closed paths whenever the Expo
      template or AGP version changes.
- [ ] **Verify real user-data preservation on the next APK update** —
      the vc3→vc6 `install -r` chain proved demo recipes and
      preferences survive, but no *user-created* recipe with
      photographs existed at update time. On the next necessary APK
      update: create a real recipe with camera + picker photos, then
      `install -r` and confirm the recipe, its photos and its metadata
      survive byte-for-byte.

## Phase 3 — Auth, users & HTTP client

> Design decisions resolved in `docs/phase-3-plan.md` (audit-approved);
> checkboxes below track **implementation** in the assigned subphase.
>
> **3B status:** independent final audit @ `5130f61` — **APPROVED
> WITH FOLLOW-UPS** (no remaining blocking findings; the non-blocking
> items registered by that audit are tagged *3B final audit* below).
>
> **3C status (design):** rev-4 design independently approved by both
> auditors (ChatGPT + Codex APPROVE WITH FOLLOW-UPS) — atomic rotation
> CAS, db-side expiry/grace, bounded classifier → 503 fallback,
> `$currentDate` revocations, backend session endpoints.
>
> **3C status (implementation):** PR #26 @ `a1aa41b` — both independent
> audits reconciled to **APPROVE WITH FOLLOW-UPS** (no P0/P1 or
> merge-blocking findings; 747 tests + 23 experiment checks + 13
> compiled-API smoke checks independently re-verified). Non-blocking
> audit follow-ups landed in the test-closure commit: deterministic
> regression tests for the audit's verified interleavings (ordered
> refresh↔logout↔DELETE races, concurrent replay revocations, evidence
> changes between bounded classifier attempts, liveness loss before
> retry/compensation, post-commit response timeout, db-failure vs
> programming-error mapping, request-path credential canaries) and
> the stale lifecycle-documentation corrections.

- [x] ~~Check `expiresAt` explicitly during refresh — do not rely solely on
      the MongoDB TTL index (TTL deletion is lazy, ~60 s granularity).~~
      *Implemented in 3C: idle AND absolute deadlines are evaluated
      db-side (`$expr`/`$$NOW`) inside the atomic rotation filter;
      `requireAuth` re-checks both on every request (3B). TTL index
      remains cleanup-only.*
- [x] ~~Reconcile immediate account deactivation with the remaining
      access-token lifetime~~ — *design superseded: audit-revised D-C
      requires live session + user checks on every authenticated
      request, closing the ≤15 min window entirely. Implemented in 3B
      (`requireAuth` live Session + User checks) + 3C (post-commit live-user
      check with compensating family revocation, `user_deleted` marker —
      gated on liveness like every other write; a skipped compensation
      leaves the family unmarked but unusable, see the residual entry).*
- [x] ~~Document the limitations of the bounded `previousHashes` history
      (tokens older than the retained 10 rotations are unrecognizable).~~
      *Implemented in 3C: the bound is mechanical — `$slice: -10` inside
      the rotation pipeline (the schema validator does not run on
      pipeline writes). Evicted tokens are unrecognized → 401 with zero
      mutation; regression-covered across 12 chained rotations.*
- [x] Handle **lost responses during rotation** — *client side implemented
      in 3D (single-flight scoped refresh, direct-successor lineage proof,
      bounded 409 recovery, forced re-login on loss); physical-device
      acceptance pending (see "Phase 3D" below).* *Design resolved:
      option (c) forced re-login; the API never returns an active
      refresh token to a stale-token presenter (no recovery endpoint,
      no token in 409/401 bodies). Client retry bounded per plan §6.2.
      Backend implemented in 3C (409 in-grace / 401+revocation ≥30 s —
      never token material to a stale presenter). **Client side stays
      open for 3D**: single-flight refresh, stored-credential rotation
      and recovery UX.*
- [x] ~~**Handle already-aborted external AbortSignals** in `fetchHealth`~~
      — implemented in Phase 2A (final review): the signal is checked
      before the request is issued, `fetch` is never invoked with an
      already-aborted signal, and a regression test asserts zero
      invocations.
- [ ] **Bound the complete HTTP request lifecycle** — the `fetchHealth`
      timeout currently covers the awaited `fetch()` promise (headers),
      but a slow or stalled asynchronous response-body read
      (`res.json()`/`res.text()`) is not bounded. When the shared
      authenticated client lands, ensure the timeout covers the whole
      request lifecycle including body consumption. *Server side (3B,
      corrected after re-audit finding 2 - never inject a second
      response): socket inactivity bound (`server.setTimeout`, armed
      only while NO request is in-flight - WeakSet tracking on the
      server 'request' event) safely DESTROYS sockets stuck in header
      reception; an incomplete-body request is in-flight, so the
      `responseTimeout` middleware owns it and emits a single
      `503 RESPONSE_TIMEOUT` (then ends the socket gracefully -
      `res 'finish'` is deferred while the request stream is
      unconsumed). A partially transmitted response is terminated by
      destroying the socket - a second response is never injected.
      Idle keep-alive connections are reaped by Node's
      `keepAliveTimeout`. Mutations are gated on liveness: routes
      build `alive = () => res.locals.responseTimedOut !== true &&
      req.aborted !== true && req.socket.destroyed !== true` and pass
      it into the service; `assertAlive()` throws
      `RequestExpiredError` (503 `REQUEST_EXPIRED`) immediately BEFORE
      each DB mutation - `User.create` (post-argon2 hash),
      `Session.create` in `createSessionFamily`/`issueAuthResponse`,
      the guarded `findOneAndUpdate` CAS in `logoutFamily` (3C) and
      `user.save()` in PATCH /me - and
      before each late `res.*` write. Work ALREADY dispatched to
      MongoDB when the deadline fires is NOT cancelled or rolled back;
      its outcome is uncertain (the write may or may not land) - see
      the 3C atomicity entry for the bounding design. Native
      `headersTimeout`/`requestTimeout` properties are still set for
      runtimes that enforce them. Client lifecycle bound pending in
      3D.*
- [x] **Review cancellation and timeout semantics** when implementing the
      shared authenticated HTTP client: per-endpoint-class timeouts,
      AbortController composition, and interaction with the token
      refresh flow (a cancelled refresh must not strand callers).
      *Implemented in 3D: one absolute deadline per HTTP request
      (dispatch + headers + body), a waiter-level deadline/abort that
      detaches without cancelling the shared flight, and timers/listeners
      cleaned on every settlement path (covered by `api-client-test` and
      `auth-controller-requests-test`).*
- [x] **Extend log-redaction tests to real traffic**: the existing test
      only exercises incoming `Cookie`/`authorization`. Add cases for
      response `Set-Cookie` and request `x-api-key`.
      *Implemented in 3B: `redaction.test.ts` asserts `[Redacted]` on
      `authorization`, `cookie`, `x-api-key` and response `set-cookie`
      against the actual serialized log output.*
- [x] **Sanitize unexpected-error serialization**: prevent sensitive data
      exposure through error messages, custom properties, request bodies
      and nested `cause` chains.
      *Implemented in 3B (pulled forward from 3E per audit item 5A,
      hardened after re-audit findings 1+A): `core/logsafe.ts` produces
      an explicitly allowlisted diagnostic shape — `name`, `category`
      (app/mongo/client/unexpected), `code`, `statusCode`, `errno` and
      bounded `cause` chains (depth cap, circular-safe). Every emitted
      VALUE passes an explicit allowlist: recognized error names, codes
      and types only — unknown values fall back to safe generic
      identifiers (`name: 'unknown'`). NO message, stack, property
      value, arbitrary property NAME, function representation or symbol
      description is ever emitted — scrubbing regexes were dropped
      entirely because credentials evade them inside quoted JSON and
      unlabelled text. Non-Error throws serialize structure only
      (`{type, length}`). Structural Error-likes (cross-realm) get the
      same shape. `redactCredentials` remains solely for driver
      messages echoing `scheme://user:pass@` URIs (sanitizeMongoError).
      pino-http uses an explicitly selected request shape (`id`,
      `method`, `path` — query strings are NEVER logged —
      `remoteAddress`, allowlisted transport headers) plus the same err
      serializer, and the error handler terminates the connection for
      post-headers errors instead of delegating to the Express default
      logger — late errors cannot reach stderr with original
      message/stack. Asserted by `redaction.test.ts` and
      `expiration.test.ts` using runtime-generated canaries over real
      HTTP request/error paths, including stderr assertions.*
- [ ] **Regression tests for unexpected HTTP 500**: cover the
      non-`AppError` path end to end — no internal leak in the response,
      stable error contract, exactly-once logging. *Assigned 3E.*
- [x] **Rate limiting and HTTP security headers**: per-route limits on
      auth endpoints at minimum; helmet-style headers (CSP is
      API-appropriate subset). *Implemented in 3B: `helmet`,
      `express-rate-limit` on register/login (env `AUTH_RATE_LIMIT_MAX`,
      one shared budget per IP), CORS allowlist via `CORS_ORIGINS`,
      `TRUST_PROXY` defaulting OFF (validated enum — direct clients
      can't spoof rate-limit identity via X-Forwarded-For), dedicated
      10kb auth body limit, 1mb general limit, bounded request
      lifecycle, `Cache-Control: no-store` on auth + profile responses,
      stable 503 contract for genuine DB unavailability.*
- [ ] **Graceful shutdown** for Express and MongoDB: SIGTERM/SIGINT drain,
      in-flight request completion, connection close, bounded shutdown
      timeout. *Assigned 3A (server.ts hooks) + 3E (regression).*
- [ ] **Remove `runtimeAdapters: { os }` workaround (NODE-7832)** — the
      mongodb driver resolves its `os` adapter via a dynamic `import()`,
      which throws inside jest's VM sandbox; the failure is squashed into
      empty handshake client metadata `{}` that mongod ≥8.3 rejects
      (`ClientMetadataMissingField` code 183). `connectDatabase()` passes
      the adapter explicitly (no-op under plain node). Removal conditions:
      upstream driver release resolving NODE-7832, or dropping the
      vm-sandbox constraint (e.g. `--experimental-vm-modules` migration) —
      whichever lands first; then re-run the api suite without the option.
      *Registered 3A audit follow-up.*
- [x] ~~**Logout/refresh atomicity & concurrency (3C)**~~ — *implemented:
      rotation is one atomic pipeline `findOneAndUpdate` (presented
      `tokenHash` + `revokedAt: null` + both deadlines db-side); logout
      is a guarded `$currentDate` CAS routing stale tokens through the
      shared §5.3 classifier; ≥30 s stale → `reuse_detected` family
      revocation via an evidence-revalidating CAS. Uncertain outcome of
      already-dispatched writes is bounded by the atomic update; liveness
      gates precede every mutation dispatch (no exception, including
      compensating revocation).*
- [ ] **Response liveness checks after awaited ops in GET/PATCH
      `/users/me` (3E)** — 3B gates every *mutation* on liveness, but
      `res.json` writes after awaited reads are not re-checked: GET /me
      (requireAuth + `User.findById`) and PATCH /me (`user.save()`
      followed by the response write). A read can't corrupt data, but
      a late write to a dead socket is wasted work and a noisy error —
      verify and add an `alive()` guard before the response write.
      *3B final audit follow-up.*
- [ ] **Late-error logging isolation under production Express config
      (3E)** — `expiration.test.ts` asserts stderr isolation on a test
      app; verify the same guarantee under the production bootstrap
      (pino-http wired, real destination, `NODE_ENV=production`) so no
      late-error path can reach the framework default logger.
      *3B final audit follow-up.*
- [ ] **In-flight tracking vs HTTP pipelining (3E)** — `bootstrap.ts`
      tracks in-flight requests with a `WeakSet` on the server
      `'request'` event; a pipelined keep-alive request queued on the
      same socket may not be represented. Review whether a per-socket
      counter is more accurate (current behavior is safe regardless:
      the idle bound only destroys sockets with nothing dispatched).
      *3B final audit follow-up.*
- [ ] **Stale "delegate to default handler" references (3E)** — the
      error handler no longer delegates to the Express default handler
      (post-headers → allowlisted log + socket destroy), but
      `responseTimeout.ts`'s doc comment and `errors.test.ts`'s
      "delegates to the Express default handler" test title/comments
      still describe the old behavior. Sweep for accuracy.
      *3B final audit follow-up.*
- [ ] **`deviceInfo` capture (3E)** — the Session field exists but is
      never populated; sessions listing returns it absent until a later
      phase sends client metadata.
- [ ] **Account restoration must invalidate session families** — any
      future account-restore/undelete feature must revoke all previously
      issued session families, or a family rotated before deletion could
      be re-enabled by un-deleting (3C compensating-revocation note).
- [ ] **Bounded classification fallback residual** — if two consecutive
      reuse-revocation CAS attempts miss while stale-token evidence is
      still present (sustained concurrent churn), the answer is 503
      `AUTH_UNAVAILABLE` with no revocation claim and no guaranteed
      eventual completion; the marker may stay absent if no later
      request arrives. Accepted design limitation (3C rev-4).
- [ ] **Compensating revocation may never write `user_deleted`** — when
      liveness gates skip the compensating CAS (expired/disconnected
      request) no later request is guaranteed to re-run it. The
      authorization invariant holds regardless via `requireAuth`'s live
      `deletedAt` check; the marker is bookkeeping (3C rev-4).
- [ ] **Request-path credential sanitization must grow with the auth
      surface (3D/3E)** — today the guarantees are structural:
      `serializeRequest` emits only an allowlist of transport metadata
      (bodies and query strings never logged), pino `redact` pre-covers
      `req.body.{password,refreshToken,token,secret}` and auth/cookie/
      api-key headers, error shapes are allowlisted (`toLogSafeError`),
      and `refresh.test.ts` asserts password/secret/hash/JWT canaries
      never reach captured log output. When Phase 3D/3E add new
      credential-carrying fields or endpoints (e.g. deviceInfo,
      recovery flows), extend the redact paths AND the canary test —
      do not rely on the current paths covering them.

### Phase 3D — Mobile authentication (implementation follow-ups)

> Normative design: Revision 3.4 (owner-approved; independent audits
> ChatGPT + Codex: APPROVE WITH FOLLOW-UPS). The two mandatory P2
> findings (D34-01 late remote logout notice, D34-02 logout during the
> post-commit 409 continuation) are fixed and regression-covered.

- [ ] **Physical-device acceptance (Vivo X300 Pro, Expo Go)** — redirect
      rejection by `expo/fetch` (`redirect: 'error'`, 301/302/307/308 and
      scheme downgrade) on Android and iOS, SecureStore behavior under
      kill/relaunch, incomplete-sign-out warning persistence limits, and
      Retry-control accessibility under TalkBack / font scale / dark
      theme. The synthetic and Jest evidence cannot prove native behavior.
      *Status (3D, post-merge):* Android acceptance **PASSED** on the
      Vivo X300 Pro — Expo Go + rebuilt release APK, P1–P16/P20 run on
      device incl. the D-P1 navigation remediation (anchor + safe
      dismissal). **iOS physical acceptance remains DEFERRED** — an iPhone
      session is still required.
- [ ] **Account management UI (Phase 3E)** — profile edit, sessions list
      and revocation (`getMe` and the sessions API are exposed but not yet
      consumed by any screen).
- [ ] **In-memory cleanup-obligation ledger** — by design it cannot survive
      process death; after a kill the previous/uncertain pair may restore
      legitimately. Revisit only if a durable obligation store is ever
      justified (it would itself be a persistence failure domain).
- [ ] **Keychain accessibility (D-3D-9)** — `WHEN_UNLOCKED` default is used;
      revisit for standalone builds that must refresh in the background.
- [ ] **Entry size budget** — the SecureStore entry embeds the public user
      profile; a very large `avatarUrl` could exceed the 2048-byte budget
      and surface as `vault-unavailable`. Consider storing only
      `{id,email,displayName}` once avatars exist (Phase 3E).
- [ ] **Current-generation `write-uncertain` commits** — the user's own
      just-used pair may remain restorable; the outcome is surfaced (never
      reported as success) but has no cleanup obligation by design.
- [ ] **`auth-modal.ts` docstring cleanup (3E)** — the JSDoc still says
      the fallback "navigate[s] to the anchor explicitly" while the code
      uses `router.replace()` (commit `fdb8951`). Comment-only fix.

### Phase 3E — Mobile account management (design follow-ups)

- [ ] **Profile write ordering and versioned updates** — *Risk:* a
      timed-out PATCH may remain pending server-side and commit **after**
      a later update, overwriting it; no client-side mechanism within the
      current contract can prove a timed-out request died or attribute a
      matching read value to our own request, and under non-monotonic
      `updatedAt` ordering may never be establishable. *Current
      mitigation (3E design):* serialized mutation lane per
      `{gen,sid,userId}`; unresolved writes **block subsequent edits by
      default** (`{kind:'blocked'}`) with an explicit user override
      (`force` → `{kind:'saved', qualified:true}`); qualified/non-final
      UI feedback; `profileStale` persists until an orderable read or
      owner change, while `unresolvedWrites` persists until owner change
      ONLY — no subsequent GET can prove a timed-out PATCH completed —
      never a guaranteed final state.
      *Future solution:* server-enforced version checks or equivalent
      concurrency control — e.g. `If-Match`/ETag conditional PATCH,
      server write tokens / `clientMutationId` echoed on reads, or a
      durable operation-id the client can poll (contract change, deferred
      to a future phase). *Status:* **accepted limitation for Phase 3E** —
      owner-approved; the honest-UI policy is the correct ceiling within
      existing contracts.

## Phase 4/5 — Recipes, search & pagination

- [ ] **Cross-device recipe synchronization (Phase 4)** — owner-approved
      requirement registered during Phase 3 planning: cloud persistence
      of recipes, ingredients, preparation steps, photographs and
      favorites; sync across devices. Boundaries set in
      `docs/phase-3-plan.md` §10 — no sync during Phase 3.
- [ ] **Explicit, user-approved migration of local recipes (Phase 4)** —
      after registration, users with existing local recipes must be
      offered a clear choice to synchronize their collection or defer
      migration. Never automatic; local recipes stay `local-`-prefixed
      and unowned until the user opts in.
- [ ] **Offline changes + re-sync on connectivity (Phase 4)** — edits
      made while offline must queue and reconcile when connectivity
      returns; conflict resolution and duplicate prevention defined
      before enabling sync.
- [ ] **Safe account switching (Phase 4)** — switching accounts must
      never leak or merge one account's cloud data into another's view
      or local store.
- [ ] **Recovery of cloud-backed recipes on a new device (Phase 4)** —
      signing in on a fresh install must restore the synced collection.

- [ ] Pagination is **not immutable**: items whose `updatedAt` changes
      during a scroll may reappear on later pages or be skipped. This is
      inherent to cursor-by-updatedAt ordering; document it in the API
      contract and consider `createdAt`-based ordering for stable feeds
      if it becomes a UX problem.
- [ ] **Evaluate broader search coverage (Phase 5)** — the demo search
      matches titles and tags only. Consider searching by category
      names, actual ingredients and multilingual aliases once real
      recipe data exists.
- [ ] **Keep recipe content independent from the UI locale (Phase 5)** —
      user-authored and imported recipe content must not be tied to the
      application's display language; store content language separately
      so a Spanish user can keep recipes in English and vice versa.
- [ ] **User-preferred serving count (Phase 5)** — optionally scale
      recipes to a preferred number of servings on opening, while
      preserving their original serving count and base quantities.
- [ ] **Favorites hydration failure must not clobber persisted data
      (Phase 4 persistence)** — a failed or timed-out favorites read
      currently resolves to an empty set; once `isReady` flips, the
      persist effect would write that empty state over previously
      stored favorites. Real persistence must distinguish "no stored
      data" from "read failed" and skip writes after a failed hydration.
- [ ] **Ordering of concurrent persistence writes (Phase 4
      persistence)** — verify ordering and final-state consistency when
      multiple asynchronous favorites writes are outstanding (rapid
      toggles under real storage latency); writes must settle to the
      latest in-memory state, not resolve out of order.
- [x] ~~**Validate ingredient model field combinations (Phase 2D/4)**~~ —
      implemented in Phase 2D: `validateIngredientEntry`
      (`lib/recipe-draft.ts`) enforces catalog-ref XOR `customName`,
      `quantity`+`unit` XOR `toTaste`, positive finite quantities and
      optional `note`; the same contract is re-validated on storage
      hydration (`validateStoredRecipe`). Covered by unit tests.
- [ ] **Catalog-specific unit nouns (Phase 5)** — only garlic defines a
      `pieceKey` today (clove/cloves, diente/dientes). Extend the
      catalog with specific piece denominations where natural (e.g.
      onion head, egg, lemon wedge, bread slice), always keeping the
      canonical `unit` in the model and localizing through `pieceKey`.
      Not implemented in Phase 2D by decision.
- [ ] **Expand the ingredient catalog (Phase 5)** — the current
      45-ingredient catalog is a planning baseline, not the product
      target. Grow toward approximately 150–200 common ingredients with
      stable ids, multilingual aliases, appropriate measurement units
      and representative photographs that keep the same provenance and
      licensing standards (author, source, license, license URL,
      modifications — enforced by `image-credits-test`). Before public
      release, evaluate further expansion toward 300–500 ingredients
      based on real recipe coverage and usability. These numbers are
      planning targets, not justification for unverified or redundant
      entries.
- [ ] **Real-device editor verification (Phase 2E)** — exercise the
      recipe editor on device: drag-and-drop reorder vs vertical scroll
      and keyboard, accessible arrow reordering, camera/gallery
      permission prompts (granted/denied/canceled), bottom-sheet
      dismissal via Android back, and the unsaved-changes guard on
      navigation and Android back. Prop-level tests cover structure;
      gesture and permission flows need physical verification.
      *Status (2D):* manual acceptance passed on Vivo X300 Pro
      (2026-12-14): drag-and-drop reorder, anchored detail menu,
      duplicate-ingredient dialog, recipe deletion, post-save
      navigation and the unsaved-changes guard all verified on device.
      *Status (2E.3):* on the standalone APK the owner executed and
      **approved drag-and-drop fluidity for ingredients, steps and
      photographs**, plus camera permission grant/deny/revoke flows.
      Still open for the Phase 2E accessibility deep pass.
- [ ] **Plural-tolerant duplicate matching is a heuristic (Phase 4)** —
      `ingredient-match.ts` collapses +s/+es plurals and the -z→-ces
      swap per word; it is not a dictionary and can over-match
      (a false positive only raises the prompt, never merges). Revisit
      if further locales need proper stemming or if over-matching
      proves noisy in real use.
- [ ] **Decide and document cooking-session persistence (Phase 4)** —
      the detail screen's servings/prepared/done state is intentionally
      in-memory in Phase 2C. Decide whether it should survive app
      restarts or recipe switching, and document the choice. This is
      independent of the two favorites-persistence items above.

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
- [ ] **Reevaluate the residual `glob@7.2.3` advisory**
      (GHSA-c6wh-w8c3-cv3g) and the parent-scoped `overrides`
      (`glob→14.0.6`, `minimatch→11.0.12`) at every Expo SDK / Jest
      upgrade and at the Phase 10 dependency audit. Removal conditions
      are documented in `SECURITY.md` — drop each override when its
      parent ships a range that already resolves patched.
- [ ] **Bump the scoped `glob` override pin to `14.0.8`** — the current
      pin (`14.0.6`) falls inside GHSA-hp5p-9wvv-f553's affected range
      (`>=14.0.6, <14.0.8`, incomplete fix for GHSA-c6wh). Analysis in
      `SECURITY.md` shows no live exposure (no call site passes `ignore`
      together with `windowsPathsNoEscape`), so there is no urgency —
      but a patch-level bump fully remediates the advisory and should
      ride along with the next approved dependency change.
- [ ] **Reassess GHSA-hp5p-9wvv-f553 in `npm audit`** — published
      2026-12-06 but not yet indexed by the npm audit feed (audit count
      unchanged at 27). Re-run `npm audit` periodically; once indexed,
      confirm the finding appears and that the `glob→14.0.8` pin bump
      clears it.
- [ ] **Reassess the `css-what` advisories** (GHSA-4x64-245j-54h4,
      GHSA-2xp8-p559-r942, GHSA-9j36-46c5-8qff — moderate, bundled but
      unreachable: no external CSS is parsed). Full analysis in
      `SECURITY.md` §known residual risk. Re-check when
      `react-native-svg` bumps `css-select` to ≥7, and **before any
      feature parses externally supplied SVG/CSS**.
- [x] ~~**Normalize Windows line endings**~~ — implemented in Phase 2A
      (final review): `.gitattributes` pins `text=auto eol=lf` with
      explicit binary rules for images/fonts/bundles; `npm run
      format:check` verified green from a normalized Windows worktree.
- [ ] **Unify TypeScript versions across workspaces** — root,
      `apps/api` and `packages/shared` declare `^5.9.3` while
      `apps/mobile` declares `~6.0.3`. Align all four on a single
      `~6.0.x` line (the newest major supported by
      `typescript-eslint@8.x`, peer `>=4.8.4 <6.1.0`). Registered in the
      2026-12 dependency audit; blocked by nothing — small chore PR.
- [ ] **TypeScript 7 adoption** — postponed (Dependabot PR #13 closed).
      TS 7 (`tsgo`, native port) ships no programmatic API and
      `typescript-eslint` does not support it yet (peer range caps at
      `<6.1.0`; typescript-eslint/typescript-eslint#12518).
      *Unblock when:* typescript-eslint declares official TS 7 support
      — then migrate deliberately (Microsoft's interim path is an
      `npm:@typescript/typescript6` alias alongside `@typescript/native`).
- [ ] **AsyncStorage 3.x migration** — postponed (Dependabot PR #16
      closed). v3 is a rewrite: instance-based storage via
      `createAsyncStorage`, renamed native module (`RNAsyncStorage`,
      SQLite/Room), new Android install step (`local_repo` Maven entry
      in `android/build.gradle`), dropped callbacks, renamed batch API
      (`getMany`/`setMany`/`removeMany`), removed `mergeItem` and
      `useAsyncStorage`, changed Jest mock subpath. RecipMe's usage is
      limited to `getItem`/`setItem`/`clear` via the default export
      (which keeps the v2 backend), but the native side is not bundled
      in Expo Go 58.
      *Unblock when:* (a) a native development-build / config-plugin
      workflow exists (or Expo Go bundles v3 natively), and (b) a data
      migration plan guarantees preservation of persisted theme, i18n
      locale, favorites and local recipes (v3 changes the on-device
      storage backend). Re-verify the Jest mock import path at that
      time.
- [ ] **Expo SDK 59 migration** — postponed (Dependabot PR #18 closed).
      SDK upgrades are dedicated migrations, not routine bumps: they
      require a compatibility-matrix review, re-alignment of the
      `overrides` pins (`react`, `react-dom`, `gesture-handler`,
      `reanimated`, `worklets` — currently bound to SDK 58 lines),
      `expo install`/`expo-doctor`/`expo export` validation, Expo Go 59
      on the reference device, and a full physical-device regression.
      *Unblock when:* scheduled as its own phase after current work
      stabilizes; check RN 0.89 breaking changes and the vendored
      React Navigation in `expo-router` before starting.
- [ ] **Expo patch drift: `expo@58.1.4`, `expo-router@58.1.1`,
      `jest-expo@58.0.17`** — published 2026-12-16, mid-verification:
      `expo-doctor` and `expo install --check` flag them as the first
      failure on this tree (was 20/20 the previous run). Patch-level
      only — review changelogs and apply in a separate small PR;
      deliberately NOT applied during 3B (unrelated dependency
      change). *3B final audit follow-up.*
- [ ] **Evaluate local pre-commit secret scanning (`ggshield`)** —
      the 3B GitGuardian incidents were test-fixture false positives
      caught only at push time; a local `ggshield` pre-commit hook or
      staged diff scan would surface them before CI. Evaluate for dev
      tooling — must NOT weaken or bypass GitGuardian, scanner config
      or any existing security protection. *3B final audit follow-up.*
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
- [ ] **Surface demo photo attribution in-app before public
      distribution** — `assets/demo/recipes/CREDITS.json` and
      `assets/demo/ingredients/CREDITS.json` record author, source,
      license + link and modifications per photo. CC BY / CC BY-SA
      assets require visible attribution (author, license, license
      link) — e.g. a credits entry under Settings — and BY-SA
      derivatives (the resized bundles) remain under their same
      license. Remove or replace if the demo dataset is dropped before
      release. _(Attribution shipped in PR #19: Settings → About →
      "Image credits" renders every credit from CREDITS.json.)_
- [ ] **Gate:** no unresolved critical or high-severity issues may remain
      before public distribution.
