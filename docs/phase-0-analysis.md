# Phase 0 — Technical Analysis and Planning

> Status: **architecture approved by the owner** and merged. All decisions
> D1–D10 are resolved (see §11).

**Repository:** https://github.com/ayozegr05/recipe-manager (public — owner's decision, see D3)
**Date:** 2026-12-09

---

## 0. Executive summary

An npm monorepo with two applications (`mobile`, `api`) and one shared
package (`shared`) acting as the single source of truth for contracts and
validation (Zod). AI-based recipe extraction is implemented as an
**isolated module inside the API** behind a swappable provider interface —
not as a separately deployed microservice. Social-media import is designed
**assuming that caption access is limited**: the primary flow is text
provided by the user (share intent or paste), with official metadata
(oEmbed) acting as enrichment when available.

**All decisions D1–D10 are approved** (see §11): Gemini+OpenRouter, commit
email `ayozegr05@gmail.com`, public repo with `protect-main` ruleset,
npm workspaces, AI as an isolated module (ports & adapters), Meta
Developers in Phase 6, product name "RecipMe", Render hosting, argon2id,
and a globally curated ingredient library.

---

## 1. Architecture proposal

### 1.1 Overview

```
┌─────────────────────────────────────────────────────────────┐
│                        npm MONOREPO                          │
│                                                              │
│  apps/mobile (Expo/RN)        apps/api (Express/TS)          │
│  ┌──────────────────┐        ┌───────────────────────────┐  │
│  │ app/ (Expo       │  HTTPS │ routes → controllers      │  │
│  │  Router)         │───────▶│   → services → models     │  │
│  │ features/        │  JSON  │ middlewares: auth, zod,   │  │
│  │ components/      │        │   errors, rate-limit      │  │
│  │ lib/             │        │ modules:                  │  │
│  └──────────────────┘        │  auth users recipes       │  │
│           │                  │  ingredients categories   │  │
│           │ uses types &     │  import ai-extraction     │  │
│           ▼ Zod schemas      └───────────────────────────┘  │
│  packages/shared ◄───────────────── uses same schemas        │
│  (DTOs, Zod, enums,                                          │
│   constants)                         ┌──────────┐            │
│                              MongoDB │ Atlas M0 │            │
│                                      └──────────┘            │
│   external: Cloudinary (images) · AI providers (Gemini /     │
│   OpenRouter) · oEmbed (TikTok/IG/FB where applicable)       │
└─────────────────────────────────────────────────────────────┘
```

### 1.2 Key architectural decisions

**npm workspaces monorepo** (no Turborepo/Nx for now).
Rationale: 2 apps + 1 package. Native workspaces cover installation,
per-workspace scripts and shared versioning. Turborepo adds caching and
pipeline orchestration that do not yet justify their configuration
surface. Will be re-evaluated if CI times warrant it.
**Decided: npm workspaces (D4)** — best-proven support with Expo/EAS.

**`packages/shared` as the contract source of truth.**
Zod schemas live in `shared`: the API uses them to validate inputs and
the mobile app uses them to validate forms and infer TypeScript types.
This removes client/server contract drift — one of the most common
failures in full-stack projects. OpenAPI is **generated from the Zod
schemas** (`@asteasolutions/zod-to-openapi` or equivalent) instead of
hand-maintained YAML: the contract can never diverge from the code.

**Layered API organized by domain module.**
Each module (`auth`, `recipes`, `categories`, `ingredients`, `import`,
`ai`) contains `routes → controller → service → model`. Services never
see `req/res`; Mongoose models hold no business logic. This yields
direct testability: services are tested without standing up HTTP.

**AI as an isolated module, not a microservice.**
The brief asks for an "independent service". This is interpreted as
**independence of code and contract** (port/adapter, see §7), not
necessarily a separate deployment. Rationale: operating a single service
in beta reduces cost, latency and complexity (no inter-service auth, no
queues, no double deployment). The interface allows extracting it to a
separate process later without changing consumers. **Decided (D5):
isolated module inside the API.**

**Server state on mobile via TanStack Query.**
Caching, revalidation, loading/error states and optimistic updates
without Redux boilerplate. Minimal global UI state via contexts (auth
session, theme). Rationale: ~90% of this app's state is server state
(recipes, categories, favorites).

---

## 2. Final monorepo structure

