import type { RecipeDifficulty } from '@recipe-manager/shared';
import type { CategoryId, RecipeIngredient, RecipeStep } from '../data/demo-recipes';
import { isIngredientId } from '../data/ingredients';
import {
  MAX_RECIPE_PHOTOS,
  RECIPE_MAX_MINUTES,
  isSyncedRecipe,
  photoFileUri,
  type LocalRecipe,
  type LocalRecipePhoto,
  type OwnedRecipe,
  type RemoteRecipePhoto,
  type SyncedRecipe,
} from '../data/local-recipe';
import { MIN_SERVINGS, MAX_SERVINGS } from './quantity';
import { mutableWireFields } from './sync-client';

/**
 * Recipe draft — the in-memory, editable shape of the three-step form.
 * Numeric fields stay as TEXT here: the form renders exactly what the
 * user typed and `draftToRecipe` parses once, keeping stored values
 * numeric (never formatted strings).
 */

export interface DraftPhoto {
  /** Stable id — also used as cover reference. */
  id: string;
  /** File name under recipe-photos/ once persisted — local-file photos. */
  fileName?: string;
  /**
   * Server-managed photo of a synced record (4B lifecycle) — the FULL
   * remote reference, preserved verbatim through the draft. Remote
   * entries are read-only in the editor until the 4B upload pipeline
   * is wired into the form.
   */
  remote?: RemoteRecipePhoto;
  /** True while the file exists only in the editing session's staging. */
  isNew: boolean;
}

/** Image source for a draft photo — remote URL or local file URI. */
export function draftPhotoSource(photo: DraftPhoto): { uri: string } | undefined {
  if (photo.remote != null) return { uri: photo.remote.url };
  return photo.fileName != null ? { uri: photoFileUri(photo.fileName) } : undefined;
}

export interface RecipeDraft {
  /** Editing target — undefined while creating. */
  sourceRecipeId?: string;
  /**
   * Edit fence captured when the editor OPENED on an existing local
   * record (Phase 4D): `localRev` freezes the record's store revision
   * at that moment (`?? 0` for pre-localRev legacy records — `0` is an
   * explicit base, still an edit, never a create). `undefined` marks a
   * genuinely new recipe — create-vs-edit is decided by `editBase`
   * PRESENCE, never by a truthy `localRev`. Synced records fence with
   * the server `rev` instead — they carry no `editBase`.
   */
  editBase?: { recordId: string; localRev: number };
  title: string;
  description: string;
  categoryId: CategoryId | null;
  servings: string;
  prepMinutes: string;
  /** Empty means "no cooking". */
  cookMinutes: string;
  difficulty: RecipeDifficulty | null;
  photos: DraftPhoto[];
  /** Photo id flagged as cover; defaults to photos[0]. */
  coverPhotoId: string | null;
  ingredients: RecipeIngredient[];
  steps: RecipeStep[];
}

export function emptyDraft(): RecipeDraft {
  return {
    title: '',
    description: '',
    categoryId: null,
    servings: '4',
    prepMinutes: '',
    cookMinutes: '',
    difficulty: null,
    photos: [],
    coverPhotoId: null,
    ingredients: [],
    steps: [],
  };
}

/**
 * Canonical mutable-content comparison (Phase 4F.2, P1.3): two records
 * carry the same user-facing text exactly when their canonical wire
 * fields match — the SAME set `mutableWireFields` PATCHes. Photos and
 * rev are deliberately excluded: an echo of our own photo op differs
 * only in those, and must rebase silently; any difference here means
 * an EXTERNAL edit happened and the rebase is vetoed (never a silent
 * overwrite of someone else's changes).
 */
export function sameMutableContent(a: OwnedRecipe, b: OwnedRecipe): boolean {
  return JSON.stringify(mutableWireFields(a)) === JSON.stringify(mutableWireFields(b));
}

/** Deep-enough copy: editing must never mutate the stored recipe. */
export function draftFromRecipe(recipe: OwnedRecipe): RecipeDraft {
  return {
    sourceRecipeId: recipe.id,
    // The guest-store fence freezes the record's CURRENT localRev —
    // a legacy record without the field opens at base 0. Synced
    // records carry no localRev: their fence is `rev`.
    editBase: isSyncedRecipe(recipe)
      ? undefined
      : { recordId: recipe.id, localRev: recipe.localRev ?? 0 },
    title: recipe.title,
    description: recipe.description ?? '',
    categoryId: recipe.categoryId,
    servings: String(recipe.servings),
    prepMinutes: String(recipe.prepMinutes),
    cookMinutes: recipe.cookMinutes != null ? String(recipe.cookMinutes) : '',
    difficulty: recipe.difficulty,
    photos: isSyncedRecipe(recipe)
      ? recipe.photos.map((p) => ({ id: p.id, remote: p, isNew: false }))
      : recipe.photos.map((p) => ({ id: p.id, fileName: p.fileName, isNew: false })),
    coverPhotoId: recipe.coverPhotoId ?? recipe.photos[0]?.id ?? null,
    ingredients: recipe.ingredients.map((i) => ({ ...i })),
    steps: recipe.steps.map((s) => ({ ...s })),
  };
}

