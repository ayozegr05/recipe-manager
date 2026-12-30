import * as Crypto from 'expo-crypto';
import {
  recipeChangesResponseSchema,
  recipeListResponseSchema,
  recipeSchema,
  recipeSyncHeadResponseSchema,
  type CreateRecipeRequest,
  type Recipe,
  type RecipeChangesResponse,
  type RecipeListResponse,
  type UpdateRecipeRequest,
} from '@recipe-manager/shared';
import { getDefaultApiClient, type ApiClient, type ResponseSchema } from '@/lib/api-client';
import type { SyncedRecipe } from '../data/local-recipe';

/**
 * Thin authenticated wrapper over `/api/v1/recipes` (Phase 4C, design §4)
 * — the `createAuthApi` pattern: every call takes the caller's bearer,
 * response shapes are validated against the shared zod contracts, and
 * the transport details (deadline, abort, envelope) stay in api-client.
 *
 * The store layer supplies the bearer via `authedRequest` — this module
 * never touches credentials itself.
 */

const recipeEnvelopeSchema: ResponseSchema<{ recipe: Recipe; replayed: boolean }> = {
  safeParse: (v) => {
    const envelope = v as { recipe?: unknown; meta?: { replayed?: unknown } } | null;
    const recipe = recipeSchema.safeParse(envelope?.recipe);
    if (!recipe.success) return { success: false };
    return {
      success: true,
      data: { recipe: recipe.data, replayed: envelope?.meta?.replayed === true },
    };
  },
};

const singleRecipeSchema: ResponseSchema<{ recipe: Recipe }> = {
  safeParse: (v) => {
    const recipe = recipeSchema.safeParse((v as { recipe?: unknown } | null)?.recipe);
    return recipe.success ? { success: true, data: { recipe: recipe.data } } : { success: false };
  },
};

export interface CallOptions {
  signal?: AbortSignal;
  deadlineMs?: number;
}

export interface RecipesApi {
  /** Deterministic cursor page of ACTIVE recipes — the initial-sync scan. */
  list(
    bearer: string,
    o?: { cursor?: string; limit?: number } & CallOptions,
  ): Promise<RecipeListResponse>;
  /** Committed counter watermark — captured BEFORE the scan (§3.4.1). */
  syncHead(bearer: string, o?: CallOptions): Promise<{ seq: number }>;
  /** Incremental feed page — throws ApiError(409,'SYNC_WINDOW_EXPIRED') when the window is gone. */
  changes(
    bearer: string,
    since: number,
    o?: { limit?: number } & CallOptions,
  ): Promise<RecipeChangesResponse>;
  /**
   * clientId-idempotent create — `{replayed:true}` on same-intent replay.
   * `status` is the HTTP status of the exchange when the underlying
   * client exposes it (production always does): the direct-evidence
   * contract is exactly `201` (fresh execution) or `200` +
   * `meta.replayed:true` (dedup replay). Absent in structural test
   * doubles that predate it — evidence gates treat absence as unknown.
   */
  create(
    bearer: string,
    body: CreateRecipeRequest,
    o?: CallOptions,
  ): Promise<{ recipe: Recipe; replayed: boolean; status?: number }>;
  /** Single-record probe — the bounded reconcile read for uncertain writes. */
  get(bearer: string, id: string, o?: CallOptions): Promise<{ recipe: Recipe }>;
  /** Fenced update — `baseRev` required; 409 carries the current record in error.details. */
  update(
    bearer: string,
    id: string,
    body: UpdateRecipeRequest,
    o?: CallOptions,
  ): Promise<{ recipe: Recipe }>;
  /** Fenced tombstone — 204 on commit. */
  remove(bearer: string, id: string, baseRev: number, o?: CallOptions): Promise<void>;
}

