# Contributing

## Ground rules

- All code, comments, commits, branches, PRs and docs are in **English**.
- Never commit to `main` directly — every change arrives via Pull Request.
- Never commit secrets or `.env` files (`.env.example` only).
- TypeScript `strict`; avoid `any` — justify it in a comment if truly needed.

## Branches

```
feature/<short-description>   new functionality (feature/recipes-crud)
fix/<short-description>       bug fixes (fix/refresh-rotation-race)
refactor/<short-description>  internal changes, no behavior change
docs/<short-description>      documentation only
```

## Commits — Conventional Commits

```
feat(api): add recipe list endpoint with cursor pagination
fix(mobile): handle unreachable API on home screen
docs: update data model for ingredient aliases
chore(ci): add coverage upload
```

Keep commits small and scoped; describe the *why*.

## Pull Requests

1. Branch from an up-to-date `main`.
2. One feature/fix per PR — no bundled unrelated changes.
3. Fill the PR template (summary, type, checklist, test plan).
4. Required before merge: `lint`, `typecheck`, `format:check`, `test`
   green in CI.
5. Squash-merge to keep `main` history linear.

## Code conventions

- **API (`apps/api`)**: layered modules `routes → controller → service →
  model`; services never see `req/res`; validate every input with the
  shared Zod schemas via middleware.
- **Mobile (`apps/mobile`)**: routes in `src/app/` (thin wrappers);
  feature logic in `src/features/<name>/`; reusable UI in
  `src/components/ui/`; client/env/utils in `src/lib/`.
- **Shared (`packages/shared`)**: the single source of truth for API
  contracts. It must never import from `apps/*`. Changes here affect both
  ends — run the full test suite.
- Tests live in `tests/` (api, shared) or `__tests__/` next to the code
  (mobile).

## Env & secrets

- `EXPO_PUBLIC_*` variables are bundled publicly — only non-secret URLs.
- API keys (AI providers, Cloudinary, DB) live only in `apps/api/.env`
  and the CI secrets store — never in the repo, never on mobile.