// ─── Validation ──────────────────────────────────────────────────────────
// Error values are i18n KEYS under recipeEditor.errors — the form renders
// them localized next to the offending field.

export interface DraftErrors {
  title?: string;
  category?: string;
  servings?: string;
  prepMinutes?: string;
  cookMinutes?: string;
  difficulty?: string;
  ingredients?: string;
  steps?: string;
  photos?: string;
}

function parseInteger(raw: string): number | undefined {
  if (!/^\d+$/.test(raw.trim())) return undefined;
  const value = Number.parseInt(raw.trim(), 10);
  return Number.isFinite(value) ? value : undefined;
}

/** Ingredient field-combination contract — registered as a follow-up. */
export function validateIngredientEntry(entry: RecipeIngredient): string | undefined {
  const hasCatalog = entry.ingredientId != null && isIngredientId(entry.ingredientId);
  const hasCustom = entry.customName != null && entry.customName.trim() !== '';
  if (hasCatalog === hasCustom) return 'ingredientNameInvalid';
  const toTaste = entry.toTaste === true;
  if (toTaste && (entry.quantity != null || entry.unit != null)) return 'ingredientQuantityInvalid';
  if (!toTaste) {
    if (entry.quantity == null || entry.unit == null) return 'ingredientQuantityInvalid';
    if (!Number.isFinite(entry.quantity) || entry.quantity <= 0) return 'ingredientQuantityInvalid';
  }
  return undefined;
}

export function validateDraft(
  draft: RecipeDraft,
  opts?: {
    /**
     * Catalog oracle (Phase 5.1b, audit correction): whether a category
     * id currently resolves in the owner's catalog. When supplied, a
     * non-null id the catalog cannot resolve is invalid-on-edit — the
     * picker already shows it as an unselected placeholder, so saving
     * it would persist a reference the user cannot even see. Blocking
     * the save forces the explicit choice; the draft itself is NEVER
     * mutated or silently re-categorized.
     */
    isCategoryResolvable?: (id: CategoryId) => boolean;
  },
): DraftErrors {
  const errors: DraftErrors = {};
  if (draft.title.trim() === '') errors.title = 'titleRequired';
  if (draft.categoryId == null) {
    errors.category = 'categoryRequired';
  } else if (opts?.isCategoryResolvable != null && !opts.isCategoryResolvable(draft.categoryId)) {
    errors.category = 'categoryUnresolved';
  }
  if (draft.difficulty == null) errors.difficulty = 'difficultyRequired';

  const servings = parseInteger(draft.servings);
  if (servings == null || servings < MIN_SERVINGS || servings > MAX_SERVINGS) {
    errors.servings = 'servingsInvalid';
  }

  const prep = parseInteger(draft.prepMinutes);
  if (prep == null || prep <= 0 || prep > RECIPE_MAX_MINUTES) errors.prepMinutes = 'prepInvalid';

  const cookRaw = draft.cookMinutes.trim();
  if (cookRaw !== '') {
    const cook = parseInteger(cookRaw);
    if (cook == null || cook <= 0 || cook > RECIPE_MAX_MINUTES) errors.cookMinutes = 'cookInvalid';
  }

  if (draft.photos.length > MAX_RECIPE_PHOTOS) errors.photos = 'photosLimit';
  if (draft.ingredients.length === 0) {
    errors.ingredients = 'ingredientsRequired';
  } else if (draft.ingredients.some((i) => validateIngredientEntry(i) != null)) {
    errors.ingredients = 'ingredientEntryInvalid';
  }
  if (draft.steps.length === 0) {
    errors.steps = 'stepsRequired';
  } else if (draft.steps.some((s) => s.text.trim() === '')) {
    errors.steps = 'stepEmpty';
  }
  return errors;
}

export function isDraftValid(errors: DraftErrors): boolean {
  return Object.keys(errors).length === 0;
}

