import {
  authResponseSchema,
  publicUserSchema,
  refreshResponseSchema,
  type AuthResponse,
  type LoginRequest,
  type PublicUser,
  type RefreshResponse,
  type RegisterRequest,
  type UpdateUserRequest,
} from '@recipe-manager/shared';
import { getDefaultApiClient, type ApiClient, type ResponseSchema } from '@/lib/api-client';

const logoutResponseSchema: ResponseSchema<{ status: string }> = {
  safeParse: (v) =>
    typeof v === 'object' && v !== null && typeof (v as { status?: unknown }).status === 'string'
      ? { success: true, data: v as { status: string } }
      : { success: false },
};

const meResponseSchema: ResponseSchema<{ user: PublicUser }> = {
  safeParse: (v) => {
    const user = publicUserSchema.safeParse((v as { user?: unknown } | null)?.user);
    return user.success ? { success: true, data: { user: user.data } } : { success: false };
  },
};

export interface CallOptions {
  signal?: AbortSignal;
  deadlineMs?: number;
}

/**
 * The four UNAUTHENTICATED auth POSTs — no bearer, no interception, no
 * recursion — plus `getMe`/`updateMe`, which are AUTHENTICATED calls
 * (bearer supplied by the caller; `/users/me` returns a `{user}` wrapper).
 */
export interface AuthApi {
  register(body: RegisterRequest, o?: CallOptions): Promise<AuthResponse>;
  login(body: LoginRequest, o?: CallOptions): Promise<AuthResponse>;
  refresh(refreshToken: string, o?: CallOptions): Promise<RefreshResponse>;
  logout(refreshToken: string, o?: CallOptions): Promise<void>;
  getMe(bearer: string, o?: CallOptions): Promise<PublicUser>;
  updateMe(bearer: string, patch: UpdateUserRequest, o?: CallOptions): Promise<PublicUser>;
}

export function createAuthApi(client: ApiClient = getDefaultApiClient()): AuthApi {
  return {
    register: (body, o) =>
      client.send({
        method: 'POST',
        path: '/auth/register',
        body,
        schema: authResponseSchema,
        ...o,
      }),
    login: (body, o) =>
      client.send({ method: 'POST', path: '/auth/login', body, schema: authResponseSchema, ...o }),
    refresh: (refreshToken, o) =>
      client.send({
        method: 'POST',
        path: '/auth/refresh',
        body: { refreshToken },
        schema: refreshResponseSchema,
        ...o,
      }),
    logout: async (refreshToken, o) => {
      await client.send({
        method: 'POST',
        path: '/auth/logout',
        body: { refreshToken },
        schema: logoutResponseSchema,
        ...o,
      });
    },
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
  };
}