export function createRecipesApi(client: ApiClient = getDefaultApiClient()): RecipesApi {
  const send = client.send.bind(client);
  return {
    list: (bearer, o) =>
      send({
        method: 'GET',
        path:
          `/recipes?limit=${o?.limit ?? 100}` +
          (o?.cursor ? `&cursor=${encodeURIComponent(o.cursor)}` : ''),
        bearer,
        schema: recipeListResponseSchema,
        signal: o?.signal,
        deadlineMs: o?.deadlineMs,
      }),
    syncHead: (bearer, o) =>
      send({
        method: 'GET',
        path: '/recipes/sync-head',
        bearer,
        schema: recipeSyncHeadResponseSchema,
        signal: o?.signal,
        deadlineMs: o?.deadlineMs,
      }),
    changes: (bearer, since, o) =>
      send({
        method: 'GET',
        path: `/recipes/changes?since=${since}&limit=${o?.limit ?? 100}`,
        bearer,
        schema: recipeChangesResponseSchema,
        signal: o?.signal,
        deadlineMs: o?.deadlineMs,
      }),
    create: async (bearer, body, o) => {
      const req = {
        method: 'POST' as const,
        path: '/recipes',
        bearer,
        body,
        schema: recipeEnvelopeSchema,
        signal: o?.signal,
        deadlineMs: o?.deadlineMs,
      };
      if (client.sendWithStatus) {
        const { status, data } = await client.sendWithStatus(req);
        return { ...data, status };
      }
      return send(req);
    },
    get: (bearer, id, o) =>
      send({
        method: 'GET',
        path: `/recipes/${id}`,
        bearer,
        schema: singleRecipeSchema,
        signal: o?.signal,
        deadlineMs: o?.deadlineMs,
      }),
    update: (bearer, id, body, o) =>
      send({
        method: 'PATCH',
        path: `/recipes/${id}`,
        bearer,
        body,
        schema: singleRecipeSchema,
        signal: o?.signal,
        deadlineMs: o?.deadlineMs,
      }),
    remove: async (bearer, id, baseRev, o) => {
      await send({
        method: 'DELETE',
        path: `/recipes/${id}`,
        bearer,
        body: { baseRev },
        signal: o?.signal,
        deadlineMs: o?.deadlineMs,
      });
    },
  };
}

// ─── contentHash — the client's asserted create intent ────────────────────
// Byte-for-byte mirror of the server's canonicalization
// (apps/api/.../recipes.service.ts `canonicalize`/`contentOf`): recursive
// key-sorted serialization over the normalized mutable record. Any drift
// would break replay comparison, so the extraction order below is locked
// to the server implementation.

