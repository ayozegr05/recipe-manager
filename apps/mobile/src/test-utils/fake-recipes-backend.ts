import { ApiError } from '@/lib/api-client';
import type {
  CreateRecipeRequest,
  Recipe,
  RecipeChangesResponse,
  RecipeListResponse,
  UpdateRecipeRequest,
} from '@recipe-manager/shared';
import type { CallOptions, RecipesApi } from '@/features/recipes/lib/sync-client';

/**
 * In-memory twin of the Phase 4A recipes backend for 4C store tests.
 * Mirrors the service's OBSERVABLE contract:
 *
 *  - create: clientId dedup — same contentHash → replayed; different →
 *    409 RECIPE_CLIENTID_CONFLICT carrying the current record.
 *  - update/delete: `rev` fencing → 409 RECIPE_VERSION_CONFLICT carrying
 *    the current record; missing → 404; tombstone → 410.
 *  - list: deterministic `(updatedAt desc, id desc)` boundary cursor —
 *    a mid-scan insert landing ahead of the cursor never duplicates a
 *    page (matches listRecipes exactly).
 *  - changes: commit-visible contiguous feed bounded to a captured head;
 *    page must cover `since+1 … min(since+limit,head)` or 409
 *    SYNC_WINDOW_EXPIRED; per-id the LAST event decides and the CURRENT
 *    doc resolves it (a tombstoned doc lands in `deleted`).
 *  - signPhoto: bookkeeping write — NEVER touches seq/rev/updatedAt
 *    (matches the 4B sign route).
 */
export interface ServerDoc extends Recipe {
  deletedAt: string | null;
  contentHash: string;
}

interface FeedEvent {
  seq: number;
  recipeId: string;
  kind: 'upsert' | 'deleted';
}

const PAGE_KEY = (d: ServerDoc) => `${d.updatedAt}|${d.id}`;

export class FakeRecipesBackend implements RecipesApi {
  seq = 0;
  readonly docs = new Map<string, ServerDoc>();
  readonly byClientId = new Map<string, string>();
  events: FeedEvent[] = [];
  /** Events with seq < pruneBefore are expired out of the retained window. */
  pruneBefore = 0;
  private nextId = 1;
  private clock = 0;
  readonly signCalls: string[] = [];

  readonly calls = {
    list: 0,
    syncHead: 0,
    changes: 0,
    create: 0,
    get: 0,
    update: 0,
    remove: 0,
  };

  /** Test hook — awaited before each list page is served (mid-scan commits). */
  beforeListPage?: (pageIndex: number) => void | Promise<void>;
  /** Test hook — awaited before each changes page is served. */
  beforeChangesPage?: (pageIndex: number) => void | Promise<void>;

  private iso(): string {
    return new Date(Date.UTC(2026, 0, 1, 0, 0, this.clock++)).toISOString();
  }

  private mintId(): string {
    return (this.nextId++).toString(16).padStart(24, '0');
  }

  private commit(kind: FeedEvent['kind'], doc: ServerDoc): void {
    this.seq += 1;
    this.events.push({ seq: this.seq, recipeId: doc.id, kind });
  }

  /** Server-side commit helpers for tests (owner-visible mutations). */
  serverCreate(input: CreateRecipeRequest): ServerDoc {
    const doc: ServerDoc = {
      id: this.mintId(),
      clientId: input.clientId,
      title: input.title,
      ...(input.description != null ? { description: input.description } : {}),
      categoryId: input.categoryId,
      prepMinutes: input.prepMinutes,
      ...(input.cookMinutes != null ? { cookMinutes: input.cookMinutes } : {}),
      minutes: input.minutes,
      difficulty: input.difficulty,
      servings: input.servings,
      ingredients: input.ingredients as Recipe['ingredients'],
      steps: input.steps as Recipe['steps'],
      photos: [],
      favorite: input.favorite ?? false,
      tags: input.tags ?? [],
      source: input.source ?? { type: 'manual' },
      rev: 1,
      contentHash: input.contentHash,
      createdAt: this.iso(),
      updatedAt: '2026-01-01T00:00:00.000Z',
      deletedAt: null,
    };
    // updatedAt drives the page boundary — keep it monotonically ordered.
    doc.updatedAt = doc.createdAt;
    this.docs.set(doc.id, doc);
    this.byClientId.set(doc.clientId, doc.id);
    this.commit('upsert', doc);
    return doc;
  }

  /** 4B photo sign — bookkeeping only: no rev/updatedAt/seq/event. */
  signPhoto(recipeId: string): void {
    if (!this.docs.has(recipeId)) throw new Error('no such recipe');
    this.signCalls.push(recipeId);
  }

