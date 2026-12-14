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
  `react-dom`, `glob` and `minimatch` inside dependency chains whose
  parents do not offer patched releases yet.

## Override acceptance criteria

Each override was accepted only after verifying the parent's actual
API surface against the new major version:

| Parent | Override | API used by parent | Verified |
|---|---|---|---|
| `@jest/reporters`, `jest-config`, `jest-runtime` | `glob` 13→14 | `glob.sync(pattern, opts)` | `glob.sync` exists and works in v14 (tested) |
| `test-exclude@7` | `glob` 10→14, `minimatch` 10→11 | `{ glob }` promise API + `minimatch(path, pattern, opts)` | Both signatures stable in the new majors (tested) |
| `@expo/fingerprint` | `minimatch` 10→11 | `new Minimatch(pattern, opts)` | Class export unchanged in v11 (tested — fingerprint hash generates) |

**Removal conditions:** an override is removed when (a) the parent
releases a version whose declared dependency range already resolves to
a patched release, or (b) the pinned version itself conflicts with a
required parent update. Re-verify on every Expo SDK or Jest major bump.

## Known residual risk (accepted, documented)

### Audit snapshot — 2026-12 dependency maintenance review

`npm audit` currently reports **27 moderate-severity findings** against
`main@c962e2b` (re-verified after the PR #20 merge and the
`lucide-react-native@1.90.0` bump — count unchanged). The raw count is
inflated by transitive listing: it collapses to **4 root advisories on
3 vulnerable packages**:

| Root advisory | Vulnerable package | Affected range | Patched | Reach via | Scope |
|---|---|---|---|---|---|
| GHSA-c6wh-w8c3-cv3g | `glob@7.2.3` | `<=14.0.5` | none for 7.x (API removed in ≥8) | `test-exclude@6` ← `babel-plugin-istanbul` ← jest coverage chain | **dev-only** |
| GHSA-4x64-245j-54h4, GHSA-2xp8-p559-r942, GHSA-9j36-46c5-8qff | `css-what@6.2.2` | `2.0.0–8.0.0` | `8.1.0` | `react-native-svg@15.16.0` → `css-select@5.2.2` | **production bundle** (unreachable — see below) |
| (same trio, parent entry) | `css-select@5.2.2` | `2.1.0–6.0.0` | `7.0.0` | `react-native-svg@15.16.0` | production bundle (unreachable) |

The remaining ~24 findings are jest toolchain packages flagged solely
for *depending* on the packages above (`jest`, `jest-expo`,
`babel-jest`, `@jest/*`, `ts-jest`, `@testing-library/react-native`,
`expo-router`, `lucide-react-native`, …). `npm audit`'s suggested
remediations are all **semver-major downgrades** (jest 30→25,
jest-expo 58→37, ts-jest →29.1.2, expo-router →5.1.11) that would
break the pinned Expo SDK 58 toolchain — none are applicable.

**Dev vs production scope:** ~23 of 27 findings exist only in the
jest/coverage toolchain and never ship in the Metro bundle or run in
the API process. The 4 findings on the `react-native-svg` chain are
bundled but carry **no reachable input path** (detailed analysis
below). This is not a claim of zero risk — see the residual-risk
statements and reassessment triggers in each entry.

