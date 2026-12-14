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
`main@0811be0` (re-verified after the PR #20 merge and the
`lucide-react-native@1.90.0` bump — count unchanged). The raw count is
inflated by transitive listing. The findings decompose into:

**(a) Root advisories — 5 GHSAs against 2 vulnerable packages:**

| Root advisory | Vulnerable package (installed) | Affected range | Patched | Advisory link |
|---|---|---|---|---|
| GHSA-2xp8-p559-r942 (CVE-2026-141400) | `css-what@6.2.2` | `>=2.0.0, <8.1.0` | `8.1.0` | <https://github.com/advisories/GHSA-2xp8-p559-r942> |
| GHSA-9j36-46c5-8qff (CVE-2026-141399) | `css-what@6.2.2` | `>=3.0.0, <8.1.0` | `8.1.0` | <https://github.com/advisories/GHSA-9j36-46c5-8qff> |
| GHSA-4x64-245j-54h4 (CVE-2026-141401) | `css-what@6.2.2` | `>=3.0.0, <8.1.0` (raw-name form: `3.3.0–8.0.0`) | `8.1.0` | <https://github.com/advisories/GHSA-4x64-245j-54h4> |
| GHSA-c6wh-w8c3-cv3g (CVE-2026-144291) | `glob@7.2.3` | `<=14.0.5` | `14.0.6` (no patch on 7.x) | <https://github.com/advisories/GHSA-c6wh-w8c3-cv3g> |
| GHSA-hp5p-9wvv-f553 (no CVE yet) | `glob@14.0.6` (our scoped override pin) | `>=14.0.6, <14.0.8` and `>=15.0.0, <15.0.1` | `14.0.8`, `15.0.1` | <https://github.com/isaacs/node-glob/security/advisories/GHSA-hp5p-9wvv-f553> |

**(b) Transitively flagged packages** — not vulnerable themselves;
`npm audit` lists them because their declared ranges resolve to the
vulnerable versions above:

- `css-select@5.2.2` — flags the css-what trio via its `css-what@^6`
  dependency (patched only in `css-select@7.0.0`, which adopts
  `css-what@8.1.0`). Reached via `react-native-svg@15.16.0`.
- `react-native-svg@15.16.0`, `lucide-react-native@1.90.0` — flag the
  `css-select`→`css-what` chain (production bundle scope).
- ~21 jest-toolchain packages (`jest`, `jest-expo`, `babel-jest`,
  `@jest/*`, `ts-jest`, `jest-watch-typeahead`,
  `@testing-library/react-native`, `expo-router`, …) — flag the
  `glob`/`test-exclude`/`babel-plugin-istanbul` coverage chain
  (dev-only scope).

`npm audit`'s suggested remediations are all **semver-major
downgrades** (jest 30→25, jest-expo 58→37, ts-jest →29.1.2,
expo-router →5.1.11) that would break the pinned Expo SDK 58
toolchain — none are applicable.

**Note on GHSA-hp5p-9wvv-f553:** published 2026-12-06, severity **Low**
— as of this review it is **not yet indexed in the npm audit feed**
(the audit count remains 27 and does not flag our `glob@14.0.6`
override). It was surfaced by manual review; analysis below.

**Dev vs production scope:** ~23 of 27 findings exist only in the
jest/coverage toolchain and never ship in the Metro bundle or run in
the API process. The 4 findings on the `react-native-svg` chain ship
in the bundle but currently have **no known reachable attack path in
the current implementation** (evidence in the css-what entry below).
This is not a claim of zero risk — see the residual-risk statements
and reassessment triggers in each entry.

