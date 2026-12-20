import { Schema, model, type HydratedDocument, type InferSchemaType } from 'mongoose';

/**
 * recipe_events — the commit-ordered, per-owner change feed (Phase 4A).
 * One entry per committed recipe write, inserted inside the same
 * transaction as the write and the counter increment: an event exists
 * iff its recipe state committed. `kind:'deleted'` is the tombstone
 * delivery — a pull learns the id is gone even though the recipe no
 * longer serves GETs.
 *
 * Retention: TTL on `at` (90 days). A client whose `since` is older
 * than the retained window gets SYNC_WINDOW_EXPIRED and falls back to
 * the watermark-first full protocol — never silently partial.
 */
const recipeEventSchema = new Schema(
  {
    ownerId: { type: Schema.Types.ObjectId, required: true },
    seq: { type: Number, required: true },
    recipeId: { type: Schema.Types.ObjectId, required: true },
    kind: {
      type: String,
      required: true,
      enum: ['created', 'updated', 'deleted', 'restored'],
    },
    rev: { type: Number, required: true },
    at: { type: Date, required: true },
  },
  { timestamps: false },
);

recipeEventSchema.index({ ownerId: 1, seq: 1 }, { unique: true });
recipeEventSchema.index({ at: 1 }, { expireAfterSeconds: 90 * 24 * 60 * 60 });

export type RecipeEventKind = 'created' | 'updated' | 'deleted' | 'restored';
export type RecipeEventDocument = HydratedDocument<InferSchemaType<typeof recipeEventSchema>>;
export const RecipeEvent = model('RecipeEvent', recipeEventSchema, 'recipe_events');
