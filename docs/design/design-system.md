# RecipMe Design System — Phase 2A

Foundations for the app's visual identity: natural, editorial, warm
Mediterranean cookbook aesthetic. Components consume **semantic tokens** —
no raw hex values or arbitrary spacing in feature code.

## Tokens (`src/design-system/tokens/`)

### Colors

Semantic roles per theme (`ColorScheme`): `background`, `surface`,
`surfaceSecondary`, `primary`, `onPrimary`, `accent`, `onAccent`, `text`,
`textSecondary`, `error`, `onError`, `border`, `borderStrong`, `scrim`.

Accessibility adjustments to the approved palette (verified by
`tokens-test.ts` against WCAG AA):

| Token | Approved | Shipped | Reason |
|---|---|---|---|
| light `textSecondary` | `#6B7568` | `#66705F` | 4.41:1 → 4.76:1 on background (AA text) |
| `error` / `onError` | — | `#9C4A3C` / `#FFF` (light), `#E09A8B` / `#171B17` (dark) | palette extension; terracotta fits the editorial direction |
| `borderStrong` | — | `#7E8875` (light), `#6B7A68` (dark) | ≥3:1 interactive-area borders |

**Accent rule:** light `accent` (#C58B60) measures 2.66:1 on background —
below the 3:1 non-text threshold. It is **decorative only** in light mode:
use it as a surface (badge/chip bg) paired with `onAccent` content
(4.74:1, AA), never as text or a functional icon color. Functional
icons/links use `primary` (7.39:1) or `textSecondary`.

### Typography

Inter (UI: body/labels/controls) + Lora (editorial headings). Variants:
`display` (Lora 30), `title` (Lora 22), `heading` (Inter-SemiBold 17),
`body` (Inter 15), `label` (Inter-Medium 14), `caption` (Inter 12).
Fonts are bundled locally via `@expo-google-fonts` (OFL); OS font scaling
stays enabled — `allowFontScaling` is never disabled.

### Spacing / radii / elevation / icons / states

- `spacing`: 4-pt scale `xxs…massive`; `pageGutter` = 16.
- `radii`: cards 16, buttons/inputs 12, chips/badges `pill`.
- `elevation`: `none` / `card` (subtle) / `raised` — restrained by design.
- `iconSizes` 16–32 with `iconStrokeWidth` 2 (Lucide).
- `states`: `pressedOpacity` .82, `disabledOpacity` .45,
  `minTouchTarget` 44.

## Theming (`src/design-system/theme/`)

`ThemeProvider` resolves `light | dark | system` (default `system`,
persisted to AsyncStorage under `@recipme/appearance-preference`),
applies semantic colors, syncs the native root background via
`expo-system-ui`, and maps colors onto the expo-router navigation theme.
`userInterfaceStyle` is `"automatic"` in app.json.

**Startup resilience:** first paint is gated until fonts + preferences
resolve. Font-load failures degrade to system fonts — `FontsProvider`
reports `loaded` and `AppText` only names custom families when they
actually loaded (never requests missing faces). Storage failures
degrade to `system`/`auto`, and preference reads are **time-bounded**
(2 s via `withTimeout`) — a hung `AsyncStorage` read cannot freeze the
gate either.

**Flash limitation:** with Expo Go the OS window may show the system
color briefly before JS runs. A persisted-dark user on a light system
could see a light flash at native boot — fully fixing this needs a
development build (per-user native background is set at build time via
the `expo-system-ui` plugin).

## i18n (`src/i18n/`)

`expo-localization` + `i18n-js` (official Expo guide stack: ~5 KB,
maintained, no `Intl.PluralRules` dependency). Preference
`auto | en | es` persisted under `@recipme/language-preference`; `auto`
re-resolves on app foreground (Android doesn't restart on locale change).

- Catalogs are flat `'a.b.c'` keys nested at load time (i18n-js scopes
  by dots). `es` must satisfy `typeof en` — **missing keys are compile
  errors**; a test additionally asserts runtime parity.
- `%{name}` interpolation, `count` → `{one, other}` pluralization,
  `enableFallback` → English.
- **Never hardcode user-facing strings** — components and screens use
  `useI18n().t(key)`.
- i18next/lingui remain migration options if catalogs grow to need
  namespaces or ICU message format.

## Components (`src/design-system/components/`)

AppText · Button (primary/secondary/ghost/danger, loading, disabled) ·
IconButton (required `accessibilityLabel`, 44 px) · TextInput (label,
error text, `borderStrong`) · SearchInput · Card (static or pressable) ·
Chip (pill, `selected` state) · Badge (accent/neutral/error) · Screen
(safe area + gutter + optional scroll) · Divider · LoadingState ·
EmptyState · ErrorState.

Modal/bottom-sheet: **deferred** — added in the phase that first needs it.

## Accessibility rules

- Text pairs must meet **AA 4.5:1**, interactive borders/icons **3:1** —
  enforced by `tokens-test.ts`, which fails CI on regressions.
- Selection/error/disabled states are never color-only: `selected`,
  `accessibilityState`, visible error text, live regions.
- Every touchable ≥44 px (`states.minTouchTarget`).
- `allowFontScaling` left enabled; check layouts at max font scale on a
  real device before shipping screens.

## Request cancellation pattern

Screens that fetch create an `AbortController` in `useEffect` and abort
it in cleanup (`HomeScreen` demonstrates it). `fetchHealth` accepts
`signal`, **short-circuits already-aborted signals before invoking
fetch**, and applies a per-call timeout that rejects with
`FetchTimeoutError` — deliberately distinct from `AbortError`, so a
timeout surfaces the error state while a lifecycle abort stays silent.
Screens must key off **their own signal** (`controller.signal.aborted`)
to decide whether to ignore a rejection — never the error's `name`.
Pass the controller's signal; never fetch without it. Covered by
regression tests.

## Dev showcase

`src/app/dev/design-system.tsx` — every component + states, theme and
language toggles. Access in development from the Home dev card or via
`exp://<lan-ip>:8081/dev/design-system`.

**Production safety — verified against the exported Android bundle:**
the route's default export is `__DEV__`-guarded, so in production
`__DEV__` folds to `false` and the export becomes a `Redirect` to `/`.
Metro then **dead-code-eliminates the entire showcase component** —
grepping the production `.hbc` bundle finds none of its string literals
(`Pressable card`, `Paella valenciana`, …); only the route path
(`dev/design-system`) and the shared i18n keys remain. The route is
unreachable in practice and ships no showcase code.

## Pending (future screens)

- Broader a11y passes per screen (focus order, screen-reader journeys).
- i18n usage discipline in each new screen + RTL evaluation if needed.
- Modal/bottom-sheet components when required.
