import { Schema, model, type HydratedDocument, type InferSchemaType } from 'mongoose';

/**
 * Per-owner custom-category counter (Phase 5.1a, design §3.2a point 4).
 * Create transactions increment it INSIDE the transaction and reject
 * when the post-increment value exceeds the limit — abortion rolls the
 * increment back, so the count can never drift. Concurrent creates
 * write-conflict on this single document, which is exactly the
 * serialization the 24-limit needs; counting category rows inside the
 * transaction instead would be write-skewed.
 */
const categoryCounterSchema = new Schema({
  _id: { type: Schema.Types.ObjectId, required: true },
  count: { type: Number, required: true, default: 0 },
});

export type CategoryCounterDocument = HydratedDocument<
  InferSchemaType<typeof categoryCounterSchema>
>;
export const CategoryCounter = model('CategoryCounter', categoryCounterSchema);
