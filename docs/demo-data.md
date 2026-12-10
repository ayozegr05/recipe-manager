# Demo recipe data (Phase 2C)

The recipe collection shown by the app is **demonstration data**, not
production content. This document explains where it lives, why it is
shaped the way it is, and how it gets replaced.

## What exists

- `apps/mobile/src/features/recipes/data/demo-recipes.ts` — a
  deterministic, in-repo dataset of 10 recipes (`DEMO_RECIPES`) with
  stable slug ids, titles, descriptions, category ids, prep/cook/total
  minutes, difficulty, base servings, ingredient entries, ordered
  preparation steps, bundled image references and searchable tags.
  Difficulty and measurement units reuse the shared contracts from
  `@recipe-manager/shared` (`RecipeDifficulty`, `MeasurementUnit`).
- `apps/mobile/src/features/recipes/data/ingredients.ts` — a small
  curated ingredient catalog (`INGREDIENT_CATALOG`): stable canonical
  ids, i18n label keys, aliases (for future matching) and an `hasImage`
  flag. Recipe entries reference catalog ids or carry a free-form
  `customName` when no catalog entry fits.
- `apps/mobile/src/features/recipes/data/ingredient-assets.ts` — the
  bundled ingredient photo registry (`INGREDIENT_IMAGES`): static
  imports so Metro resolves every asset at bundle time. Catalog ids
  without a photo render a generic fallback in the UI.
- `apps/mobile/assets/demo/recipes/` + `apps/mobile/assets/demo/ingredients/` —
  bundled photographs plus a `CREDITS.json` in each folder (id → Commons
  file title, image URL, author, license + license link, modifications).
  All images come from Wikimedia Commons under free licenses
  (CC BY / CC BY-SA / CC0 / public domain), fetched once at development
  time — **no third-party image URLs are requested at runtime**.
- `apps/mobile/src/features/recipes/lib/filter.ts` — pure search/filter
  helpers (accent-insensitive normalization, `filterRecipes`,
  `countByCategory`). No React, no I/O.
- `apps/mobile/src/features/recipes/lib/quantity.ts` — pure serving
  scaling + locale-aware formatting helpers (`clampServings`,
  `scaleQuantity`, `displayQuantity`, `formatQuantity`). Scaling always
  computes from the recipe's base quantity, never from rounded display
  values.
- `apps/mobile/src/features/recipes/lib/useCookingSession.ts` — the
  in-memory cooking-session hook for the detail screen (servings,
  prepared ingredients, done steps). Session state resets per recipe
  and is never persisted.
- `apps/mobile/src/features/recipes/lib/FavoritesProvider.tsx` — shared
  favorite state persisted under the clearly-namespaced AsyncStorage key
  `@recipme/demo-favorites`. This is demo data only and is kept separate
  from any future authenticated user data.

## Design intent

- **Fixtures stay out of UI components.** Screens consume
  `DEMO_RECIPES` and the pure helpers; when the API-backed collection
  lands (Phase 4/5) only the data module and its consumers change —
  `RecipeCard`, `RecipeGrid` and `CategoryChips` keep working.
- **No repository abstraction yet.** A heavyweight data layer for ten
  static items would be premature; the seam is the `DemoRecipe` type and
  the `features/recipes/data` module boundary.
- **Category filtering uses stable ids** (`mains`, `tapas`,
  `soups-salads`, `desserts`); display labels are localized through
  `CATEGORY_LABEL_KEYS` → i18n. Never index by translated text.
- **Content language ≠ UI language.** Recipe titles, descriptions,
  notes and steps are written in Spanish and stay fixed when the
  interface language changes; curated catalog ingredient labels are the
  only recipe-facing strings localized via i18n.
- **Quantities live in entries, not in prose.** Instructions refer to
  ingredients by name only, so serving scaling can never desync the
  text. Non-numeric quantities use the `toTaste` flag rendered as the
  localized "to taste"/"al gusto".
- **Search is synchronous and un-debounced** — matching is
  accent-insensitive (`NFD` + diacritic strip) over titles and tags.
  The dataset is small; debounce/premature optimization is deferred.
- **Cooking-session state is ephemeral by design** — checklists live in
  memory for the current recipe only (documented Phase 2C scope); real
  persistence belongs to the Phase 4 domain.

## Placeholders that are intentionally non-functional

- The collection's **social-import card** announces the feature; the
  actual import flow lands in a later phase. It performs no action.
- The **central Add tab** renders an explicit "coming soon" placeholder.

## License & provenance rules

- Only bundled assets ship; each `CREDITS.json` is the provenance
  record — keep it updated if an image is added or replaced.
- Do not reuse proprietary app assets, and do not introduce runtime
  image URLs from uncontrolled third parties.

## Replacement path (later phases)

1. Swap `demo-recipes.ts` reads for API calls behind the same
   `DemoRecipe`-shaped contract (or its production evolution).
2. Keep `filterRecipes` semantics for parity with server-side search,
   or retire it in favor of API queries.
3. Migrate `@recipme/demo-favorites` into the authenticated favorites
   model — the key is namespaced so demo state never collides.