  // ── 4B/4D.6 photo lifecycle — mirrors photos.service.ts semantics ──
  /** Provider-side byte captures — the fake transport writes here. */
  readonly providerAssets = new Map<string, Uint8Array>();
  /** Pending/retired generation grants per recipe — sign allocates, register consumes. */
  readonly photoGrants = new Map<
    string,
    { photoId: string; generation: string; publicId: string; status: 'pending' | 'retired' }[]
  >();
  private nextGeneration = 1;
  readonly photoCalls = { sign: 0, register: 0 };
  /** Test hook — a register that commits server-side but whose response
   *  never arrives is the late-landing scenario; tests flip this to
   *  hold the response while the commit already happened. */

  /**
   * Full sign semantics (photos.service signPhotoUpload): retires
   * older pending grants for the same photoId, allocates a fresh
   * generation — bookkeeping only: NEVER rev/updatedAt/seq/event.
   */
  signPhotoGrant(
    recipeId: string,
    photoId: string,
  ): { url: string; fields: Record<string, string>; publicId: string; generation: string } {
    const doc = this.docs.get(recipeId);
    if (!doc) throw new ApiError(404, 'RECIPE_NOT_FOUND', undefined, {});
    if (doc.deletedAt != null) throw new ApiError(410, 'RECIPE_GONE', undefined, {});
    this.photoCalls.sign += 1;
    const grants = this.photoGrants.get(recipeId) ?? [];
    for (const g of grants) {
      if (g.photoId === photoId && g.status === 'pending') g.status = 'retired';
    }
    const generation = `gen-${this.nextGeneration++}`;
    const publicId = `recipme/aaaaaaaaaaaaaaaaaaaaaaaa/${recipeId}/${photoId}/${generation}`;
    grants.push({ photoId, generation, publicId, status: 'pending' });
    this.photoGrants.set(recipeId, grants);
    return {
      url: 'https://provider.test/upload',
      fields: { public_id: publicId, signature: 'fake-signature', timestamp: '1' },
      publicId,
      generation,
    };
  }

  /**
   * Full register semantics (photos.service registerPhoto): grant
   * eligibility re-proven at commit, provider verify, replay/409/RETIRED
   * discrimination exactly as the real service.
   */
  registerPhoto(
    recipeId: string,
    payload: { photoId: string; publicId: string; baseRev: number },
  ): { recipe: Recipe; replayed: boolean } {
    this.photoCalls.register += 1;
    const doc = this.docs.get(recipeId);
    if (!doc) throw new ApiError(404, 'RECIPE_NOT_FOUND', undefined, {});
    if (doc.deletedAt != null) throw new ApiError(410, 'RECIPE_GONE', undefined, {});
    const existing = doc.photos.find((p) => p.id === payload.photoId);
    if (existing) {
      if (existing.publicId === payload.publicId) {
        return { recipe: this.publicDoc(doc), replayed: true };
      }
      throw new ApiError(409, 'RECIPE_VERSION_CONFLICT', undefined, {
        recipe: this.publicDoc(doc),
      });
    }
    const grants = this.photoGrants.get(recipeId) ?? [];
    const grant = grants.find(
      (g) =>
        g.photoId === payload.photoId && g.publicId === payload.publicId && g.status === 'pending',
    );
    if (!grant) throw new ApiError(409, 'PHOTO_GENERATION_RETIRED', undefined, {});
    // Provider verify — the asset must exist for this exact publicId.
    if (!this.providerAssets.has(payload.publicId)) {
      throw new ApiError(422, 'PHOTO_UPLOAD_INVALID', undefined, {});
    }
    if (doc.rev !== payload.baseRev) {
      throw new ApiError(409, 'RECIPE_VERSION_CONFLICT', undefined, {
        recipe: this.publicDoc(doc),
      });
    }
    doc.photos.push({
      id: payload.photoId,
      url: `https://provider.test/assets/${payload.publicId}`,
      publicId: payload.publicId,
      provider: 'local',
    } as Recipe['photos'][number]);
    this.photoGrants.set(
      recipeId,
      grants.filter((g) => g !== grant),
    );
    doc.rev += 1;
    doc.updatedAt = this.iso();
    this.commit('upsert', doc);
    return { recipe: this.publicDoc(doc), replayed: false };
  }

  readonly photoDeleteCalls = { count: 0 };