```
recipe-manager/
├── apps/
│   ├── api/                          # Express + TS backend
│   │   ├── src/
│   │   │   ├── core/                 # env config, db, logger, errors,
│   │   │   │                         # cross-cutting middlewares
│   │   │   ├── modules/
│   │   │   │   ├── auth/             # register/login/refresh/logout/sessions
│   │   │   │   ├── users/            # profile
│   │   │   │   ├── recipes/          # CRUD + favorites + search
│   │   │   │   ├── categories/
│   │   │   │   ├── ingredients/      # reusable library
│   │   │   │   ├── import/           # social adapters + jobs
│   │   │   │   └── ai/               # RecipeExtractor port + providers
│   │   │   ├── openapi/              # OpenAPI generation from Zod
│   │   │   ├── app.ts                # express app (no listen → testable)
│   │   │   └── server.ts             # bootstrap
│   │   ├── tests/                    # unit + integration (supertest)
│   │   └── package.json
│   ├── mobile/                       # Expo + Expo Router
│   │   ├── app/                      # routes (file-based)
│   │   │   ├── (auth)/               # login, register
│   │   │   ├── (app)/                # tabs: home, cookbook, search,
│   │   │   │                         #   categories, profile
│   │   │   ├── recipe/[id].tsx
│   │   │   ├── recipe/edit.tsx
│   │   │   ├── import/               # share/paste → review
│   │   │   └── settings/
│   │   ├── src/
│   │   │   ├── features/             # auth, recipes, categories, import…
│   │   │   │                         #   each: api.ts, hooks.ts, components/
│   │   │   ├── components/ui/        # design system
│   │   │   └── lib/                  # api-client, secure-store, theme
│   │   └── package.json
├── packages/
│   └── shared/
│       ├── src/
│       │   ├── schemas/              # Zod: recipe, ingredient, category,
│       │   │                         #   auth, import, recipeDraft
│       │   ├── types/                # inferred from schemas
│       │   └── constants/            # enums: difficulty, units, platforms
│       └── package.json
├── docs/
│   ├── adr/                          # architecture decision records
│   ├── api/                          # generated openapi (CI artifact)
│   ├── architecture.md
│   ├── data-model.md
│   ├── roadmap.md
│   └── phase-0-analysis.md           # this document
├── .github/
│   ├── workflows/ci.yml
│   └── PULL_REQUEST_TEMPLATE.md
├── .editorconfig
├── .gitignore
├── CONTRIBUTING.md
├── README.md
├── package.json                      # workspaces + root scripts
└── tsconfig.base.json
```

**Deviations from the brief's proposed layout:** `apps/mobile`, `apps/api`,
`packages/shared`, `docs/`, `.github/` are kept. No `packages/config`
(shared eslint/tsconfig is solved with `tsconfig.base.json` + root flat
eslint config; it can be extracted if it grows).

**Dependency rule:** `mobile` and `api` may depend on `shared`; `shared`
depends on nothing; API modules communicate only through services (never
cross-module model imports).

---

## 3. Initial data model

MongoDB + Mongoose. All documents carry `createdAt`/`updatedAt`
(`timestamps: true`). `ObjectId`s are serialized as `string` in the API.

### 3.1 `users`

| Field          | Type                           | Notes                               |
| -------------- | ------------------------------ | ----------------------------------- |
| `_id`          | ObjectId                       |                                     |
| `email`        | string, unique, lowercase, idx |                                     |
| `passwordHash` | string                         | argon2id (D9)                       |
| `displayName`  | string                         |                                     |
| `avatarUrl`    | string?                        | Cloudinary                          |
| `locale`       | string, default `"es"`         |                                     |
| `deletedAt`    | Date?                          | soft delete (GDPR: scheduled purge) |

### 3.2 `sessions` (refresh tokens)

Rotation with reuse detection ("token family" pattern). Each `sessions`
document **is a family**: all refresh tokens derived from a single login
rotate on the same document, so revoking the document revokes the whole
family.

| Field            | Type                    | Notes                                                                                                       |
| ---------------- | ----------------------- | ----------------------------------------------------------------------------------------------------------- |
| `_id`            | ObjectId                | = `sid` embedded in the access token                                                                        |
| `userId`         | ObjectId, idx           |                                                                                                             |
| `tokenHash`      | string, idx             | SHA-256 of the **current** refresh token (never stored in plain text)                                       |
| `previousHashes` | `[{ hash, rotatedAt }]` | **bounded** history (max 10) of already-rotated hashes — recognizes any previous token, not just the latest |
| `rotatedAt`      | Date                    | last rotation instant → basis for the grace window                                                          |
| `deviceInfo`     | string?                 | user-agent / device name                                                                                    |
| `expiresAt`      | Date, idx TTL           | Mongo auto-deletes on expiry                                                                                |
| `revokedAt`      | Date?                   | logout / revocation / detected theft                                                                        |
| `revokedReason`  | enum?                   | `logout \| user_revoked \| reuse_detected`                                                                  |

