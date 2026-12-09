# Phase 1 — Implementation notes

Deviations and decisions taken during Phase 1 implementation that are
not part of the Phase 0 architecture record (kept as-is, historical).

## Deviations from the Phase 0 plan

| Topic | Plan (phase-0) | Implemented | Reason |
|---|---|---|---|
| CI shape (§9.4) | separate checks per concern | single `ci` job: install → build shared → format → lint → typecheck → test | simpler required-status-check (`ci`); can split into parallel jobs when duration warrants |
| Expo Router dir | `app/` at mobile root | `src/app/` | aligns with `src/`-based layout and Expo's documented convention |
| TypeScript versions | one version | `5.9.3` (api/shared) + `6.0.3` (mobile, template-pinned) | SDK template ships TS 6; shared's `dist` .d.ts are consumed cleanly by both majors |
| Dependency pins | none foreseen | root `overrides`: `react`/`react-dom` 19.3.0, `glob` 14.0.6, `minimatch` 11.0.12 (parent-scoped) | dual-React hoisting broke jest-expo; glob/minimatch advisories in dev chains — see SECURITY.md |
| `react-dom` | transitive peer | explicit dep `19.3.0` | npm auto-installed 19.3.1 as peer, forcing a second React copy; explicit pin keeps the tree single-versioned |
| Repo hardening | Dependabot not mentioned | vulnerability alerts + automated security fixes + secret scanning + push protection enabled; `.github/dependabot.yml` grouped | outcome of the Phase 1 audit review |
| `mongodb-memory-server` | planned for integration tests | not installed yet | no persistence layer exists yet — tests are unit/HTTP only |

## Non-deviations worth noting

- `packages/shared` compiles to `dist` via `tsc` (as designed) — consumed
  identically by tsx (API dev), ts-jest (tests) and Metro (mobile).
- `/health` and `/api/v1/health` both served; the mobile screen validates
  the payload with the shared Zod schema (contract demo).
- No `nohoist`/custom Metro config needed — workspaces resolution worked
  out of the box for bundling (`expo export` verified).

## Closeout

Merged via PR #3 (squash, `871e48f`) after review. Manual acceptance on
Windows 11 + Android (Vivo X300 Pro, Expo Go over LAN) passed: API
reachable, correct unreachable/recovery states on backend stop/start,
both `/health` endpoints verified. Deferred items live in
`follow-ups.md` under their target phases.