  /**
   * Full delete semantics (photos.service deletePhoto, 4B): the rev
   * fence decides inside the commit — a miss classifies by re-read:
   * photo already absent → 404 PHOTO_NOT_FOUND (post-commit evidence
   * the desired state holds); rev moved → 409 carrying the current
   * record; success removes the subdoc, destroys the provider asset,
   * bumps rev and commits the feed event.
   */
  deletePhoto(recipeId: string, photoId: string, baseRev: number): void {
    this.photoDeleteCalls.count += 1;
    const doc = this.docs.get(recipeId);
    if (!doc) throw new ApiError(404, 'RECIPE_NOT_FOUND', undefined, {});
    if (doc.deletedAt != null) throw new ApiError(410, 'RECIPE_GONE', undefined, {});
    const idx = doc.photos.findIndex((p) => p.id === photoId);
    if (idx < 0) throw new ApiError(404, 'PHOTO_NOT_FOUND', undefined, {});
    if (doc.rev !== baseRev) {
      throw new ApiError(409, 'RECIPE_VERSION_CONFLICT', undefined, {
        recipe: this.publicDoc(doc),
      });
    }
    const [removed] = doc.photos.splice(idx, 1);
    if (removed?.publicId) this.providerAssets.delete(removed.publicId);
    doc.rev += 1;
    doc.updatedAt = this.iso();
    this.commit('upsert', doc);
  }

  /** Expire every feed event below the given seq (TTL pruning). */
  pruneEvents(belowSeq: number): void {
    this.pruneBefore = Math.max(this.pruneBefore, belowSeq);
  }

  private publicDoc(doc: ServerDoc): Recipe {
    const { deletedAt: _d, contentHash: _h, ...pub } = doc;
    return pub;
  }

  async list(
    _bearer: string,
    o?: { cursor?: string; limit?: number } & CallOptions,
  ): Promise<RecipeListResponse> {
    this.calls.list += 1;
    const limit = o?.limit ?? 100;
    const pageIndex = this.calls.list - 1;
    await this.beforeListPage?.(pageIndex);
    const active = [...this.docs.values()]
      .filter((d) => d.deletedAt == null)
      .sort((a, b) => {
        if (a.updatedAt !== b.updatedAt) return a.updatedAt < b.updatedAt ? 1 : -1;
        return a.id < b.id ? 1 : -1;
      });
    let start = 0;
    if (o?.cursor) {
      const boundary = o.cursor;
      // Strictly-after the boundary in the descending order — the cursor
      // item itself must NOT repeat (infinite paging otherwise).
      start = active.findIndex((d) => PAGE_KEY(d) < boundary);
      if (start < 0) start = active.length;
    }
    const page = active.slice(start, start + limit);
    const next = start + limit < active.length ? PAGE_KEY(page[page.length - 1]!) : undefined;
    return {
      items: page.map((d) => this.publicDoc(d)),
      ...(next != null ? { nextCursor: next } : {}),
    };
  }

  async syncHead(_bearer: string, _o?: CallOptions): Promise<{ seq: number }> {
    this.calls.syncHead += 1;
    return { seq: this.seq };
  }

  async changes(
    _bearer: string,
    since: number,
    o?: { limit?: number } & CallOptions,
  ): Promise<RecipeChangesResponse> {
    this.calls.changes += 1;
    const limit = o?.limit ?? 100;
    const pageIndex = this.calls.changes - 1;
    await this.beforeChangesPage?.(pageIndex);
    const head = this.seq;
    if (since >= head) return { items: [], deleted: [], nextSince: head };
    const retained = this.events.filter(
      (e) => e.seq > since && e.seq <= head && e.seq >= this.pruneBefore,
    );
    const pageEnd = Math.min(since + limit, head);
    const needed = pageEnd - since;
    if (
      retained.length < needed ||
      retained.slice(0, needed).some((e, i) => e.seq !== since + i + 1)
    ) {
      throw new ApiError(409, 'SYNC_WINDOW_EXPIRED', undefined, {});
    }
    const page = retained.slice(0, limit);
    const nextSince = page[page.length - 1]!.seq;
    const lastById = new Map<string, FeedEvent>();
    for (const e of page) lastById.set(e.recipeId, e);
    const ordered = [...lastById.entries()].sort((a, b) => a[1].seq - b[1].seq);
    const items: Recipe[] = [];
    const deleted: string[] = [];
    for (const [id, event] of ordered) {
      const doc = this.docs.get(id);
      if (event.kind === 'deleted' || !doc || doc.deletedAt != null) deleted.push(id);
      else items.push(this.publicDoc(doc));
    }
    return { items, deleted, nextSince };
  }

  /** Test-only override — force the next create response shape (e.g. a
   *  bare 200 without the replay marker: the AMBIGUOUS response that must
   *  never authorize photos). Null = faithful server behavior. */
  forcedCreateShape: { status: number; replayed: boolean } | null = null;