**Mitigation status:** all applicable non-breaking mitigations are
already in place (parent-scoped `overrides` for `glob`/`minimatch`
where the parent's API survives the new major). The three remaining
roots have **no compatible fix today**: `glob@7` cannot be overridden
to ≥8 through `test-exclude@6` (callback API removed), and
`react-native-svg@15.16.x` still declares `css-select@^5`.

**Reevaluation conditions:** every Expo SDK or jest-expo major bump,
Phase 10 dependency audit, any feature that would feed externally
supplied SVG/CSS to `react-native-svg`, and any coverage run moved to
a path containing braces.

---

**GHSA-c6wh-w8c3-cv3g** (moderate) — `glob@7.2.3`, reachable only
through `test-exclude@6` ← `babel-plugin-istanbul@6` ←
`@jest/transform@29` ← `babel-jest@29` ← `@react-native/jest-preset`
(coverage collection in jest-expo, dev-time only).

**Precise exploitation conditions:** the advisory requires (1) glob
being invoked with `ignore` patterns that are absolute paths, and
(2) the `cwd`/`root` containing brace characters `{`/`}` — under those
conditions the ignore rule is silently skipped and files are listed
that should have been excluded. In this repository neither condition
is met: source paths contain no braces, and `test-exclude` is fed
relative exclusion globs from our own jest config — both inputs are
developer-controlled, never user input.

**Why it cannot be removed today:** `test-exclude@6` calls
`promisify(require('glob'))` — the callback-style API that glob ≥8
removed — so no glob 7→14 override is possible without breaking the
coverage toolchain; and no patched glob 7.x exists. The chain is owned
by `@react-native/jest-preset@0.88`, pinned through `jest-expo ~58`.

**Residual risk:** a future coverage run executed inside a directory
whose path contains braces could silently widen the set of scanned
files — a correctness issue, not a data-exposure issue in this
project. Accept until `jest-expo`/`@react-native/jest-preset` ships on
a newer major.

---

**GHSA-4x64-245j-54h4, GHSA-2xp8-p559-r942, GHSA-9j36-46c5-8qff**
(all moderate) — `css-what@6.2.2` (CSS selector parser), reached via
`react-native-svg@15.16.0 → css-select@5.2.2`. Reviewed on
2026-12-10:

- **Affected/patched versions:** `css-what` 2.0.0–8.0.0 → patched in
  `8.1.0`; `css-select` 2.1.0–6.0.0 → patched in `7.0.0`. However
  `react-native-svg@15.16.x` declares `css-select@^5.1.0`, so **no
  compatible fix exists today** — bumping would require an unsupported
  major override of a native-rendering dependency.
- **Bundle inclusion:** `react-native-svg` re-exports `SvgCss` /
  `SvgWithCss` / `WithLocalSvg` from its main entry
  (`ReactNativeSVG.js → deprecated → css/css.js`), so `css-select` and
  `css-what` are statically reachable and ship in the Android bundle.
- **Reachable input paths: none.** All three advisories require
  attacker-controlled CSS input (nested/malformed selectors or AST
  serialization). RecipMe never parses external CSS: lucide icons are
  static component trees (`Path`/`G` elements, no `css` prop, no
  `SvgCss`, no `<Style>`). There is no runtime entry point feeding
  user input to the parser.
- **Accepted residual risk:** the vulnerable code is bundled but dead
  in practice — DoS (stack exhaustion) or selector injection would need
  a call site we do not expose. Risk becomes real only if a future
  feature feeds externally supplied SVG/CSS to `react-native-svg`'s
  CSS machinery.
- **Reassessment triggers:** (a) `react-native-svg` releases a version
  declaring `css-select@>=7` — apply via `npx expo install` and drop
  this entry; (b) **before any feature parses externally supplied
  SVG/CSS** (e.g. imported recipe images, user-provided markup),
  re-evaluate this advisory first; (c) Phase 10 dependency audit.

### Review schedule

- **Weekly:** Dependabot (npm) opens grouped PRs — see
  `.github/dependabot.yml`. Expo-grouped bumps are reviewed and applied
  via `npx expo install`, not raw merges.
- **Every Expo SDK or jest-expo major upgrade:** re-run `npm audit`,
  `expo-doctor` and `expo install --check`; re-evaluate the glob@7
  residual.
- **Phase 10 (pre-release audit):** full re-audit of all residual
  advisories.

## Scope notes

- The API surface is currently a single `/health` endpoint behind no
  authentication; auth lands in a later phase (see
  `docs/phase-0-analysis.md`).
- `glob`/`minimatch` do not ship in the Metro bundle nor run in the
  API process; they exist only in the dev/build toolchain (jest,
  coverage, expo fingerprint).
