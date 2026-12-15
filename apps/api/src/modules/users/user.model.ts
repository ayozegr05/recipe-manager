import { Schema, model, type HydratedDocument, type InferSchemaType } from 'mongoose';
import type { PublicUser } from '@recipe-manager/shared';

/**
 * User document (Phase 3A, per docs/phase-0-analysis.md §3.1).
 * `passwordHash` is `select: false` and stripped from JSON — it must
 * never leave a query by accident. `deletedAt` implements GDPR soft
 * deletion (30-day purge handled by a later job).
 */
const userSchema = new Schema(
  {
    email: {
      type: String,
      required: true,
      unique: true,
      lowercase: true,
      trim: true,
      index: true,
    },
    passwordHash: { type: String, required: true, select: false },
    displayName: { type: String, required: true, trim: true, minlength: 1, maxlength: 80 },
    avatarUrl: { type: String },
    locale: { type: String, default: 'es', trim: true },
    deletedAt: { type: Date, default: null },
  },
  {
    timestamps: true,
    toJSON: {
      transform: (_doc, ret: Record<string, unknown>) => {
        delete ret.passwordHash;
        delete ret.__v;
        return ret;
      },
    },
  },
);

export type UserDocument = HydratedDocument<InferSchemaType<typeof userSchema>>;
export const User = model('User', userSchema);

/** Safe public serialization — the only shape allowed off the server. */
export function toPublicUser(
  user: Pick<
    UserDocument,
    '_id' | 'email' | 'displayName' | 'avatarUrl' | 'locale' | 'createdAt' | 'updatedAt'
  >,
): PublicUser {
  return {
    id: user._id.toString(),
    email: user.email,
    displayName: user.displayName,
    ...(user.avatarUrl ? { avatarUrl: user.avatarUrl } : {}),
    locale: user.locale,
    createdAt: user.createdAt.toISOString(),
    updatedAt: user.updatedAt.toISOString(),
  };
}