function isNewDraftDirty(draft: RecipeDraft): boolean {
  return (
    draft.title.trim() !== '' ||
    draft.description.trim() !== '' ||
    draft.categoryId != null ||
    draft.difficulty != null ||
    draft.prepMinutes.trim() !== '' ||
    draft.cookMinutes.trim() !== '' ||
    draft.photos.length > 0 ||
    draft.ingredients.length > 0 ||
    draft.steps.length > 0 ||
    draft.servings !== '4'
  );
}

/** Field-level equality — used to decide the unsaved-changes prompt. */
export function draftsEqual(a: RecipeDraft, b: RecipeDraft): boolean {
  return (
    JSON.stringify({ ...a, sourceRecipeId: undefined, editBase: undefined }) ===
    JSON.stringify({ ...b, sourceRecipeId: undefined, editBase: undefined })
  );
}

/** Is the draft abandoning unsaved work? */
export function isDraftDirty(draft: RecipeDraft, source?: OwnedRecipe): boolean {
  if (source != null) return !draftsEqual(draft, draftFromRecipe(source));
  return isNewDraftDirty(draft);
}

/** Serialize the draft into a persistable recipe (validated separately). */
export function draftToRecipe(
  draft: RecipeDraft,
  existing?: OwnedRecipe,
): Omit<LocalRecipe, 'createdAt' | 'updatedAt'> {
  const servings = parseInteger(draft.servings) ?? MIN_SERVINGS;
  const prepMinutes = parseInteger(draft.prepMinutes) ?? 0;
  const cookMinutes = draft.cookMinutes.trim() === '' ? undefined : parseInteger(draft.cookMinutes);
  // Local-file photos only — remote references are carried by
  // draftToSyncedRecipe, never folded into the local shape.
  const photos: LocalRecipePhoto[] = draft.photos
    .filter((p) => p.fileName != null)
    .map((p) => ({ id: p.id, fileName: p.fileName! }));
  const coverPhotoId =
    draft.coverPhotoId != null && photos.some((p) => p.id === draft.coverPhotoId)
      ? draft.coverPhotoId
      : photos[0]?.id;
  return {
    id: existing?.id ?? draft.sourceRecipeId ?? '',
    // The editor's base rides the wire record: `localRev` present →
    // the store treats the save as an EDIT fenced at that revision;
    // absent (no `editBase`) → create. A legacy base of 0 is carried
    // verbatim — presence, not truthiness, decides (Phase 4D §7.4).
    localRev: draft.editBase?.localRev,
    title: draft.title.trim(),
    description: draft.description.trim() === '' ? undefined : draft.description.trim(),
    categoryId: draft.categoryId as CategoryId,
    prepMinutes,
    cookMinutes,
    minutes: prepMinutes + (cookMinutes ?? 0),
    difficulty: draft.difficulty as RecipeDifficulty,
    servings,
    photos,
    coverPhotoId,
    ingredients: draft.ingredients.map((i) => ({ ...i, customName: i.customName?.trim() })),
    steps: draft.steps.map((s) => ({ ...s, text: s.text.trim() })),
    tags: [],
  };
}

/**
 * Serialize a draft editing a SYNCED record (Phase 4C). The returned
 * record keeps the server `id`, the immutable `clientId`, and —
 * critically — the `rev` captured by this editing snapshot: the store
 * fences the PATCH with exactly this rev, so a record that moved
 * server-side mid-edit conflicts instead of silently overwriting.
 * Server-managed fields (remote `photos`, `favorite`, `source`, sync
 * flags) are preserved verbatim — the 4B photo lifecycle owns them.
 */
export function draftToSyncedRecipe(draft: RecipeDraft, source: SyncedRecipe): SyncedRecipe {
  const body = draftToRecipe(draft, source);
  // Remote photo references survive verbatim — the PATCH carries only
  // mutable fields, so no draft-side edit may drop or fabricate them.
  const photos = draft.photos.filter((p) => p.remote != null).map((p) => p.remote!);
  const coverPhotoId =
    draft.coverPhotoId != null && photos.some((p) => p.id === draft.coverPhotoId)
      ? draft.coverPhotoId
      : source.coverPhotoId;
  return {
    ...body,
    id: source.id,
    clientId: source.clientId,
    rev: source.rev,
    photos,
    ...(coverPhotoId != null ? { coverPhotoId } : {}),
    favorite: source.favorite,
    tags: [...source.tags],
    ...(source.source != null ? { source: source.source } : {}),
    ...(source.pendingSync === true ? { pendingSync: true } : {}),
    ...(source.conflicted === true ? { conflicted: true } : {}),
    createdAt: source.createdAt,
    updatedAt: source.updatedAt,
  } as SyncedRecipe;
}
