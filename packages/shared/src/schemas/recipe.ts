import { z } from 'zod';
import {
  measurementUnitSchema,
  recipeDifficultySchema,
  recipePhotoProviderSchema,
  recipeSourceTypeSchema,
} from '../constants/enums';

/**
 * Recipe contracts (Phase 4A). Canonical wire names follow the
 * implemented mobile model (`title`, `categoryId`, `prepMinutes`,
 * `customName`, `photos`, `coverPhotoId`, `favorite`, `rev`,
 * `clientId`) — the API is the only producer of response shapes and
 * never trusts client-supplied server-managed fields.
 *
 * Fencing: `rev` is the ONLY concurrency token (server-managed int,
 * +1 per committed write). `updatedAt` is display/sort data, never a
 * fence. `baseRev` on mutating requests = "the rev I observed".
 */

const subDocIdSchema = z.string().trim().min(1).max(64);

/** Mongo ObjectId hex — used for route params and response ids. */
export const recipeIdSchema = z.string().regex(/^[0-9a-f]{24}$/i);

/**
 * Idempotency key minted by the client: `local-<uuid>` for migrated
 * local recipes, `mr-<uuid>` for new remote recipes. Immutable —
 * replay compares CONTENT, never recreates a tombstoned clientId.
 */
export const recipeClientIdSchema = z
  .string()
  .regex(/^(local|mr)-[A-Za-z0-9_-]{1,64}$/, 'Malformed clientId');

/** SHA-256 hex of the canonicalized record — the client asserts its intent, the server recomputes for replay comparison. */
export const recipeContentHashSchema = z
  .string()
  .regex(/^[0-9a-f]{64}$/, 'contentHash must be a SHA-256 hex digest');

/**
 * Ingredient entry — the mobile model's XOR rules, expressed as one
 * superRefine: catalog ref XOR custom name; quantity+unit XOR toTaste.
 * `ingredientId` is an opaque catalog ref — the recipe never depends
 * on the catalog (Phase 5 owns the catalog itself).
 */
export const recipeIngredientSchema = z
  .object({
    id: subDocIdSchema,
    ingredientId: z.string().trim().min(1).max(128).optional(),
    customName: z.string().trim().min(1).max(200).optional(),
    quantity: z.number().positive().finite().optional(),
    unit: measurementUnitSchema.optional(),
    toTaste: z.literal(true).optional(),
    note: z.string().trim().max(500).optional(),
  })
  .strict()
  .superRefine((v, ctx) => {
    const hasCatalogRef = v.ingredientId !== undefined;
    const hasCustomName = v.customName !== undefined;
    if (hasCatalogRef === hasCustomName) {
      ctx.addIssue({
        code: 'custom',
        message: 'Exactly one of ingredientId or customName is required',
      });
    }
    const hasQuantity = v.quantity !== undefined;
    const hasUnit = v.unit !== undefined;
    if (v.toTaste === true) {
      if (hasQuantity || hasUnit) {
        ctx.addIssue({ code: 'custom', message: 'toTaste excludes quantity and unit' });
      }
    } else if (!(hasQuantity && hasUnit)) {
      ctx.addIssue({ code: 'custom', message: 'quantity and unit are required together' });
    }
  });
export type RecipeIngredientInput = z.infer<typeof recipeIngredientSchema>;

export const recipeStepSchema = z
  .object({
    id: subDocIdSchema,
    heading: z.string().trim().min(1).max(120).optional(),
    text: z.string().trim().min(1).max(4000),
  })
  .strict();
export type RecipeStepInput = z.infer<typeof recipeStepSchema>;

/**
 * Photo subdoc — response shape only. `url`/`publicId` are DERIVED from
 * verified provider metadata (4B); they are never accepted on writes.
 */
export const recipePhotoSchema = z.object({
  id: subDocIdSchema,
  url: z.string().url(),
  publicId: z.string().min(1),
  provider: recipePhotoProviderSchema,
  width: z.number().int().positive().optional(),
  height: z.number().int().positive().optional(),
  bytes: z.number().int().positive().optional(),
});
export type RecipePhoto = z.infer<typeof recipePhotoSchema>;

export const recipeSourceSchema = z
  .object({
    type: recipeSourceTypeSchema,
    url: z.string().url().max(2048).optional(),
  })
  .strict();
export type RecipeSource = z.infer<typeof recipeSourceSchema>;

const MAX_MINUTES = 24 * 60;
const MAX_TOTAL_MINUTES = 2 * MAX_MINUTES;
const MAX_INGREDIENTS = 100;
const MAX_STEPS = 100;
const MAX_TAGS = 32;

