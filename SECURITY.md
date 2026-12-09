# Security

## Reporting a vulnerability

This is a portfolio project under active development. If you find a
security issue, please open a private report via GitHub Security
Advisories instead of a public issue.

## Dependency policy

- Dependencies are pinned to versions compatible with **Expo SDK 58**
  in `apps/mobile` (via `npx expo install`) — do not bump them outside
  that mechanism.
- `npm audit fix --force` is **never** applied: proposed "fixes" can
  downgrade pinned packages (e.g. `expo@58` → `expo@52`).
- Scoped npm `overrides` in the root `package.json` pin `react`,
  `react-dom`, `glob` and `minimatch` to safe versions inside
  dependency chains whose parents do not offer patched releases yet.

## Known residual risk (accepted, documented)

| Advisory | Package | Where | Why it remains |
|---|---|---|---|
| GHSA-c6wh-w8c3-cv3g (moderate) | `glob@7.2.3` | `test-exclude@6` under `@react-native/jest-preset` (coverage only, dev-time) | `test-exclude@6` uses glob's callback API, removed in glob ≥8 — an override would break the test toolchain. Exploitation requires a `cwd` path containing braces plus absolute `ignore` patterns — neither occurs in this project. No fix exists within glob 7.x. |

### Review schedule

- **Weekly:** Dependabot (npm) opens grouped PRs — see
  `.github/dependabot.yml`. Expo-grouped bumps are reviewed and applied
  via `npx expo install`, not raw merges.
- **Every Expo SDK upgrade:** re-run `npm audit`, `expo-doctor` and
  `expo install --check`; the glob@7 residual is re-evaluated when
  `jest-expo`/`@react-native/jest-preset` move to a newer major.
- **Phase 10 (pre-release audit):** full re-audit of all residual
  advisories, including secrets scanning and production-dep review.

## Scope notes

- The API surface is currently a single `/health` endpoint behind no
  authentication; auth lands in a later phase (see
  `docs/phase-0-analysis.md`).
- Mobile runtime and API runtime do **not** ship `glob`/`minimatch`;
  they exist only in the dev/build toolchain.
