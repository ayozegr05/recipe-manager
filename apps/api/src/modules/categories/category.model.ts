import { Schema, model, type HydratedDocument, type InferSchemaType } from 'mongoose';
import type { Category as SharedCategory } from '@recipe-manager/shared';

/**
 * Category document (Phase 5.1a, design §3.1). `stableId` is the
 * immutable value recipes reference — globally unique. `ownerId` null
 * marks the four global seeds (universal, immutable); every other row
 * is a per-owner custom.
 *
 * `writeEpoch` is the write-skew materialization counter (design
 * §3.2a): every write that CREATES, CHANGES or REINTRODUCES a recipe
 * reference to this category increments it inside its commit
 * transaction, so a concurrent delete/rename of the category
 * write-conflicts on this document — the validation read alone would
 * not serialize anything under snapshot isolation.
 */
const categorySchema = new Schema(
  {
    stableId: { type: String, required: true },
    ownerId: { type: Schema.Types.ObjectId, default: null },
    name: { type: String, required: true },
    nameNormalized: { type: String, required: true },
    writeEpoch: { type: Number, required: true, default: 0 },
    deletedAt: { type: Date, default: null },
  },
  { timestamps: true },
);

// stableId is the global reference key — unique forever, seeds included.
categorySchema.index({ stableId: 1 }, { unique: true });
// Per-owner normalized uniqueness among LIVE customs — the partial
// filter keeps seeds (ownerId null) outside this index entirely.
categorySchema.index(
  { ownerId: 1, nameNormalized: 1 },
  {
    unique: true,
    partialFilterExpression: { ownerId: { $type: 'objectId' }, deletedAt: null },
  },
);
categorySchema.index({ ownerId: 1 });

export type CategoryDocument = HydratedDocument<InferSchemaType<typeof categorySchema>>;
export const Category = model('Category', categorySchema);

/** The only shape allowed to leave the API (design §3.2). */
export function toPublicCategory(doc: CategoryDocument): SharedCategory {
  return {
    stableId: doc.stableId,
    ownerId: doc.ownerId ? String(doc.ownerId) : null,
    name: doc.name,
    createdAt: doc.createdAt.toISOString(),
    updatedAt: doc.updatedAt.toISOString(),
  };
}
