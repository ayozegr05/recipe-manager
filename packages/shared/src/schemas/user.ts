import { z } from 'zod';
import { authTokensSchema, displayNameSchema } from './auth';

/**
 * Public user contract — the only shape of user data that may leave
 * the API. Never contains passwordHash, session fields or internal
 * flags (deletedAt is an implementation detail of the store).
 */
export const publicUserSchema = z.object({
  id: z.string().min(1),
  email: z.email(),
  displayName: displayNameSchema,
  avatarUrl: z.string().url().optional(),
  locale: z.string().min(2).max(10),
  createdAt: z.iso.datetime({ offset: true }),
  updatedAt: z.iso.datetime({ offset: true }),
});
export type PublicUser = z.infer<typeof publicUserSchema>;

/** PATCH /users/me — all fields optional, at least one required. */
export const updateUserRequestSchema = z
  .object({
    displayName: displayNameSchema.optional(),
    avatarUrl: z.string().url().optional(),
    locale: z.string().min(2).max(10).optional(),
  })
  .refine((v) => Object.keys(v).length > 0, {
    message: 'At least one field is required',
  });
export type UpdateUserRequest = z.infer<typeof updateUserRequestSchema>;

/**
 * POST /auth/register and /auth/login response envelope (plan §7):
 * the public user profile plus the token pair.
 */
export const authResponseSchema = z.object({
  user: publicUserSchema,
  tokens: authTokensSchema,
});
export type AuthResponse = z.infer<typeof authResponseSchema>;
