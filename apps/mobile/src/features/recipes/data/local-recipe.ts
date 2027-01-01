import type { ImageSourcePropType } from 'react-native';
import { File, Paths } from 'expo-file-system';
import {
  RECIPE_DIFFICULTIES,
  MEASUREMENT_UNITS,
  type RecipeDifficulty,
} from '@recipe-manager/shared';
import {
  type CategoryId,
  type DemoRecipe,
  type RecipeIngredient,
  type RecipeStep,
} from './demo-recipes';
import { isIngredientId } from './ingredients';

/**
 * User-authored local recipes — the provisional, offline-only counterpart
 * of the bundled demo dataset. Persisted through `local-recipe-store`;
 * a Phase 4 store will honor the same `RecipeStore` contract against the
 * authenticated API.
 *
 * Photo references are RELATIVE paths inside the app-owned document
 * directory (`recipe-photos/<file>.jpg`), never picker temporaries — the
 * app sandbox survives updates, and relative names keep stored records
 * independent of absolute path changes.
 */

/** Local ids are namespaced — they can never collide with demo slugs. */
export const LOCAL_RECIPE_ID_PREFIX = 'local-';

/** App-owned directory (relative to the document dir) for recipe photos. */
export const RECIPE_PHOTOS_DIR = 'recipe-photos';

export const MAX_RECIPE_PHOTOS = 3;

/** Upper bound for prep/cook minutes — shared with the form's validation. */
export const RECIPE_MAX_MINUTES = 24 * 60;

export interface LocalRecipePhoto {
  /** Stable photo id within the recipe. */
  id: string;
  /** File name under RECIPE_PHOTOS_DIR (relative reference). */
  fileName: string;
}

export interface LocalRecipe {
  /** `local-<uuid>` — guaranteed unique vs demo slugs. */
  id: string;
  title: string;
  description?: string;
  categoryId: CategoryId;
  prepMinutes: number;
  cookMinutes?: number;
  minutes: number;
  difficulty: RecipeDifficulty;
  servings: number;
  /** Ordered gallery — the array order is the carousel order. */
  photos: LocalRecipePhoto[];
  /** Photo used for lists/cards; defaults to the first photo. */
  coverPhotoId?: string;
  ingredients: RecipeIngredient[];
  steps: RecipeStep[];
  /** Local recipes carry no demo tags; kept for Recipe shape parity. */
  tags: readonly string[];
  /**
   * Store-managed local revision — bumped by the local store on EVERY
   * persisted save (Phase 4D migration compare-and-delete fence);
   * persisted records always carry `>= 1`. On the wire INTO `save()` it
   * is the caller's edit fence: the draft propagates the `localRev`
   * captured at editor open (`0` for a legacy record — the explicit
   * "edit at base 0" marker, never a persisted value); absent means
   * create. `localRev ?? 0` normalization makes absent read as 0.
   */
  localRev?: number;
  /**
   * Migration review flag (Phase 4D.5, §7.5): set when the migration's
   * compare-and-delete found this record EDITED past its snapshot —
   * the local copy was kept deliberately ("tenías una edición más
   * reciente — se conservó la copia local"). Never auto-cleared; the
   * user resolves the duplicate copies explicitly.
   */
  migrationReview?: true;
  createdAt: string;
  updatedAt: string;
}

/**
 * Photo subdoc of a synced recipe — resolved remote asset. `url` is the
 * verified provider URL (CDN); `publicId`/`provider` are server-derived
 * and informational on-device.
 */
export interface RemoteRecipePhoto {
  id: string;
  url: string;
  publicId?: string;
  provider?: 'cloudinary' | 'local';
  width?: number;
  height?: number;
  bytes?: number;
}

/**
 * Server-owned recipe record as cached on-device (Phase 4C). `id` is the
 * server ObjectId — `clientId` is the immutable idempotency key the
 * first create used. `rev` is the ONLY concurrency token (fenced
 * writes); `updatedAt` is display/sort data, never a fence.
 */