**Mitigation status:** all applicable non-breaking mitigations are
already in place (parent-scoped `overrides` for `glob`/`minimatch`
where the parent's API survives the new major). Remaining exposure:

- `glob@7.2.3` (GHSA-c6wh): cannot be overridden to ≥9 through
  `test-exclude@6` — glob **9.0** dropped the callback API
  (`promisify(require('glob'))` breaks), and glob 10 additionally
  removed the default function export entirely; no patched 7.x exists.
- `glob@14.0.6` (GHSA-hp5p): a patch release exists (`14.0.8`) —
  fixable by bumping the existing scoped override pin; deferred to a
  dedicated dependency change, see follow-ups.
- `css-what`/`css-select`: `react-native-svg@15.16.x` still declares
  `css-select@^5` — no compatible fix today without an unsupported
  major override of a native-rendering dependency.

**Reevaluation conditions:** every Expo SDK or jest-expo major bump,
Phase 10 dependency audit, any feature that would feed externally
supplied SVG/CSS to `react-native-svg`, and any coverage/test run
moved to a path containing comma-brace sets (e.g. `a{7,8}`).

---

**GHSA-c6wh-w8c3-cv3g** (moderate, CVE-2026-144291) — `glob@7.2.3`,
reachable only through `test-exclude@6` ← `babel-plugin-istanbul@6` ←
`@jest/transform@29` ← `babel-jest@29` ← `@react-native/jest-preset`
(coverage collection in jest-expo, dev-time only).
<https://github.com/advisories/GHSA-c6wh-w8c3-cv3g>

**Precise exploitation conditions:** the advisory requires (1) glob
being invoked with `ignore` patterns that are absolute paths, and
(2) the `cwd`/`root` containing brace characters `{`/`}` — under those
conditions the ignore rule is silently skipped and files are listed
that should have been excluded. In this repository neither condition
is met: source paths contain no braces, and `test-exclude` is fed
relative exclusion globs from our own jest config — both inputs are
developer-controlled, never user input.

**Why it cannot be removed today:** `test-exclude@6` calls
`promisify(require('glob'))`. glob **9.0** replaced the callback API
with promises and glob **10.0** removed the default function export
(named exports only), so no glob 7→14 override is possible without
breaking the coverage toolchain; and no patched glob 7.x exists. The
chain is owned by `@react-native/jest-preset@0.88`, pinned through
`jest-expo ~58`.

**Residual risk:** a future coverage run executed inside a directory
whose path contains braces could silently widen the set of scanned
files — a correctness issue, not a data-exposure issue in this
project. Accept until `jest-expo`/`@react-native/jest-preset` ships on
a newer major.

---

**GHSA-hp5p-9wvv-f553** (low, no CVE yet) — **our scoped `glob@14.0.6`
override IS inside the affected range** (`>=14.0.6, <14.0.8`). This is
an incomplete fix for GHSA-c6wh-w8c3-cv3g: glob's bundled build
(`index.min.js`, the `"."` export used by both `import` and `require`)
was compiled against `minimatch@11.0.5`, which still drops an absolute
`ignore` pattern when the `root`/`cwd` contains a comma-brace set
**and** `windowsPathsNoEscape` (or `allowWindowsEscape: false`) is set.
Patched in `14.0.8`/`15.0.1`.
<https://github.com/isaacs/node-glob/security/advisories/GHSA-hp5p-9wvv-f553>

**Call-site audit of our glob@14.0.6 parents** (all dev-time only —
none ship in the Metro bundle or API process):

| Call site | `windowsPathsNoEscape` | `ignore` passed? | Can trigger the defect? |
|---|---|---|---|
| `@jest/reporters` (`build/index.js:443`) — coverage-threshold glob expansion | `true` | **no** | No — without an `ignore` option there is no exclusion to drop |
| `jest-config` (`build/index.js:1880`) — `projects` option expansion | `true` | **no** | No — same reasoning |
| `jest-runtime` (`build/index.js:72`) — "did you mean" module-path helper | `true` | **no** | No — same reasoning |
| `test-exclude` (coverage exclusion) | not set | yes (relative globs) | No — and it resolves `glob@7.2.3`, outside this advisory's range |

Additionally the defect requires the project path itself to contain a
comma-brace set (`a{7,8}`-style); our paths contain no braces at all.

**Exposure:** none in the current implementation — the vulnerable
mechanism (a *dropped absolute ignore* under `windowsPathsNoEscape`)
has no `ignore` option to drop at the three call sites that enable the
mode, and the one caller that passes `ignore` neither sets the mode
nor resolves the affected glob version. Worst case would remain a
dev-only correctness issue (over-inclusive file list in coverage or
project resolution), never user-input-driven.

**Mitigations available (not applied — pending owner approval):**
bumping the existing scoped override pin `glob 14.0.6 → 14.0.8` fully
remediates this advisory at patch level (registered in
`docs/follow-ups.md`). Alternatively wait for the jest parents to ship
ranges resolving to ≥14.0.8. Documented, no urgency given the exposure
analysis above.

**Residual risk / reevaluation:** re-check whenever coverage or test
tooling runs from a path containing braces, and before any future
caller passes both `ignore` and `windowsPathsNoEscape` to glob.

---

**GHSA-2xp8-p559-r942, GHSA-9j36-46c5-8qff, GHSA-4x64-245j-54h4**
(all moderate) — three distinct advisories against `css-what@6.2.2`
(CSS selector parser), reached via `react-native-svg@15.16.0 →
css-select@5.2.2`:

| Advisory | Mechanism | Affected range | Patched | CVE |
|---|---|---|---|---|
| [GHSA-2xp8-p559-r942](https://github.com/advisories/GHSA-2xp8-p559-r942) | `parse()` — deeply nested selectors overflow the call stack (RangeError DoS) | `>=2.0.0, <8.1.0` | `8.1.0` | CVE-2026-141400 |
| [GHSA-9j36-46c5-8qff](https://github.com/advisories/GHSA-9j36-46c5-8qff) | `stringify()` — serializing nested selector ASTs overflows the stack, even when `parse()` succeeded | `>=3.0.0, <8.1.0` | `8.1.0` | CVE-2026-141399 |
| [GHSA-4x64-245j-54h4](https://github.com/advisories/GHSA-4x64-245j-54h4) | raw CSS structural delimiters accepted/re-emitted — scope-escape / CSS injection in consumers that emit untrusted selectors | `>=3.0.0, <8.1.0` (raw-name form `3.3.0–8.0.0`) | `8.1.0` | CVE-2026-141401 |

(The empty `6.2.0` package is the sole exception inside those ranges;
our installed `6.2.2` is affected.) `css-select@5.2.2` is flagged
transitively — it is not itself vulnerable; `css-select@7.0.0` clears
the finding by adopting `css-what@8.1.0`. However
`react-native-svg@15.16.x` declares `css-select@^5.1.0`, so **no
compatible fix exists today** — bumping would require an unsupported
major override of a native-rendering dependency.

- **Bundle inclusion:** `react-native-svg` re-exports `SvgCss` /
  `SvgWithCss` / `WithLocalSvg` from its main entry
  (`ReactNativeSVG.js → deprecated → css/css.js`), so `css-select` and
  `css-what` are statically reachable and ship in the Android bundle.
- **No known reachable attack path in the current implementation.**
  Evidence: all three advisories require attacker-controlled CSS
  input (nested/malformed selectors, or selectors emitted into a
  stylesheet). RecipMe never parses external CSS: lucide icons are
  static component trees (`Path`/`G` elements — no `css` prop, no
  `SvgCss`, no `<Style>` usage anywhere in `src/`), the app renders no
  user-supplied SVG/CSS, and no API endpoint or import path feeds text
  to `parse()`/`stringify()`. Verified by source inspection of the
  `src/` tree — there is no call site feeding external input to the
  parser.
- **Accepted residual risk:** the vulnerable code is bundled but has
  no live entry point — DoS (stack exhaustion) or selector injection
  would need a call site we do not expose. Risk becomes real only if
  a future feature feeds externally supplied SVG/CSS to
  `react-native-svg`'s CSS machinery.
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
