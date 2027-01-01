import {
  categoryListResponseSchema,
  categorySchema,
  deleteCategoryResponseSchema,
  type Category,
  type CategoryListResponse,
  type DeleteCategoryResponse,
} from '@recipe-manager/shared';
import { getDefaultApiClient, type ApiClient, type ResponseSchema } from '@/lib/api-client';

/**
 * Thin authenticated client over `/api/v1/categories` — read verbs
 * (Phase 5.1b) plus the online-only write verbs (Phase 5.1c, design
 * §3.2): every call takes the caller's bearer, the response shape is
 * validated against the shared zod contract, and transport details
 * (deadline, abort, envelope) stay in api-client.
 *
 * The client is transport-only: it carries no opinion about caching,
 * owner fencing or queuing — that doctrine lives in the provider.
 */

export interface CallOptions {
  signal?: AbortSignal;
  deadlineMs?: number;
}

/** `{category}` envelope validator — composed structurally from the
 * shared wire schema so the mobile workspace needs no zod dependency
 * (same pattern as the sync client's response contracts). */
const categoryEnvelopeSchema: ResponseSchema<{ category: Category }> = {
  safeParse(input: unknown) {
    if (typeof input !== 'object' || input === null || Array.isArray(input)) {
      return { success: false };
    }
    const parsed = categorySchema.safeParse((input as { category?: unknown }).category);
    return parsed.success ? { success: true, data: { category: parsed.data } } : { success: false };
  },
};

export interface CategoriesApi {
  /** Seeds + the bearer's customs in one round-trip. */
  list(bearer: string, o?: CallOptions): Promise<CategoryListResponse>;
  /** POST create — 201 `{category}`; 409 DUPLICATE / 403 LIMIT / 422. */
  create(bearer: string, name: string, o?: CallOptions): Promise<{ category: Category }>;
  /** PATCH rename own custom — 200 `{category}`; 404 foreign/seed. */
  rename(
    bearer: string,
    stableId: string,
    name: string,
    o?: CallOptions,
  ): Promise<{ category: Category }>;
  /** DELETE with atomic reassignment — 200 `{reassigned}`; 400 invalid
   * target, 404 foreign/seed, 409 target-gone/concurrent. */
  remove(
    bearer: string,
    stableId: string,
    reassignTo: string,
    o?: CallOptions,
  ): Promise<DeleteCategoryResponse>;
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
    create: (bearer, name, o) =>
      send({
        method: 'POST',
        path: '/categories',
        bearer,
        body: { name },
        schema: categoryEnvelopeSchema,
        signal: o?.signal,
        deadlineMs: o?.deadlineMs,
      }),
    rename: (bearer, stableId, name, o) =>
      send({
        method: 'PATCH',
        path: `/categories/${encodeURIComponent(stableId)}`,
        bearer,
        body: { name },
        schema: categoryEnvelopeSchema,
        signal: o?.signal,
        deadlineMs: o?.deadlineMs,
      }),
    remove: (bearer, stableId, reassignTo, o) =>
      send({
        method: 'DELETE',
        path: `/categories/${encodeURIComponent(stableId)}?reassignTo=${encodeURIComponent(reassignTo)}`,
        bearer,
        schema: deleteCategoryResponseSchema,
        signal: o?.signal,
        deadlineMs: o?.deadlineMs,
      }),
  };
}