export interface SyncedRecipe {
  /** Server ObjectId (24-hex) — never `local-` prefixed. */
  id: string;
  /** `local-<uuid>` | `mr-<uuid>` — immutable create-intent key. */
  clientId: string;
  /** Server-managed fencing token. */
  rev: number;
  title: string;
  description?: string;
  categoryId: CategoryId;
  prepMinutes: number;
  cookMinutes?: number;
  minutes: number;
  difficulty: RecipeDifficulty;
  servings: number;
  photos: RemoteRecipePhoto[];
  coverPhotoId?: string;
  ingredients: RecipeIngredient[];
  steps: RecipeStep[];
  favorite: boolean;
  tags: readonly string[];
  source?: { type: string; url?: string };
  /** A write's outcome is unresolved — the record is write-blocked (§6.1/§10). */
  pendingSync?: boolean;
  /** Server state diverged from a local intent — surfaced, never auto-merged. */
  conflicted?: boolean;
  createdAt: string;
  updatedAt: string;
}

/** User-authored records regardless of which store owns them. */
export type OwnedRecipe = LocalRecipe | SyncedRecipe;

export type Recipe = DemoRecipe | OwnedRecipe;

export function isLocalRecipe(recipe: Recipe): recipe is LocalRecipe {
  return recipe.id.startsWith(LOCAL_RECIPE_ID_PREFIX);
}

/** Synced records carry `rev` + `clientId` — field presence, not id shape. */
export function isSyncedRecipe(recipe: Recipe): recipe is SyncedRecipe {
  return (
    typeof (recipe as SyncedRecipe).rev === 'number' &&
    typeof (recipe as SyncedRecipe).clientId === 'string'
  );
}

/** Editable records = every user-owned recipe (local or synced); demo is read-only. */
export function isOwnedRecipe(recipe: Recipe): recipe is OwnedRecipe {
  return isLocalRecipe(recipe) || isSyncedRecipe(recipe);
}

/** Photo file names owned by a record — synced photos are remote URLs, not files. */
export function localPhotoFileNames(recipe: OwnedRecipe): string[] {
  return isLocalRecipe(recipe) ? recipe.photos.map((p) => p.fileName) : [];
}

/** Absolute file URI for a stored photo file name. */
export function photoFileUri(fileName: string): string {
  return new File(Paths.document, RECIPE_PHOTOS_DIR, fileName).uri;
}

/** Cover image for lists/cards: bundled asset, remote URL or stored cover photo. */
export function recipeCoverSource(recipe: Recipe): ImageSourcePropType | undefined {
  if (isSyncedRecipe(recipe)) {
    const cover = recipe.photos.find((p) => p.id === recipe.coverPhotoId) ?? recipe.photos[0];
    return cover ? { uri: cover.url } : undefined;
  }
  if (isLocalRecipe(recipe)) {
    const cover = recipe.photos.find((p) => p.id === recipe.coverPhotoId) ?? recipe.photos[0];
    return cover ? { uri: photoFileUri(cover.fileName) } : undefined;
  }
  return recipe.image;
}

/** All photos for the detail hero: bundled asset, remote gallery or the local gallery. */
export function recipePhotoSources(recipe: Recipe): ImageSourcePropType[] {
  if (isSyncedRecipe(recipe)) {
    return recipe.photos.map((p) => ({ uri: p.url }));
  }
  if (isLocalRecipe(recipe)) {
    return recipe.photos.map((p) => ({ uri: photoFileUri(p.fileName) }));
  }
  return [recipe.image];
}

// ─── Stored-record validation ────────────────────────────────────────────
// Structural validation for records coming back from AsyncStorage: a
// corrupt write or a hand-edited file must never reach the UI.

