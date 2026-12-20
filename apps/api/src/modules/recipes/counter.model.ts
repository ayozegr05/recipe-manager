import { Schema, model, type HydratedDocument, type InferSchemaType } from 'mongoose';

/**
 * Per-owner change sequence (Phase 4A). `_id` is the owner's user id.
 * The `seq` is allocated with `findOneAndUpdate $inc` INSIDE the recipe
 * commit transaction — visibility of a seq implies visibility of its
 * recipe write + feed event, which is what makes `?since=` pulls
 * unable to skip a late commit (design §3.4).
 */
const counterSchema = new Schema({
  _id: { type: Schema.Types.ObjectId, required: true },
  seq: { type: Number, required: true, default: 0 },
});

export type RecipeSeqCounterDocument = HydratedDocument<InferSchemaType<typeof counterSchema>>;
export const RecipeSeqCounter = model('RecipeSeqCounter', counterSchema, 'recipe_counters');
