import { z } from 'zod';

/**
 * Category contracts (Phase 5.1a, design §3.1/§3.2). `stableId` is the
 * immutable value recipes reference — seeds keep the four legacy ids
 * verbatim (`mains`, `tapas`, `soups-salads`, `desserts`); customs are
 * server-minted UUIDs. `ownerId` is null for global seeds — a category
 * is either universal-and-immutable or owned-and-editable, never both.
 */
export const categoryStableIdSchema = z.string().trim().min(1).max(64);

export const categoryNameSchema = z
  .string()
  .trim()
  .min(1)
  .max(40)
  .refine((v) => v.replace(/\s+/g, '').length > 0, { message: 'name must not be whitespace-only' });

export const createCategoryRequestSchema = z
  .object({
    name: categoryNameSchema,
  })
  .strict();
export type CreateCategoryRequest = z.infer<typeof createCategoryRequestSchema>;

export const updateCategoryRequestSchema = z
  .object({
    name: categoryNameSchema,
  })
  .strict();
export type UpdateCategoryRequest = z.infer<typeof updateCategoryRequestSchema>;

/** Public category record — the only shape that may leave the API. */
export const categorySchema = z.object({
  stableId: categoryStableIdSchema,
  ownerId: z.string().nullable(),
  name: z.string(),
  createdAt: z.iso.datetime({ offset: true }),
  updatedAt: z.iso.datetime({ offset: true }),
});
export type Category = z.infer<typeof categorySchema>;

/** GET /categories — seeds + the caller's customs in one round-trip. */
export const categoryListResponseSchema = z.object({
  items: z.array(categorySchema),
});
export type CategoryListResponse = z.infer<typeof categoryListResponseSchema>;

/** DELETE /categories/:stableId — atomic reassign+delete acknowledgement. */
export const deleteCategoryResponseSchema = z.object({
  reassigned: z.number().int().min(0),
});
export type DeleteCategoryResponse = z.infer<typeof deleteCategoryResponseSchema>;