### 3.3 `recipes`

| Field                 | Type                                                                      | Notes                                                         |
| --------------------- | ------------------------------------------------------------------------- | ------------------------------------------------------------- |
| `_id`                 | ObjectId                                                                  |                                                               |
| `ownerId`             | ObjectId, idx                                                             | **every query filters by ownerId**                            |
| `name`                | string, required                                                          |                                                               |
| `description`         | string?                                                                   |                                                               |
| `photo`               | `{ url, publicId }?`                                                      | Cloudinary (publicId for deletion/transforms)                 |
| `categories`          | ObjectId[] → categories, idx                                              |                                                               |
| `servings`            | number?                                                                   |                                                               |
| `prepTimeMin`         | number?                                                                   |                                                               |
| `cookTimeMin`         | number?                                                                   |                                                               |
| `difficulty`          | enum `easy\|medium\|hard`?                                                |                                                               |
| `ingredients`         | subdocs: `{ ingredientId?, name, quantity?, unit?, notes? }`              | `ingredientId` null → free text not yet mapped to the library |
| `steps`               | ordered subdocs: `{ order, text, photo? }`                                |                                                               |
| `personalNotes`       | string?                                                                   |                                                               |
| `isFavorite`          | bool, idx                                                                 |                                                               |
| `source`              | `{ type: manual\|instagram\|tiktok\|facebook\|text, url?, importJobId? }` | provenance                                                    |
| `createdAt/updatedAt` |                                                                           |                                                               |

**Indexes:** `{ ownerId:1, updatedAt:-1, _id:-1 }` for **deterministic
cursor pagination** (see §4): the cursor encodes `(updatedAt, _id)` of
the last element; since `_id` breaks ties, page boundaries never overlap
even if inserts or updates happen mid-scroll. Caveat: the view is **not
an immutable snapshot** — an item whose `updatedAt` changes during a
scroll moves in the ordering and may reappear on a later page or be
skipped (registered in `docs/follow-ups.md`). Variants for frequent
filters:
`{ ownerId, categories, updatedAt, _id }` and
`{ ownerId, isFavorite, updatedAt, _id }`.
Search: `{ ownerId, name: "text", description: "text" }` for `?q=`.

### 3.4 `categories`

| Field           | Type                | Notes                                      |
| --------------- | ------------------- | ------------------------------------------ |
| `ownerId`       | ObjectId\|null, idx | `null` = predefined global category (seed) |
| `name`          | string              | compound unique `(ownerId, lowername)`     |
| `color`, `icon` | string?             |                                            |

Seeded global categories + per-user custom ones (only own are
editable/deletable).

### 3.5 `ingredients` (reusable global library)

| Field              | Type               | Notes                                               |
| ------------------ | ------------------ | --------------------------------------------------- |
| `nameNormalized`   | string, unique idx | lowercase, accent-free                              |
| `displayName`      | string             |                                                     |
| `imageUrl`, `icon` | string?            | shared image → avoids duplicating photos per recipe |
| `defaultUnit`      | enum?              |                                                     |
| `aliases`          | string[]           | improves AI matching                                |

**Decided (D10):** **globally curated** catalog (seed + administration,
not per-user). Recipes store `ingredientId` on match and always keep
`name` in plain text, so a recipe never depends on the ingredient
existing; if it is not in the catalog it remains free text.

### 3.6 `import_jobs` (AI traceability — core product feature)

| Field                             | Type                                          | Notes                                |
| --------------------------------- | --------------------------------------------- | ------------------------------------ |
| `userId`                          | ObjectId, idx                                 |                                      |
| `platform`                        | enum `instagram\|tiktok\|facebook\|text`      |                                      |
| `sourceUrl`                       | string?                                       |                                      |
| `rawInput`                        | string                                        | original text — **never lost**       |
| `metadata`                        | mixed                                         | whatever the oEmbed/adapter returned |
| `status`                          | enum `pending\|processing\|extracted\|failed` |                                      |
| `draft`                           | RecipeDraft (Zod schema)                      | structured result                    |
| `missingFields`                   | string[]                                      | fields the AI could not extract      |
| `provider`, `model`, `tokensUsed` |                                               | cost/traceability                    |
| `error`                           | string?                                       |                                      |

