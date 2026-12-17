import { z } from 'zod';

/**
 * Authentication contracts (Phase 3). Shared between API input
 * validation and mobile form validation — one source of truth.
 * Normative spec: docs/phase-3-plan.md §7–8.
 */

export const emailSchema = z.string().trim().toLowerCase().pipe(z.email().max(254));

/** 10–128 chars per the approved security spec. */
export const passwordSchema = z.string().min(10).max(128);

export const displayNameSchema = z.string().trim().min(1).max(80);

export const registerRequestSchema = z.object({
  email: emailSchema,
  password: passwordSchema,
  displayName: displayNameSchema,
});
export type RegisterRequest = z.infer<typeof registerRequestSchema>;

export const loginRequestSchema = z.object({
  email: emailSchema,
  password: passwordSchema,
});
export type LoginRequest = z.infer<typeof loginRequestSchema>;

/**
 * Opaque refresh token shape `{sid}.{secret}` — the 24-hex session id
 * locates the family document; the secret is compared by hash only.
 */
export const refreshTokenSchema = z
  .string()
  .regex(/^[0-9a-f]{24}\.[A-Za-z0-9_-]{16,512}$/, 'Malformed refresh token');

export const refreshRequestSchema = z.object({
  refreshToken: refreshTokenSchema,
});
export type RefreshRequest = z.infer<typeof refreshRequestSchema>;

/** Logout authenticates with the refresh token itself (works with an expired access JWT). */
export const logoutRequestSchema = z.object({
  refreshToken: refreshTokenSchema,
});
export type LogoutRequest = z.infer<typeof logoutRequestSchema>;

/** Token pair returned by login/refresh responses. */
export const authTokensSchema = z.object({
  accessToken: z.string().min(1),
  refreshToken: refreshTokenSchema,
});
export type AuthTokens = z.infer<typeof authTokensSchema>;

/** POST /auth/refresh response — the rotated token pair (Phase 3C). */
export const refreshResponseSchema = z.object({
  tokens: authTokensSchema,
});
export type RefreshResponse = z.infer<typeof refreshResponseSchema>;

/**
 * Public session-family metadata (Phase 3C). Contains no token material —
 * hash fields never leave the API.
 */
export const sessionInfoSchema = z.object({
  id: z.string().regex(/^[0-9a-f]{24}$/i),
  deviceInfo: z.string().optional(),
  createdAt: z.string(),
  rotatedAt: z.string(),
  expiresAt: z.string(),
  /** True when this family issued the access token used for the request. */
  current: z.boolean(),
});
export type SessionInfo = z.infer<typeof sessionInfoSchema>;

export const sessionsResponseSchema = z.object({
  sessions: z.array(sessionInfoSchema),
});
export type SessionsResponse = z.infer<typeof sessionsResponseSchema>;
