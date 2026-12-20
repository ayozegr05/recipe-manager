import {
  publicUserSchema,
  sessionsResponseSchema,
  type PublicUser,
  type SessionInfo,
  type UpdateUserRequest,
} from '@recipe-manager/shared';
import { getDefaultApiClient, type ApiClient, type ResponseSchema } from '@/lib/api-client';
import type { CallOptions } from '@/features/auth/api-auth';

const meResponseSchema: ResponseSchema<{ user: PublicUser }> = {
  safeParse: (v) => {
    const user = publicUserSchema.safeParse((v as { user?: unknown } | null)?.user);
    return user.success ? { success: true, data: { user: user.data } } : { success: false };
  },
};

const sessionsListSchema: ResponseSchema<{ sessions: SessionInfo[] }> = {
  safeParse: (v) => {
    const r = sessionsResponseSchema.safeParse(v);
    return r.success ? { success: true, data: { sessions: r.data.sessions } } : { success: false };
  },
};

const revokeResponseSchema: ResponseSchema<{ status: string }> = {
  safeParse: (v) =>
    typeof v === 'object' && v !== null && typeof (v as { status?: unknown }).status === 'string'
      ? { success: true, data: v as { status: string } }
      : { success: false },
};

/**
 * Authenticated account-management calls consumed by the account screen.
 * `AuthApi` is the controller's unauthenticated + bootstrap surface; this
 * module is the consumer-owned authenticated group — same `ApiClient`
 * underneath (`client.send` already supports bearer + signal + deadline).
 */
export interface AccountApi {
  getMe(bearer: string, o?: CallOptions): Promise<PublicUser>;
  updateMe(bearer: string, patch: UpdateUserRequest, o?: CallOptions): Promise<PublicUser>;
  listSessions(bearer: string, o?: CallOptions): Promise<SessionInfo[]>;
  /** 404 responses surface as ApiError(404) — the caller maps "already gone". */
  revokeSession(bearer: string, sid: string, o?: CallOptions): Promise<void>;
}

export function createAccountApi(client: ApiClient = getDefaultApiClient()): AccountApi {
  return {
    getMe: async (bearer, o) =>
      (
        await client.send({
          method: 'GET',
          path: '/users/me',
          bearer,
          schema: meResponseSchema,
          ...o,
        })
      ).user,
    updateMe: async (bearer, patch, o) =>
      (
        await client.send({
          method: 'PATCH',
          path: '/users/me',
          bearer,
          body: patch,
          schema: meResponseSchema,
          ...o,
        })
      ).user,
    listSessions: async (bearer, o) =>
      (
        await client.send({
          method: 'GET',
          path: '/auth/sessions',
          bearer,
          schema: sessionsListSchema,
          ...o,
        })
      ).sessions,
    revokeSession: async (bearer, sid, o) => {
      await client.send({
        method: 'DELETE',
        path: `/auth/sessions/${sid}`,
        bearer,
        schema: revokeResponseSchema,
        ...o,
      });
    },
  };
}