When the user confirms the review → a `Recipe` is created with
`source.importJobId` → full traceability chain: original data → extracted
fields → saved recipe → user edits.

### 3.7 Diagram (text)

```
users 1───n sessions
users 1───n recipes n───n categories (ref)   n───1 ingredients (ref per line)
users 1───n import_jobs 1───0..1 recipes
users 1───n categories (own)   global categories: ownerId=null
```

### 3.8 Data policy, retention and GDPR

- **Minimization:** only email, display name and the content the user
  creates or imports are collected. No third-party tracking.
- **Account deletion (right to erasure):** `deletedAt` marks the account
  (sessions revoked → **no new tokens can be issued**) and a job purges
  after **30 days**: user, recipes, own categories, sessions,
  `import_jobs` and Cloudinary images (via `publicId`). Consistent with
  §5, an already-issued access token remains technically valid for its
  remaining lifetime (≤15 min) unless an explicit session check is added
  — reconciliation deferred to Phase 3 (see follow-ups). The window
  allows recovery from accidental deletion; after the deadline the data
  is unrecoverable.
- **Portability:** `GET /users/me/export` (JSON with recipes and data) —
  later phase, already contemplated in the API design.
- **Import retention:** `rawInput` is kept **for as long as the
  associated recipe exists** (provenance traceability). `import_jobs`
  without a recipe (failed, abandoned, unconfirmed drafts) are purged
  after **30 days**. Deleting a recipe also deletes its `import_job`.
- **Logs:** no passwords, tokens or request bodies; only ids, error codes
  and non-sensitive metadata.

---

## 4. API contract design

Base: `/api/v1` · JSON · Bearer access token · normalized errors:

```json
{ "error": { "code": "RECIPE_NOT_FOUND", "message": "...", "details": {} } }
```

Deterministic cursor pagination: `?limit=&cursor=` where the cursor
encodes `(updatedAt, _id)` of the last element and ordering is by that
same pair (index in §3.3). Unlike `offset`, page boundaries do not shift
under concurrent inserts/updates — but the collection itself is not
frozen: items whose `updatedAt` mutates during a scroll may move between
pages (documented limitation, see follow-ups). Response
`{ items, nextCursor }`.

### 4.1 Endpoints (v1)

| Method           | Route                                          | Description                                       | Auth                       |
| ---------------- | ---------------------------------------------- | ------------------------------------------------- | -------------------------- |
| POST             | `/auth/register`                               | sign up                                           | public (rate-limited)      |
| POST             | `/auth/login`                                  | login → `{ accessToken, refreshToken, user }`     | public                     |
| POST             | `/auth/refresh`                                | rotates refresh → new tokens                      | refresh token              |
| POST             | `/auth/logout`                                 | revokes current session                           | access                     |
| GET              | `/auth/sessions`                               | lists active sessions                             | access                     |
| DELETE           | `/auth/sessions/:sid`                          | revokes a specific session                        | access                     |
| GET/PATCH        | `/users/me`                                    | profile                                           | access                     |
| GET/POST         | `/recipes`                                     | list (filters `?q=&category=&favorite=`) / create | access                     |
| GET/PATCH/DELETE | `/recipes/:id`                                 | detail/edit/delete                                | access + owner             |
| POST             | `/recipes/:id/photo`                           | image upload (multipart or signed-url)            | access + owner             |
| GET/POST         | `/categories` · PATCH/DELETE `/categories/:id` |                                                   | access (edit own only)     |
| GET              | `/ingredients?q=`                              | library search                                    | access                     |
| POST             | `/imports`                                     | `{ platform, url?, text? }` → `{ jobId }`         | access + strict rate-limit |
| GET              | `/imports/:id`                                 | status + `draft` + `missingFields`                | access + owner             |
| POST             | `/recipes/from-import/:jobId`                  | confirms review → creates recipe                  | access + owner             |

### 4.2 Contract rules

- Every input validated with `shared` Zod schemas (`validate(schema)` middleware).
- Every `ownerId` resource is checked in the query, not just by `:id`
  (`findOne({ _id, ownerId })` → 404 if not yours, not 403, to avoid
  leaking existence).
- OpenAPI generated in CI from the schemas → `docs/api/openapi.json`
  published as an artifact and served at `/docs` (Scalar/Swagger) in dev
  only.

---

## 5. Authentication strategy

