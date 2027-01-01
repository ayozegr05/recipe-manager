import { categoryListResponseSchema, type CategoryListResponse } from '@recipe-manager/shared';
import { getDefaultApiClient, type ApiClient } from '@/lib/api-client';

/**
 * Thin authenticated read client over `/api/v1/categories` (Phase 5.1b)
 * — the same `createAuthApi` pattern as the recipes sync client: every
 * call takes the caller's bearer, the response shape is validated
 * against the shared zod contract, and transport details (deadline,
 * abort, envelope) stay in api-client.
 *
 * READ-ONLY in 5.1b — category mutations land in 5.1c with their own
 * online-only honesty doctrine; nothing here may grow a write verb
 * before that flow is authorized.
 */

export interface CallOptions {
  signal?: AbortSignal;
  deadlineMs?: number;
}

export interface CategoriesApi {
  /** Seeds + the bearer's customs in one round-trip. */
  list(bearer: string, o?: CallOptions): Promise<CategoryListResponse>;
}

export function createCategoriesApi(client: ApiClient = getDefaultApiClient()): CategoriesApi {
  const send = client.send.bind(client);
  return {
    list: (bearer, o) =>
      send({
        method: 'GET',
        path: '/categories',
        bearer,
        schema: categoryListResponseSchema,
        signal: o?.signal,
        deadlineMs: o?.deadlineMs,
      }),
  };
}