const UNITS = new Set<string>(MEASUREMENT_UNITS);
const DIFFICULTIES = new Set<string>(RECIPE_DIFFICULTIES);
/**
 * Phase 5.1b validation relaxation (design §3.4): categoryId is no
 * longer validated by SEED-ENUM MEMBERSHIP but by the wire FORMAT of
 * the widened shared contract — a non-empty string of at most 64
 * characters, mirroring `categoryStableIdSchema`. Semantic validity
 * (the id resolves to a seed or a live owned custom) is enforced
 * server-side at the write boundary; the local fail-closed culture is
 * preserved at exactly that boundary, never at render/cache-read —
 * a custom id minted on another device must survive local validation
 * so the whole-collection parse does not wedge.
 */
export function isValidCategoryIdFormat(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length >= 1 && value.length <= 64;
}

/** Serving bounds — identical to the editor's (see lib/quantity). */
const MIN_STORED_SERVINGS = 1;
const MAX_STORED_SERVINGS = 12;

/** Only file names this app itself produces are accepted. */
const STORED_PHOTO_FILE_NAME =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.jpg$/i;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isPositiveInt(value: unknown, max: number): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= max;
}

function isValidIsoDate(value: unknown): value is string {
  // Canonical ISO only — exactly what Date#toISOString() writes.
  // Date.parse alone is too permissive ('March 3, 2020' parses fine).
  return (
    typeof value === 'string' &&
    !Number.isNaN(Date.parse(value)) &&
    new Date(value).toISOString() === value
  );
}

function hasUniqueIds(items: { id: string }[]): boolean {
  return new Set(items.map((item) => item.id)).size === items.length;
}

function isValidIngredient(value: unknown): value is RecipeIngredient {
  if (!isRecord(value) || typeof value.id !== 'string' || value.id === '') return false;
  // ingredientId must be absent or a VALID catalog ref — an unknown id
  // can never tag along with a custom name.
  if (
    value.ingredientId != null &&
    (typeof value.ingredientId !== 'string' || !isIngredientId(value.ingredientId))
  ) {
    return false;
  }
  const hasCatalogRef = typeof value.ingredientId === 'string';
  const hasCustomName = typeof value.customName === 'string' && value.customName.trim() !== '';
  // Exactly one of catalog ref / custom name.
  if (hasCatalogRef === hasCustomName) return false;
  if (value.toTaste != null && typeof value.toTaste !== 'boolean') return false;
  // Present fields must carry valid types even when unused — a toTaste
  // ingredient with quantity:'2' or an unknown unit is still corrupt.
  if (
    value.quantity != null &&
    (typeof value.quantity !== 'number' || !Number.isFinite(value.quantity) || value.quantity <= 0)
  ) {
    return false;
  }
  if (value.unit != null && (typeof value.unit !== 'string' || !UNITS.has(value.unit))) {
    return false;
  }
  const hasQuantity = value.quantity != null;
  const hasUnit = value.unit != null;
  const toTaste = value.toTaste === true;
  // quantity+unit XOR toTaste.
  if (toTaste && (hasQuantity || hasUnit)) return false;
  if (!toTaste && !(hasQuantity && hasUnit)) return false;
  if (value.note != null && typeof value.note !== 'string') return false;
  return true;
}

function isValidStep(value: unknown): value is RecipeStep {
  return (
    isRecord(value) &&
    typeof value.id === 'string' &&
    value.id !== '' &&
    typeof value.text === 'string' &&
    value.text.trim() !== '' &&
    (value.heading == null || typeof value.heading === 'string')
  );
}

function isValidPhoto(value: unknown): value is LocalRecipePhoto {
  return (
    isRecord(value) &&
    typeof value.id === 'string' &&
    value.id !== '' &&
    typeof value.fileName === 'string' &&
    STORED_PHOTO_FILE_NAME.test(value.fileName)
  );
}

/**
 * Diagnostic twin of validateStoredRecipe — returns a short label for
 * the first failing rule (e.g. 'ingredients[3].unit'), or null when the
 * record is valid. Used to make rejections diagnosable on-device.
 */