| Element              | Decision                                                                                                                                                                               |
| -------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Access token         | JWT HS256, **15 min**, payload `{ sub, sid, typ:"access" }`                                                                                                                            |
| Refresh token        | opaque 256-bit random, **30 days**, rotated on every use                                                                                                                               |
| Request verification | **`requireAuth` is stateless**: verifies only JWT signature + `exp` + `typ`. **No Mongo lookup per request.**                                                                          |
| Session check        | only at `POST /auth/refresh` and on **sensitive operations** (password change, account deletion, session revocation) — defense in depth where it matters                               |
| Documented trade-off | a revocation **does not invalidate** an already-issued access token: it may remain valid for its remaining lifetime (≤15 min). Mitigated by short TTL + session check on sensitive ops |
| Server storage       | only SHA-256 of refresh tokens in `sessions` (never plain)                                                                                                                             |
| Mobile storage       | `expo-secure-store` (Keychain/Keystore). Never AsyncStorage                                                                                                                            |
| Passwords            | argon2id (D9)                                                                                                                                                                          |
| API hardening        | helmet, restricted CORS, `express-rate-limit` (auth: 10/15min/IP; imports: 10/day/user), body-size limits                                                                              |
| Password recovery    | later phase: opaque token + email (resend/SES) — already contemplated in the model                                                                                                     |

### 5.1 Refresh-token rotation (detail)

Requirements: detect reuse of any previous token **within the retained
hash history** (bounded, not any historical token), tolerate legitimate
concurrent refreshes without false positives, and revoke the family on
theft.

**1. Atomic rotation** — a single per-document operation:

```js
Session.findOneAndUpdate(
  { _id: sid, tokenHash: sha256(presented), revokedAt: null },
  {
    $set: { tokenHash: sha256(newToken), rotatedAt: now },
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

MongoDB's document-level atomicity guarantees **a single winner** among
concurrent requests: only the first update whose filter matches the
current `tokenHash` rotates; the rest get `null` and are classified:

**2. Rejected-token classification:**

| Case                                                             | Action                                                                                                                                                                                                                                       |
| ---------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `hash` ∈ `previousHashes`, rotated **< 30 s** ago (grace window) | Legitimate concurrent refresh (two parallel mobile requests) → `409 TOKEN_ROTATED`; the client retries with its newest stored token. The mobile app also applies **single-flight** (mutex) on refresh to avoid this case in the first place. |
| `hash` ∈ `previousHashes`, rotated **≥ 30 s** ago                | **Real reuse** → `revokedAt=now`, `revokedReason='reuse_detected'` → family dies → `401`. Both attacker and legitimate user are locked out — re-login is forced.                                                                             |
| unknown `hash`                                                   | `401` invalid token                                                                                                                                                                                                                          |

**3. Why a history instead of replacing the hash:** if we only stored the
new hash, a token stolen several rotations ago would be unrecognizable —
an attacker could present it and the server could not even detect it.
The bounded history (`$slice: -10`) balances detection capability vs.
document size; a token older than the retained history is an accepted
residual case (the useful theft window is recent).

**Why short-lived JWT + rotating refresh instead of pure opaque
sessions:** the access JWT keeps request verification stateless
(scalability); rotation with history + reuse detection mitigates refresh
theft. Assumed trade-off: non-immediate revocation (≤15 min window).

Documented alternative: RS256 only if AI extraction is split into another
service that must verify tokens without sharing the secret.

---

## 6. Social-media import strategy

### 6.1 Honest premise

Instagram, TikTok and Facebook **do not freely expose third-party post
captions**. The design does not assume otherwise, nor does it use
scraping that bypasses restrictions. Content-retrieval hierarchy:

1. **User-provided text** (primary flow):
   - Android **Share Intent** (receiving `text/plain` / URL shared from
     the social app → our app). iOS: equivalent share extension.
   - Pasting the caption/description on the import screen.
   - Manual entry.
2. **Official metadata** (enrichment, when available):
   - **TikTok oEmbed**: public endpoint, returns title/author/thumbnail.
     Viable today for public videos.
   - **Instagram oEmbed**: requires an approved Meta app (Facebook Login +
     permissions). May return the caption, but availability is **not
     guaranteed** (permission scope, API changes, post privacy) — the
     manual-paste fallback is always kept. **Decided (D6): apply in
     Phase 6.**
   - **Facebook oEmbed**: same, more restrictive.
   - With no access → whatever exists is stored (e.g. title/thumbnail
     only) and the UI states clearly what is missing.
3. **Never**: authenticated scraping, login bypass, browser automation
   against ToS.

### 6.2 Adapters

```ts
interface SocialImportAdapter {
  platform: "instagram" | "tiktok" | "facebook" | "text";
  canHandle(input: ImportInput): boolean;
  fetchMetadata(input: ImportInput): Promise<SourceMetadata>;
  // { caption?, title?, authorName?, thumbnailUrl?, canonicalUrl? }
}
```

One adapter per platform + `TextAdapter` (direct input) + a platform
detector by URL domain. If a platform offers no available caption,
`fetchMetadata` returns what exists and `missingFields` includes
`"caption"` → the UI asks the user for the text instead of faking
success.

### 6.3 Honesty rule (product invariant)

`status = extracted` **only** if there is real text to process. If no
information was retrieved → clear UI state + CTA "paste the description".

---

## 7. AI integration architecture

### 7.1 Port and providers

```ts
interface RecipeExtractor {
  extract(input: ExtractionInput): Promise<ExtractionResult>;
}
interface ExtractionInput {
  rawText: string;
  sourceUrl?: string;
  platform?: string;
}
interface ExtractionResult {
  draft: RecipeDraft; // Zod schema shared with mobile
  missingFields: string[]; // e.g. ["servings","cookTimeMin"]
  provider: string;
  model: string;
  tokensUsed: number;
}
```

The `AI_PROVIDER` env var selects the implementation: `gemini`,
`openrouter`, `openai`, `anthropic`, `fake` (tests/dev at no cost).

**Decided (D1):** primary provider **Gemini** (direct API, generous free
tier) + **OpenRouter** as second provider (multi-model gateway, allows
switching models and using free tiers without code changes).
OpenAI/Anthropic remain supported through the same interface if needed
later.

### 7.2 Pipeline

```
rawInput ──▶ prompt with JSON Schema ──▶ response ──▶ Zod parse
   │                                                   │ ok → draft + missingFields
   │                                                   ▼ fail
   │                              1 retry with validation-error feedback
   │                                                   ▼ fail
   └─────────── import_job.status = failed + readable error
