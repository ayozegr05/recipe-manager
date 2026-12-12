# Local recipe storage (provisional, Phase 2D)

User-authored recipes are stored **locally and offline only** until the
authenticated API arrives in Phase 4. This document records the contract,
its known limitations and the migration path.

## Layout

- `lib/local-recipe-store.ts` — `RecipeStore` interface +
  `createLocalRecipeStore(AsyncStorage)` implementation.
- `data/local-recipe.ts` — `LocalRecipe` model, `validateStoredRecipe`
  (structural validation for hydrated records) and photo-reference
  helpers.
- `lib/RecipesProvider.tsx` — merges `DEMO_RECIPES` (read-only) with
  local recipes into the single `recipes` collection consumed by the
  list, categories, search, detail and favorites.
- `lib/recipe-photos.ts` — photo pipeline (picker → `expo-image-manipulator`
  → app-owned `documentDirectory/recipe-photos/`). Stored records keep
  only file **names**; absolute URIs are resolved at render time.

## Storage record

- Key: `@recipe-manager/local-recipes/v1`
- Payload: `{ version: 1, recipes: LocalRecipe[] }` — versioned so a
  future format bump can migrate or reject old data.
- Photo files: `documentDirectory/recipe-photos/*.jpg` — longest edge
  ≤1600 px, JPEG quality 0.8, EXIF orientation baked in. Never Base64.

## Guarantees

- **Hydration states** — `empty` (nothing stored), `ready`, `corrupt`
  (payload fails validation), `error` (read failed/timed out). Only
  `empty`/`ready` allow writes: a failed hydration never clobbers
  persisted data.
- **Serialized writes** — saves queue through a promise chain; the file
  always reflects the latest in-memory state, even under rapid
  consecutive writes. `save` is upsert-by-id — no duplicates.
- **Validation both ways** — form data is validated by `validateDraft`;
  records coming back from storage are re-validated by
  `validateStoredRecipe` (ids must carry the `local-` prefix so they can
  never collide with demo slugs).
- **Photo lifecycle** — staged files (`isNew`) are deleted on cancel or
  removal; files referenced by a stored recipe are deleted only after a
  successful save; cleanup is best-effort and never throws into the save
  flow.

## Known limitations

- No sync, no backup, no multi-device — reinstalling wipes data.
- Demo recipes stay read-only by design (`id` lacks the `local-` prefix).
- The `+` menu's *Import from link* and *Import from text* entries are
  explicit placeholders — no scraping or AI extraction in this phase.
- AsyncStorage is unencrypted and capped; the photo directory can grow
  until orphan cleanup runs on save/cancel.

## Migration path (Phase 4)

Swap `createLocalRecipeStore` for an API-backed `RecipeStore`. The
provider contract stays: hydrate → status → `save`. A migration step can
read the versioned payload, upload pending recipes and then flip to the
remote store; `recipes` consumers need no changes.