export function explainStoredRecipe(value: unknown): string | null {
  if (validateStoredRecipe(value) !== null) return null;
  if (!isRecord(value)) return 'not-object';
  if (typeof value.id !== 'string' || !value.id.startsWith(LOCAL_RECIPE_ID_PREFIX)) return 'id';
  if (!Array.isArray(value.ingredients)) return 'ingredients';
  for (let i = 0; i < value.ingredients.length; i++) {
    if (!isValidIngredient(value.ingredients[i])) return `ingredients[${i}]`;
  }
  if (!hasUniqueIds(value.ingredients as RecipeIngredient[])) return 'ingredients.ids';
  if (!Array.isArray(value.steps)) return 'steps';
  for (let i = 0; i < value.steps.length; i++) {
    if (!isValidStep(value.steps[i])) return `steps[${i}]`;
  }
  if (!Array.isArray(value.photos)) return 'photos';
  for (let i = 0; i < value.photos.length; i++) {
    if (!isValidPhoto(value.photos[i])) return `photos[${i}]`;
  }
  if (!isValidIsoDate(value.createdAt)) return 'createdAt';
  if (!isValidIsoDate(value.updatedAt)) return 'updatedAt';
  return 'fields';
}

/** Returns the record when valid, null when it should be discarded. */
export function validateStoredRecipe(value: unknown): LocalRecipe | null {
  if (!isRecord(value)) return null;
  if (
    typeof value.id !== 'string' ||
    !value.id.startsWith(LOCAL_RECIPE_ID_PREFIX) ||
    typeof value.title !== 'string' ||
    value.title.trim() === '' ||
    (value.description != null && typeof value.description !== 'string') ||
    typeof value.categoryId !== 'string' ||
    !isValidCategoryIdFormat(value.categoryId) ||
    !isPositiveInt(value.prepMinutes, RECIPE_MAX_MINUTES) ||
    (value.cookMinutes != null && !isPositiveInt(value.cookMinutes, RECIPE_MAX_MINUTES)) ||
    typeof value.minutes !== 'number' ||
    !Number.isFinite(value.minutes) ||
    // Stored totals must be consistent with their parts.
    value.minutes !== value.prepMinutes + ((value.cookMinutes as number | undefined) ?? 0) ||
    typeof value.difficulty !== 'string' ||
    !DIFFICULTIES.has(value.difficulty) ||
    !isPositiveInt(value.servings, MAX_STORED_SERVINGS) ||
    (value.servings as number) < MIN_STORED_SERVINGS ||
    !Array.isArray(value.photos) ||
    value.photos.length > MAX_RECIPE_PHOTOS ||
    !value.photos.every(isValidPhoto) ||
    !hasUniqueIds(value.photos as LocalRecipePhoto[]) ||
    !Array.isArray(value.tags) ||
    !value.tags.every((tag) => typeof tag === 'string') ||
    !Array.isArray(value.ingredients) ||
    value.ingredients.length === 0 ||
    !value.ingredients.every(isValidIngredient) ||
    !hasUniqueIds(value.ingredients as RecipeIngredient[]) ||
    !Array.isArray(value.steps) ||
    value.steps.length === 0 ||
    !value.steps.every(isValidStep) ||
    !hasUniqueIds(value.steps as RecipeStep[]) ||
    (value.localRev != null &&
      (typeof value.localRev !== 'number' ||
        !Number.isInteger(value.localRev) ||
        // 0 is the explicit legacy-edit base on wire candidates —
        // persisted records always carry >= 1 (the store rewrites it),
        // and a stored 0 reads identically to absent under `?? 0`.
        value.localRev < 0)) ||
    (value.migrationReview != null && value.migrationReview !== true) ||
    !isValidIsoDate(value.createdAt) ||
    !isValidIsoDate(value.updatedAt)
  ) {
    return null;
  }
  const coverPhotoId = value.coverPhotoId;
  if (
    coverPhotoId != null &&
    (typeof coverPhotoId !== 'string' ||
      !(value.photos as LocalRecipePhoto[]).some((p) => p.id === coverPhotoId))
  ) {
    return null;
  }
  return value as unknown as LocalRecipe;
}

// ─── Synced-record validation (remote cache) ─────────────────────────────
// Same fail-closed discipline as local records: a corrupt or foreign cache
// entry must never reach the collection.

