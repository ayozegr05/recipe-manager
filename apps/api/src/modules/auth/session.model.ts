import { Schema, model, type HydratedDocument, type InferSchemaType } from 'mongoose';

/**
 * Session = refresh-token family (Phase 3A, per docs/phase-0-analysis.md
 * §3.2 and docs/phase-3-plan.md §5). Each document is one login's token
 * lineage: the current `tokenHash` rotates on every refresh and the
 * displaced hash joins the bounded `previousHashes` history, enabling
 * reuse detection.
 *
 * `expiresAt` carries a TTL index for *cleanup only* — authorization
 * decisions always check the field explicitly (plan §5.2).
 */

export const REVOKED_REASONS = [
  'logout',
  'user_revoked',
  'reuse_detected',
  'user_deleted',
] as const;
export type RevokedReason = (typeof REVOKED_REASONS)[number];

export const PREVIOUS_HASHES_LIMIT = 10;

const previousHashSchema = new Schema(
  {
    hash: { type: String, required: true },
    rotatedAt: { type: Date, required: true },
  },
  { _id: false },
);

const sessionSchema = new Schema(
  {
    userId: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    tokenHash: { type: String, required: true, index: true },
    previousHashes: {
      type: [previousHashSchema],
      default: [],
      validate: {
        validator: (v: unknown[]) => v.length <= PREVIOUS_HASHES_LIMIT,
        message: `previousHashes is bounded to ${PREVIOUS_HASHES_LIMIT} entries`,
      },
    },
    rotatedAt: { type: Date, required: true },
    deviceInfo: { type: String },
    expiresAt: { type: Date, required: true, index: { expireAfterSeconds: 0 } },
    revokedAt: { type: Date, default: null },
    revokedReason: { type: String, enum: REVOKED_REASONS, default: null },
  },
  {
    timestamps: true,
    toJSON: {
      transform: (_doc, ret: Record<string, unknown>) => {
        delete ret.tokenHash;
        delete ret.previousHashes;
        delete ret.__v;
        return ret;
      },
    },
  },
);

export type SessionDocument = HydratedDocument<InferSchemaType<typeof sessionSchema>>;
export const Session = model('Session', sessionSchema);