function canonicalize(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalize).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    const entries = Object.keys(value as Record<string, unknown>)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonicalize((value as Record<string, unknown>)[k])}`);
    return `{${entries.join(',')}}`;
  }
  return JSON.stringify(value);
}

/**
 * Mutable-field carrier — structurally satisfied by LocalRecipe,
 * SyncedRecipe AND server `Recipe` documents (enum/brand fields widen
 * to their string base). Used for wire payloads AND content hashing.
 */
export interface MutableContentLike {
  title: string;
  description?: string | undefined;
  categoryId: string;
  prepMinutes: number;
  cookMinutes?: number | undefined;
  minutes: number;
  difficulty: string;
  servings: number;
  ingredients: {
    id: string;
    ingredientId?: string | undefined;
    customName?: string | undefined;
    quantity?: number | undefined;
    unit?: string | undefined;
    toTaste?: boolean | undefined;
    note?: string | undefined;
  }[];
  steps: { id: string; heading?: string | undefined; text: string }[];
  favorite?: boolean | undefined;
  tags?: readonly string[] | undefined;
  source?: { type: string; url?: string | undefined } | undefined;
}

function contentOf(src: MutableContentLike): Record<string, unknown> {
  return {
    title: src.title,
    description: src.description ?? null,
    categoryId: src.categoryId,
    prepMinutes: src.prepMinutes,
    cookMinutes: src.cookMinutes ?? null,
    minutes: src.minutes,
    difficulty: src.difficulty,
    servings: src.servings,
    favorite: src.favorite ?? false,
    tags: src.tags ?? [],
    ingredients: src.ingredients.map((i) => ({
      id: i.id,
      ingredientId: i.ingredientId ?? null,
      customName: i.customName ?? null,
      quantity: i.quantity ?? null,
      unit: i.unit ?? null,
      toTaste: i.toTaste === true,
      note: i.note ?? null,
    })),
    steps: src.steps.map((s) => ({ id: s.id, heading: s.heading ?? null, text: s.text })),
    source: src.source
      ? { type: src.source.type, url: src.source.url ?? null }
      : { type: 'manual', url: null },
  };
}

/** SHA-256 of the canonicalized content — identical to the server's replay key. */
export async function recipeContentHash(content: MutableContentLike): Promise<string> {
  return Crypto.digestStringAsync(
    Crypto.CryptoDigestAlgorithm.SHA256,
    canonicalize(contentOf(content)),
  );
}

// ─── Wire mapping — on-device record → request payload ─────────────────────

/**
 * Extracts the mutable wire fields from an owned record (local draft or
 * synced record). Photos/coverPhotoId are NOT mutable fields — they move
 * only through the bound 4B endpoints, so they never appear here.
 */
export function mutableWireFields(
  r: MutableContentLike,
): Omit<CreateRecipeRequest, 'clientId' | 'contentHash'> {
  return {
    title: r.title,
    ...(r.description != null && r.description.trim() !== '' ? { description: r.description } : {}),
    categoryId: r.categoryId as CreateRecipeRequest['categoryId'],
    prepMinutes: r.prepMinutes,
    ...(r.cookMinutes != null ? { cookMinutes: r.cookMinutes } : {}),
    minutes: r.minutes,
    difficulty: r.difficulty as CreateRecipeRequest['difficulty'],
    servings: r.servings,
    ingredients: r.ingredients.map((i) => ({
      id: i.id,
      ...(i.ingredientId != null ? { ingredientId: i.ingredientId } : {}),
      ...(i.customName != null ? { customName: i.customName } : {}),
      ...(i.quantity != null ? { quantity: i.quantity } : {}),
      ...(i.unit != null
        ? { unit: i.unit as CreateRecipeRequest['ingredients'][number]['unit'] }
        : {}),
      ...(i.toTaste === true ? { toTaste: true as const } : {}),
      ...(i.note != null ? { note: i.note } : {}),
    })),
    steps: r.steps.map((s) => ({
      id: s.id,
      ...(s.heading != null ? { heading: s.heading } : {}),
      text: s.text,
    })),
    favorite: r.favorite ?? false,
    tags: [...(r.tags ?? [])],
    ...(r.source != null
      ? {
          source: {
            type: r.source.type,
            ...(r.source.url != null ? { url: r.source.url } : {}),
          } as CreateRecipeRequest['source'],
        }
      : {}),
  };
}

/** Server document → cached synced record. `pendingSync`/`conflicted` are local flags. */
export function toSyncedRecipe(doc: Recipe, flags?: Partial<SyncedRecipe>): SyncedRecipe {
  return {
    id: doc.id,
    clientId: doc.clientId,
    rev: doc.rev,
    title: doc.title,
    ...(doc.description != null ? { description: doc.description } : {}),
    categoryId: doc.categoryId,
    prepMinutes: doc.prepMinutes,
    ...(doc.cookMinutes != null ? { cookMinutes: doc.cookMinutes } : {}),
    minutes: doc.minutes,
    difficulty: doc.difficulty,
    servings: doc.servings,
    photos: doc.photos.map((p) => ({
      id: p.id,
      url: p.url,
      ...(p.publicId != null ? { publicId: p.publicId } : {}),
      provider: p.provider,
      ...(p.width != null ? { width: p.width } : {}),
      ...(p.height != null ? { height: p.height } : {}),
      ...(p.bytes != null ? { bytes: p.bytes } : {}),
    })),
    ...(doc.coverPhotoId != null ? { coverPhotoId: doc.coverPhotoId } : {}),
    ingredients: doc.ingredients as SyncedRecipe['ingredients'],
    steps: doc.steps,
    favorite: doc.favorite,
    tags: doc.tags,
    source: doc.source,
    createdAt: doc.createdAt,
    updatedAt: doc.updatedAt,
    ...flags,
  };
}
