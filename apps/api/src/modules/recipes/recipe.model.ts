import { Schema, model, type HydratedDocument, type InferSchemaType } from 'mongoose';
import {
  MEASUREMENT_UNITS,
  RECIPE_DIFFICULTIES,
  RECIPE_PHOTO_PROVIDERS,
  RECIPE_SOURCE_TYPES,
  type Recipe as SharedRecipe,
} from '@recipe-manager/shared';

/**
 * Recipe document (Phase 4A, design §3.1). `ownerId` is present on
 * EVERY query — a foreign id must be indistinguishable from a missing
 * one (404, no existence leak).
 *
 * Concurrency: `rev` is the only fencing token, incremented inside
 * the commit transaction by the service. `changeSeq` (sparse, unique
 * per owner) records the feed position of the last committed write —
 * set inside the same tx, never by the client. `pendingUploads` holds
 * the 4B photo-generation grants: internal bookkeeping that must never
 * move rev/updatedAt/changeSeq or emit a feed event.
 */
const ingredientSubSchema = new Schema(
  {
    id: { type: String, required: true },
    ingredientId: { type: String },
    customName: { type: String },
    quantity: { type: Number },
    unit: { type: String, enum: MEASUREMENT_UNITS },
    toTaste: { type: Boolean },
    note: { type: String },
  },
  { _id: false },
);

const stepSubSchema = new Schema(
  {
    id: { type: String, required: true },
    heading: { type: String },
    text: { type: String, required: true },
  },
  { _id: false },
);

const photoSubSchema = new Schema(
  {
    id: { type: String, required: true },
    url: { type: String, required: true },
    publicId: { type: String, required: true },
    provider: { type: String, required: true, enum: RECIPE_PHOTO_PROVIDERS },
    width: { type: Number },
    height: { type: Number },
    bytes: { type: Number },
  },
  { _id: false },
);

const pendingUploadSubSchema = new Schema(
  {
    photoId: { type: String, required: true },
    generation: { type: String, required: true },
    publicId: { type: String, required: true },
    status: { type: String, required: true, enum: ['pending', 'retired'] },
    at: { type: Date, required: true },
  },
  { _id: false },
);

const sourceSubSchema = new Schema(
  {
    type: { type: String, required: true, enum: RECIPE_SOURCE_TYPES, default: 'manual' },
    url: { type: String },
  },
  { _id: false },
);

const recipeSchema = new Schema(
  {
    ownerId: { type: Schema.Types.ObjectId, required: true },
    clientId: { type: String, required: true },
    title: { type: String, required: true, trim: true, minlength: 1, maxlength: 200 },
    description: { type: String, maxlength: 2000 },
    // Widened in Phase 5.1a — any seed stableId or a live custom owned
    // by the recipe owner; semantic validity is enforced by the service
    // inside the commit transaction, not by schema enum.
    categoryId: { type: String, required: true },
    prepMinutes: { type: Number, required: true, min: 1, max: 1440 },
    cookMinutes: { type: Number, min: 1, max: 1440 },
    minutes: { type: Number, required: true, min: 1 },
    difficulty: { type: String, required: true, enum: RECIPE_DIFFICULTIES },
    servings: { type: Number, required: true, min: 1, max: 12 },
    ingredients: { type: [ingredientSubSchema], required: true },
    steps: { type: [stepSubSchema], required: true },
    photos: { type: [photoSubSchema], default: [] },
    coverPhotoId: { type: String },
    pendingUploads: { type: [pendingUploadSubSchema], default: [] },
    favorite: { type: Boolean, default: false },
    tags: { type: [String], default: [] },
    source: { type: sourceSubSchema, default: () => ({ type: 'manual' }) },
    /**
     * Server-recomputed SHA-256 of the canonicalized ORIGINAL create
     * intent — the immutable replay identity of this document. Later
     * PATCHes never touch it, so replaying a dispatched CREATE after
     * edits still recognizes the same operation instead of conflicting
     * (client-provided hashes are never trusted).
     */
    createHash: { type: String, required: true },
    rev: { type: Number, required: true, default: 1 },
    changeSeq: { type: Number },
    deletedAt: { type: Date, default: null },
  },
  {
    timestamps: true,
    toJSON: {
      transform: (_doc, ret: Record<string, unknown>) => {
        delete ret.createHash;
        delete ret.changeSeq;
        delete ret.pendingUploads;
        delete ret.__v;
        return ret;
      },
    },
  },
);

recipeSchema.index({ ownerId: 1, updatedAt: -1, _id: -1 });
recipeSchema.index({ ownerId: 1, clientId: 1 }, { unique: true });
recipeSchema.index({ ownerId: 1, favorite: 1, updatedAt: -1, _id: -1 });
// Unique per committed write; partial so explicitly-null (unset) changeSeq
// fields don't collide — sparse alone only skips MISSING fields, and
// mongoose materializes absent numbers as null.
recipeSchema.index(
  { ownerId: 1, changeSeq: 1 },
  { unique: true, partialFilterExpression: { changeSeq: { $type: 'number' } } },
);
recipeSchema.index({ ownerId: 1, deletedAt: 1 });
recipeSchema.index({ ownerId: 1, title: 'text', description: 'text' });

export type RecipeDocument = HydratedDocument<InferSchemaType<typeof recipeSchema>>;
export const Recipe = model('Recipe', recipeSchema, 'recipes');

/** Safe public serialization — the only shape allowed off the server. */
export function toPublicRecipe(recipe: RecipeDocument): SharedRecipe {
  return {
    id: recipe._id.toString(),
    clientId: recipe.clientId,
    title: recipe.title,
    ...(recipe.description ? { description: recipe.description } : {}),
    categoryId: recipe.categoryId as SharedRecipe['categoryId'],
    prepMinutes: recipe.prepMinutes,
    ...(recipe.cookMinutes != null ? { cookMinutes: recipe.cookMinutes } : {}),
    minutes: recipe.minutes,
    difficulty: recipe.difficulty as SharedRecipe['difficulty'],
    servings: recipe.servings,
    ingredients: recipe.ingredients.map((i) => ({
      id: i.id,
      ...(i.ingredientId != null ? { ingredientId: i.ingredientId } : {}),
      ...(i.customName != null ? { customName: i.customName } : {}),
      ...(i.quantity != null ? { quantity: i.quantity } : {}),
      ...(i.unit != null ? { unit: i.unit } : {}),
      ...(i.toTaste === true ? { toTaste: true as const } : {}),
      ...(i.note != null ? { note: i.note } : {}),
    })),
    steps: recipe.steps.map((s) => ({
      id: s.id,
      ...(s.heading != null ? { heading: s.heading } : {}),
      text: s.text,
    })),
    photos: recipe.photos.map((p) => ({
      id: p.id,
      url: p.url,
      publicId: p.publicId,
      provider: p.provider as SharedRecipe['photos'][number]['provider'],
      ...(p.width != null ? { width: p.width } : {}),
      ...(p.height != null ? { height: p.height } : {}),
      ...(p.bytes != null ? { bytes: p.bytes } : {}),
    })),
    ...(recipe.coverPhotoId ? { coverPhotoId: recipe.coverPhotoId } : {}),
    favorite: recipe.favorite,
    tags: [...recipe.tags],
    source: {
      type: recipe.source.type as SharedRecipe['source']['type'],
      ...(recipe.source.url ? { url: recipe.source.url } : {}),
    },
    rev: recipe.rev,
    createdAt: recipe.createdAt.toISOString(),
    updatedAt: recipe.updatedAt.toISOString(),
  };
}
