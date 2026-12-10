# Demo recipe data (Phase 2B)

The recipe collection shown by the app is **demonstration data**, not
production content. This document explains where it lives, why it is
shaped the way it is, and how it gets replaced.

## What exists

- `apps/mobile/src/features/recipes/data/demo-recipes.ts` — a
  deterministic, in-repo dataset of 10 recipes (`DEMO_RECIPES`) with
  stable slug ids, titles, category ids, prep minutes, bundled image
  references and searchable tags.
- `apps/mobile/assets/demo/recipes/` — the bundled photographs plus
  `CREDITS.json` (id → Commons file title, image URL, author, license +
  license link, modifications made). All images come
  from Wikimedia Commons under free licenses (CC BY / CC BY-SA / CC0),
  fetched once at development time — **no third-party image URLs are
  requested at runtime**.
- `apps/mobile/src/features/recipes/lib/filter.ts` — pure search/filter
  helpers (accent-insensitive normalization, `filterRecipes`,
  `countByCategory`). No React, no I/O.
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
- **Search is synchronous and un-debounced** — matching is
  accent-insensitive (`NFD` + diacritic strip) over titles and tags.
  The dataset is small; debounce/premature optimization is deferred.

## Placeholders that are intentionally non-functional

- The collection's **social-import card** announces the feature; the
  actual import flow lands in a later phase. It performs no action.
- The **central Add tab** and **recipe detail** routes render explicit
  "coming soon" placeholders.

## License & provenance rules

- Only bundled assets ship; `CREDITS.json` is the provenance record —
  keep it updated if an image is added or replaced.
- Do not reuse proprietary app assets, and do not introduce runtime
  image URLs from uncontrolled third parties.

## Replacement path (later phases)

1. Swap `demo-recipes.ts` reads for API calls behind the same
   `DemoRecipe`-shaped contract (or its production evolution).
2. Keep `filterRecipes` semantics for parity with server-side search,
   or retire it in favor of API queries.
3. Migrate `@recipme/demo-favorites` into the authenticated favorites
   model — the key is namespaced so demo state never collides.