```

- Provider **structured outputs / JSON mode** + Zod validation as the net.
- The prompt explicitly instructs: _do not invent quantities or steps;
  anything absent goes to `missingFields`_; ambiguous amounts ("a pinch")
  are preserved as textual `unit`/`notes`.
- Limits: `rawText ≤ 12k chars`, 30 s timeout, 1 retry, per-user rate
  limit.
- Cost: `tokensUsed` recorded per job → per-user consumption metric.
- Future extensibility without breaking the contract: `audioUrl`
  (transcription) and `images[]` (multimodal) are **candidate future
  fields** for `ExtractionInput` — they are not part of the current
  definition in §7.1 and would be added as optional fields when needed.

### 7.3 Review before saving

The `draft` is never saved directly as a recipe: a review screen with
editable fields, highlighted `missingFields`, and a provenance badge.
The final recipe keeps `source.importJobId`.

---

## 8. Testing strategy

| Layer           | Tooling                                              | What is tested                                                                      | When       |
| --------------- | ---------------------------------------------------- | ----------------------------------------------------------------------------------- | ---------- |
| shared          | Jest                                                 | Zod schemas (valid/invalid cases)                                                   | Phase 1+   |
| api unit        | Jest                                                 | services, AI extractors (`fake` provider), auth utils (rotation, reuse detection)   | per module |
| api integration | Jest + Supertest + `mongodb-memory-server`           | real endpoints: full auth flow, CRUD with ownership (other's recipe → 404), imports | per module |
| mobile          | Jest + RNTL                                          | key UI components, forms, feature hooks, review screen                              | Phase 2+   |
| E2E             | **Maestro** (proposed over Detox: simpler with Expo) | flows: register→create recipe→edit; import→review→save                              | Phase 10   |

Coverage target: critical services (auth, recipes, ai) ≥ 80% lines; no
hard threshold elsewhere but tests are mandatory in every feature PR.
AI response fixtures in `tests/fixtures/` for deterministic tests.

---

## 9. GitHub & CI/CD

### 9.1 Current state (already applied)

- Repo `ayozegr05/recipe-manager` created and **public** (owner's
  decision D3: the original brief required private; it was opened to
  enable free branch protection).
- Local commit identity: `Ayoze Gómez Rosa <ayozegr05@gmail.com>`
  (decision D2; the owner was warned the email is visible in the public
  history).

### 9.2 `main` protection — ✅ applied

GitHub Free does not allow rulesets on private repos; after going public
the **`protect-main`** ruleset (id 29124947) was activated:

- ❌ `main` deletion forbidden.
- ❌ Force-push / history rewrite forbidden.
- ✅ All changes to `main` must arrive **via Pull Request** (direct pushes rejected).
- ✅ Linear history required (squash/rebase merge, no merge commits).
- Required reviews: **0** (solo project; the owner merges own PRs).
  Raise to 1 when collaborators join.
- Once the CI workflow exists (Phase 1), a `required_status_checks` rule
  will be added → merge blocked if tests/lint/types fail.

### 9.3 Workflow

- Branches: `feature/*`, `fix/*`, `refactor/*`, `docs/*`. Never directly on `main`.
- Conventional Commits (`feat(api): ...`), one scoped PR per feature,
  PR template with checklist (tests, types, lint, docs).

### 9.4 CI (`.github/workflows/ci.yml`) — Phase 1

```
jobs: changes → affected [shared, api, mobile] workspaces
  per affected workspace: npm ci → tsc --noEmit → eslint → prettier --check → jest
  api: + jest --coverage (integration with mongodb-memory-server)
  openapi: generate + diff (fails if contract and code diverge)
```

Phase 11 adds: `eas build` (preview per PR / production per tag) — with
prior approval per the builds rule.

---

## 10. Roadmap broken into verifiable tasks

"Done" per task = tests+types+lint green on a merged PR.

### Phase 1 — Monorepo & infrastructure

| #   | Task                                                           | Verification                               |
| --- | -------------------------------------------------------------- | ------------------------------------------ |
| 1.1 | npm workspaces + tsconfig.base + root eslint/prettier          | `npm run lint` / `typecheck` green at root |
| 1.2 | `packages/shared` with 1 example schema                        | api imports it and compiles                |
| 1.3 | `apps/api` skeleton: health endpoint + env config + logger     | `GET /health` 200 + supertest              |
| 1.4 | `apps/mobile` skeleton Expo+Router                             | runs in Expo Go, 1 screen                  |
| 1.5 | CI workflow (§9.4)                                             | test PR with green checks                  |
| 1.6 | README, CONTRIBUTING, .env.example, .editorconfig, PR template | docs review                                |

### Phase 2 — Design system & UI

2.1 theme tokens (color/typography/spacing) · 2.2 base ui/ components
(Button, Input, Card, Tag, EmptyState, Loading) · 2.3 navigation: tabs +
stack + session guards · 2.4 skeleton screens of the 11 views ·
2.5 basic dark mode — _verify: RNTL on components + manual navigation._

### Phase 3 — Auth & users

3.1 users+sessions model · 3.2 register/login/refresh/logout + middleware ·
3.3 rotation + reuse detection (dedicated tests) · 3.4 auth rate-limit + helmet ·
3.5 mobile: secure-store + auth context + login/register screens ·
3.6 active sessions in settings — _verify: full login→refresh→logout
integration._

### Phase 4 — Recipes CRUD

4.1 model + schemas · 4.2 CRUD endpoints + ownership · 4.3 photo upload
(Cloudinary signed) · 4.4 list/detail/create/edit on mobile ·
4.5 loading/error/empty states — _verify: CRUD E2E app vs local API._

_Owner-registered during Phase 3 planning (`docs/phase-3-plan.md` §10):_
cross-device sync · cloud persistence of recipes/ingredients/steps/
photos/favorites · explicit opt-in migration of local recipes ·
offline edits + re-sync · conflict resolution + duplicate prevention +
safe account switching · new-device recovery.

### Phase 5 — Categories, favorites, search

5.1 category seed + custom CRUD · 5.2 favorite toggle · 5.3 filters +
text search · 5.4 cookbook/search/categories UI.

### Phase 6 — Social import

6.1 `import_jobs` + adapters + platform detector · 6.2 TikTok oEmbed ·
6.3 Android Share Intent (+ paste) · 6.4 import UI with honest fallbacks
(§6.3) — _verify: sharing a TikTok URL → real metadata; IG without
access → asks for text._

### Phase 7 — AI extraction

7.1 port + fake provider + prompt/JSON schema · 7.2 real providers +
Zod validation + retry · 7.3 limits/cost/`missingFields` · 7.4 review
screen → save — _verify: real text → validated draft → recipe with
traceability._

### Phase 8 — Ingredients & images

8.1 catalog + matching/normalization · 8.2 ingredient images/icons ·
8.3 recipe ingredient editor.

### Phase 9 — Shopping list & extras

9.1 list model · 9.2 add-from-recipe (serving scaling) · 9.3 list
screen · 9.4 password recovery + email.

### Phase 10 — Quality

10.1 critical coverage ≥80% · 10.2 security audit (deps, secrets,
rate-limits) · 10.3 accessibility (labels, contrast, sizes) ·
10.4 performance (pagination, images, cold start) · 10.5 Maestro E2E.

### Phase 11 — Deployment & beta

11.1 API deploy (Render — D8) + Mongo Atlas · 11.2 envs & CI secrets ·
11.3 EAS build → APK/AAB (with approval) · 11.4 internal Play Console
beta · 11.5 basic monitoring (Sentry or structured logs).

### Phase 12 — Docs & portfolio

12.1 final README + demo · 12.2 consolidated ADRs · 12.3 final diagrams ·
12.4 public-repo security review (audit history for secrets; decide
whether to rewrite emails to noreply).

---

## 11. Technical risks and decision log

### Decisions (all resolved)

| #   | Decision                              | Resolution                                                       | Notes                                                                                                     |
| --- | ------------------------------------- | ---------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| D1  | Initial AI provider                   | ✅ **Gemini + OpenRouter** (multi-provider behind the interface) | Gemini direct API as primary; OpenRouter as multi-model gateway. Keys via secrets manager.                |
| D2  | Commit email                          | ✅ **`ayozegr05@gmail.com`**                                     | Applied as repo-local identity. Note: the email is visible in the public commit history (owner informed). |
| D3  | `main` protection                     | ✅ **public repo + free ruleset**                                | `protect-main` ruleset active (§9.2). The brief required private; the owner chose to open it.             |
| D4  | Package manager                       | ✅ **npm workspaces**                                            | Most stable support with Expo/EAS/RN.                                                                     |
| D5  | AI: module in API vs separate service | ✅ **isolated module (ports & adapters)**                        | No independent microservices; extractable if volume requires.                                             |
| D6  | Meta Developer (oEmbed IG/FB)         | ✅ **postpone to Phase 6**                                       | Blocks nothing before; TikTok works without it.                                                           |
| D7  | Product name                          | ✅ **"RecipMe"** (provisional)                                   | Repository stays `recipe-manager`.                                                                        |
| D8  | API hosting                           | ✅ **Render as first option**                                    | Costs to be reviewed in Phase 11.                                                                         |
| D9  | Password hashing                      | ✅ **argon2id**                                                  | Current OWASP recommendation; bcrypt only as fallback if binaries cause CI issues.                        |
| D10 | Ingredient library                    | ✅ **globally curated catalog**                                  | Users reference existing ingredients or leave free text in their recipe.                                  |

### Technical risks

1. **Social caption access (high):** IG/FB will likely not provide
   captions without an approved app; even with it, caption availability
   is not guaranteed. **Designed mitigation** (not yet implemented):
   flows centered on user-provided text + honest states. Residual risk:
   the expectation of "paste a URL and it works" — manage in UX and
   marketing.
2. **AI cost/limits (medium):** abuse of the imports endpoint.
   **Designed mitigation:** per-user rate limit, token logging and input
   cap — effective only once implemented (Phase 7). Beta: review real
   consumption.
3. **Secrets on mobile (medium):** AI keys and Cloudinary secrets must
   never ship in the bundle — design routes every AI call/signed upload
   through the API; `EXPO_PUBLIC_*` only for public URLs. Verified at
   review time per phase.
4. **Expo/RN versioning in monorepo (low-medium):** npm workspaces
   hoisting may conflict with Metro. **Contingency designed:** `nohoist`/
   `expo-yarn-workspaces` equivalent documented in Phase 1 if the problem
   appears. _(Phase 1 note: no conflict observed; Metro resolved the
   workspace without nohoist.)_
5. **mongodb-memory-server on Windows/CI Linux:** designed for CI
   integration tests; on local Windows it may download binaries —
   documented fallback: docker compose with real mongo. _(Phase 1 note:
   not yet in use — current tests are pure unit/HTTP, no Mongo yet.)_
6. **GDPR:** minimal data, soft-delete with scheduled purge, data export
   in a later phase; to be recorded in an ADR. **Designed, not yet
   implemented.**
7. **iOS Share Intent:** share extension requires native config; with
   Expo it is solved via `expo-share-intent` + config plugin — verify
   current SDK support in Phase 6.

---

## 12. Next step

With this PR merged (performed by the owner on GitHub), Phase 1 starts
with task 1.1 on branch `feature/monorepo-setup`.