const mutableFields = {
  title: z.string().trim().min(1).max(200),
  // Canonical form for an "empty" description is ABSENT — "" and
  // whitespace-only normalize to undefined before hashing,
  // persistence and serialization, so all three agree (audit P2).
  description: z.preprocess(
    (v) => (typeof v === 'string' && v.trim() === '' ? undefined : v),
    z.string().trim().max(2000).optional(),
  ),
  // Widened in Phase 5.1a from the seed enum to a reference-validated
  // string — seeds or owner-custom stableIds; semantic validity is
  // enforced server-side inside the commit transaction (design §3.1).
  categoryId: z.string().trim().min(1).max(64),
  prepMinutes: z.number().int().min(1).max(MAX_MINUTES),
  cookMinutes: z.number().int().min(1).max(MAX_MINUTES).optional(),
  minutes: z.number().int().min(1).max(MAX_TOTAL_MINUTES),
  difficulty: recipeDifficultySchema,
  servings: z.number().int().min(1).max(12),
  ingredients: z.array(recipeIngredientSchema).min(1).max(MAX_INGREDIENTS),
  steps: z.array(recipeStepSchema).min(1).max(MAX_STEPS),
  favorite: z.boolean().default(false),
  tags: z.array(z.string().trim().min(1).max(64)).max(MAX_TAGS).default([]),
  source: recipeSourceSchema.optional(),
};

interface RecipeContentFields {
  prepMinutes: number;
  cookMinutes?: number | undefined;
  minutes: number;
  ingredients: { id: string }[];
  steps: { id: string }[];
}

/** Shared record-level rules: total minutes consistency + unique sub-doc ids. */
function refineRecipeContent(v: RecipeContentFields, ctx: z.RefinementCtx): void {
  if (v.minutes !== v.prepMinutes + (v.cookMinutes ?? 0)) {
    ctx.addIssue({
      code: 'custom',
      path: ['minutes'],
      message: 'minutes must equal prepMinutes + cookMinutes',
    });
  }
  for (const [field, items] of [
    ['ingredients', v.ingredients],
    ['steps', v.steps],
  ] as const) {
    if (new Set(items.map((i) => i.id)).size !== items.length) {
      ctx.addIssue({ code: 'custom', path: [field], message: `${field} ids must be unique` });
    }
  }
}

/**
 * POST /recipes — the user-authored record minus server-managed fields,
 * plus the `clientId` idempotency key and the client's asserted
 * `contentHash`. `.strict()` rejects `rev`, `updatedAt`, `ownerId`,
 * `_id`, `deletedAt`, `changeSeq`, `photos`, `coverPhotoId` — those are
 * server-managed (photos arrive only via the 4B bound endpoints).
 */
export const createRecipeRequestSchema = z
  .object({
    ...mutableFields,
    clientId: recipeClientIdSchema,
    contentHash: recipeContentHashSchema,
  })
  .strict()
  .superRefine(refineRecipeContent);
export type CreateRecipeRequest = z.infer<typeof createRecipeRequestSchema>;

/**
 * PATCH /recipes/:id — fenced update. `clientId` is immutable and not
 * part of the payload; `baseRev` is required.
 */
export const updateRecipeRequestSchema = z
  .object({
    ...mutableFields,
    baseRev: z.number().int().min(1),
  })
  .strict()
  .superRefine(refineRecipeContent);
export type UpdateRecipeRequest = z.infer<typeof updateRecipeRequestSchema>;

/** POST /recipes/:id/restore — explicit, versioned resurrection. */
export const restoreRecipeRequestSchema = z.object({ baseRev: z.number().int().min(1) }).strict();
export type RestoreRecipeRequest = z.infer<typeof restoreRecipeRequestSchema>;

/** DELETE /recipes/:id — fenced soft delete. */
export const deleteRecipeRequestSchema = z.object({ baseRev: z.number().int().min(1) }).strict();
export type DeleteRecipeRequest = z.infer<typeof deleteRecipeRequestSchema>;

/** Public recipe record — the only shape that may leave the API. */
export const recipeSchema = z.object({
  id: recipeIdSchema,
  clientId: z.string().min(1),
  title: z.string(),
  description: z.string().optional(),
  // Widened in Phase 5.1a — may carry a custom stableId (see above).
  categoryId: z.string().min(1).max(64),
  prepMinutes: z.number().int(),
  cookMinutes: z.number().int().optional(),
  minutes: z.number().int(),
  difficulty: recipeDifficultySchema,
  servings: z.number().int(),
  ingredients: z.array(recipeIngredientSchema),
  steps: z.array(recipeStepSchema),
  photos: z.array(recipePhotoSchema),
  coverPhotoId: z.string().optional(),
  favorite: z.boolean(),
  tags: z.array(z.string()),
  source: recipeSourceSchema,
  rev: z.number().int().positive(),
  createdAt: z.iso.datetime({ offset: true }),
  updatedAt: z.iso.datetime({ offset: true }),
});
export type Recipe = z.infer<typeof recipeSchema>;

export const recipeListResponseSchema = z.object({
  items: z.array(recipeSchema),
  nextCursor: z.string().optional(),
});
export type RecipeListResponse = z.infer<typeof recipeListResponseSchema>;

/** GET /recipes/changes — incremental feed page (seq-ordered, tombstones included). */
export const recipeChangesResponseSchema = z.object({
  items: z.array(recipeSchema),
  deleted: z.array(recipeIdSchema),
  nextSince: z.number().int().min(0),
});
export type RecipeChangesResponse = z.infer<typeof recipeChangesResponseSchema>;

/** GET /recipes/sync-head — committed watermark captured BEFORE the initial scan. */
export const recipeSyncHeadResponseSchema = z.object({
  seq: z.number().int().min(0),
});
export type RecipeSyncHeadResponse = z.infer<typeof recipeSyncHeadResponseSchema>;