const SERVER_ID = /^[0-9a-f]{24}$/i;
const CLIENT_ID = /^(local|mr)-[A-Za-z0-9_-]{1,64}$/;
const PHOTO_PROVIDERS = new Set(['cloudinary', 'local']);

function isValidRemotePhoto(value: unknown): value is RemoteRecipePhoto {
  return (
    isRecord(value) &&
    typeof value.id === 'string' &&
    value.id !== '' &&
    typeof value.url === 'string' &&
    /^https?:\/\//.test(value.url) &&
    (value.publicId == null || typeof value.publicId === 'string') &&
    (value.provider == null || PHOTO_PROVIDERS.has(value.provider as string)) &&
    (value.width == null || isPositiveInt(value.width, 100_000)) &&
    (value.height == null || isPositiveInt(value.height, 100_000)) &&
    (value.bytes == null || isPositiveInt(value.bytes, 1e9))
  );
}

/** Returns the record when valid, null when it should be discarded. */
export function validateSyncedRecipe(value: unknown): SyncedRecipe | null {
  if (!isRecord(value)) return null;
  if (
    typeof value.id !== 'string' ||
    !SERVER_ID.test(value.id) ||
    typeof value.clientId !== 'string' ||
    !CLIENT_ID.test(value.clientId) ||
    typeof value.rev !== 'number' ||
    !Number.isInteger(value.rev) ||
    value.rev < 1 ||
    typeof value.title !== 'string' ||
    value.title.trim() === '' ||
    (value.description != null && typeof value.description !== 'string') ||
    typeof value.categoryId !== 'string' ||
    !isValidCategoryIdFormat(value.categoryId) ||
    !isPositiveInt(value.prepMinutes, RECIPE_MAX_MINUTES) ||
    (value.cookMinutes != null && !isPositiveInt(value.cookMinutes, RECIPE_MAX_MINUTES)) ||
    typeof value.minutes !== 'number' ||
    !Number.isFinite(value.minutes) ||
    value.minutes !== value.prepMinutes + ((value.cookMinutes as number | undefined) ?? 0) ||
    typeof value.difficulty !== 'string' ||
    !DIFFICULTIES.has(value.difficulty) ||
    !isPositiveInt(value.servings, MAX_STORED_SERVINGS) ||
    (value.servings as number) < MIN_STORED_SERVINGS ||
    typeof value.favorite !== 'boolean' ||
    !Array.isArray(value.photos) ||
    value.photos.length > MAX_RECIPE_PHOTOS ||
    !value.photos.every(isValidRemotePhoto) ||
    !hasUniqueIds(value.photos as RemoteRecipePhoto[]) ||
    !Array.isArray(value.tags) ||
    !value.tags.every((tag) => typeof tag === 'string') ||
    !Array.isArray(value.ingredients) ||
    value.ingredients.length === 0 ||
    !value.ingredients.every(isValidIngredient) ||
    !hasUniqueIds(value.ingredients as RecipeIngredient[]) ||
    !Array.isArray(value.steps) ||
    value.steps.length === 0 ||
    !value.steps.every(isValidStep) ||
    !hasUniqueIds(value.steps as RecipeStep[]) ||
    (value.source != null &&
      (!isRecord(value.source) ||
        typeof value.source.type !== 'string' ||
        (value.source.url != null && typeof value.source.url !== 'string'))) ||
    (value.pendingSync != null && value.pendingSync !== true) ||
    (value.conflicted != null && value.conflicted !== true) ||
    !isValidIsoDate(value.createdAt) ||
    !isValidIsoDate(value.updatedAt)
  ) {
    return null;
  }
  const coverPhotoId = value.coverPhotoId;
  if (
    coverPhotoId != null &&
    (typeof coverPhotoId !== 'string' ||
      !(value.photos as RemoteRecipePhoto[]).some((p) => p.id === coverPhotoId))
  ) {
    return null;
  }
  return value as unknown as SyncedRecipe;
}