  async create(
    _bearer: string,
    body: CreateRecipeRequest,
    _o?: CallOptions,
  ): Promise<{ recipe: Recipe; replayed: boolean; status?: number }> {
    this.calls.create += 1;
    const existingId = this.byClientId.get(body.clientId);
    if (existingId) {
      const existing = this.docs.get(existingId)!;
      if (existing.deletedAt != null) throw new ApiError(410, 'RECIPE_GONE', undefined, {});
      if (existing.contentHash === body.contentHash) {
        const shape = this.forcedCreateShape;
        this.forcedCreateShape = null;
        return {
          recipe: this.publicDoc(existing),
          replayed: shape?.replayed ?? true,
          status: shape?.status ?? 200,
        };
      }
      throw new ApiError(409, 'RECIPE_CLIENTID_CONFLICT', undefined, {
        recipe: this.publicDoc(existing),
      });
    }
    const doc = this.serverCreate(body);
    const shape = this.forcedCreateShape;
    this.forcedCreateShape = null;
    return {
      recipe: this.publicDoc(doc),
      replayed: shape?.replayed ?? false,
      status: shape?.status ?? 201,
    };
  }

  async get(_bearer: string, id: string, _o?: CallOptions): Promise<{ recipe: Recipe }> {
    this.calls.get += 1;
    const doc = this.docs.get(id);
    if (!doc) throw new ApiError(404, 'RECIPE_NOT_FOUND', undefined, {});
    if (doc.deletedAt != null) throw new ApiError(410, 'RECIPE_GONE', undefined, {});
    return { recipe: this.publicDoc(doc) };
  }

  async update(
    _bearer: string,
    id: string,
    body: UpdateRecipeRequest,
    _o?: CallOptions,
  ): Promise<{ recipe: Recipe }> {
    this.calls.update += 1;
    const doc = this.docs.get(id);
    if (!doc) throw new ApiError(404, 'RECIPE_NOT_FOUND', undefined, {});
    if (doc.deletedAt != null) throw new ApiError(410, 'RECIPE_GONE', undefined, {});
    if (doc.rev !== body.baseRev) {
      throw new ApiError(409, 'RECIPE_VERSION_CONFLICT', undefined, {
        recipe: this.publicDoc(doc),
      });
    }
    const { baseRev: _b, ...fields } = body;
    Object.assign(doc, fields, { rev: doc.rev + 1, updatedAt: this.iso() });
    this.commit('upsert', doc);
    return { recipe: this.publicDoc(doc) };
  }

  async remove(_bearer: string, id: string, baseRev: number, _o?: CallOptions): Promise<void> {
    this.calls.remove += 1;
    const doc = this.docs.get(id);
    if (!doc) throw new ApiError(404, 'RECIPE_NOT_FOUND', undefined, {});
    if (doc.deletedAt != null) throw new ApiError(410, 'RECIPE_GONE', undefined, {});
    if (doc.rev !== baseRev) {
      throw new ApiError(409, 'RECIPE_VERSION_CONFLICT', undefined, {
        recipe: this.publicDoc(doc),
      });
    }
    doc.deletedAt = this.iso();
    doc.rev += 1;
    doc.updatedAt = this.iso();
    this.commit('deleted', doc);
  }

  /** Bound RecipesApi view — spreads of a class lose prototype methods. */
  asApi(overrides: Partial<RecipesApi> = {}): RecipesApi {
    return {
      list: (b, o) => this.list(b, o),
      syncHead: (b, o) => this.syncHead(b, o),
      changes: (b, s, o) => this.changes(b, s, o),
      create: (b, body, o) => this.create(b, body, o),
      get: (b, id, o) => this.get(b, id, o),
      update: (b, id, body, o) => this.update(b, id, body, o),
      remove: (b, id, rev, o) => this.remove(b, id, rev, o),
      ...overrides,
    };
  }
}

/** In-memory StorageAdapter for store tests. */
export function memoryStorage(): {
  getItem(key: string): Promise<string | null>;
  setItem(key: string, value: string): Promise<void>;
  getAllKeys(): Promise<readonly string[]>;
  map: Map<string, string>;
  getKeys: string[];
  setKeys: string[];
} {
  const map = new Map<string, string>();
  const getKeys: string[] = [];
  const setKeys: string[] = [];
  return {
    map,
    getKeys,
    setKeys,
    getItem: async (key: string) => {
      getKeys.push(key);
      return map.has(key) ? map.get(key)! : null;
    },
    setItem: async (key: string, value: string) => {
      setKeys.push(key);
      map.set(key, value);
    },
    getAllKeys: async () => [...map.keys()],
  };
}

/** Controllable owner seam — flip `live` to simulate logout/re-login. */
export function ownerSeam(_owner: { gen: number; sid: string; userId: string }): {
  isOwner(): boolean;
  flip(): void;
  authedRequest<T>(run: (bearer: string) => Promise<T>): Promise<T>;
  gate?: { hold(): void; release(): void; held(): Promise<void> };
} {
  let alive = true;
  return {
    isOwner: () => alive,
    flip: () => {
      alive = false;
    },
    authedRequest: (run) => run('test-bearer'),
  };
}
