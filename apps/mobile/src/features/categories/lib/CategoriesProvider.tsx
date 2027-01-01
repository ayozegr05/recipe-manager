import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type PropsWithChildren,
} from 'react';
import { useI18n } from '@/i18n';
import type { AuthStatus, OwnerContext, RequestOptions } from '@/features/auth/auth-controller';
import { useAuthOptional } from '@/features/auth/AuthProvider';
import { isSeedCategoryId, seedCategoryLabelKey, type CategoryId } from '../data/seeds';
import { createCategoriesApi, type CategoriesApi } from './categories-api';
import { createCategoriesCacheStore, type CachedCategory } from './categories-store';

/**
 * Categories read-path provider (Phase 5.1b, design §3.4).
 *
 * Contract:
 *  - Seeds are statically bundled (immutable, localized client-side);
 *    customs are fetched per owner and persisted in the owner-
 *    partitioned durable cache (fail-closed).
 *  - READS ARE SYNCHRONOUS FROM THE IN-MEMORY CATALOG — zero network in
 *    the render path, ever.
 *  - Cache-first render: hydration commits the durable cache immediately
 *    and refreshes in the background; a fully offline boot with a warm
 *    cache renders complete labels (E5B.3/E5B.10).
 *  - Refresh triggers: post-login hydration, explicit `refresh()`
 *    (the pull-refresh-alongside-recipes hook), and lazily when an
 *    unknown id is observed in a recipe via `useCategoryLabel`
 *    (evidence of staleness — the catalog self-heals, E5B.6).
 *  - Late-response protection: every refresh carries a generation
 *    sequence; a superseded refresh commits nothing — neither in
 *    memory nor durable bytes — and owner rotation kills in-flight
 *    work through the same owner fence as the recipes lane.
 *  - Owner isolation: owner A's customs are never visible in owner B's
 *    session — the collection resets to seeds-only on owner switch
 *    until THIS owner's cache commits (never-merged catalogs).
 *  - Unknown-id fallback: any id outside seeds+customs resolves to the
 *    neutral `categories.unknown` label — recipes are never hidden,
 *    never crash the render.
 */

/** The slice of the auth stack the provider binds to — injectable for tests. */
export interface CategoriesAuthSeam {
  status: AuthStatus;
  user: { id: string } | null;
  ownerContext(): OwnerContext | null;
  authedRequest<T>(run: (bearer: string) => Promise<T>, options?: RequestOptions): Promise<T>;
}

export type CategoryResolution =
  { kind: 'seed' } | { kind: 'custom'; name: string } | { kind: 'unknown' };

export type CategoriesStatus = 'loading' | 'ready';

interface CategoriesContextValue {
  /**
   * Session binding token (`gen|sid|userId`, 'guest' when unauthenticated)
   * — same fencing vocabulary as the recipes lane.
   */
  ownerKey: string;
  /**
   * 'loading' ONLY while this owner's first cache read is unsettled —
   * seeds are always renderable, so consumers may render seed labels in
   * either state; the status exists so unknown-id resolution never
   * fires fallbacks (or lazy refreshes) off a catalog that has not
   * even read its durable cache yet.
   */
  status: CategoriesStatus;
  /** The confirmed customs of the CURRENT owner — validated, catalog order. */
  customs: readonly CachedCategory[];
  /** Refresh pipeline posture — observability for tests/UI, never a wedge. */
  refreshState: 'idle' | 'refreshing' | 'failed';
  /** Synchronous resolution — the single sanctioned label-path entry. */
  resolveCategory(id: CategoryId): CategoryResolution;
  /** Explicit refresh trigger — fire-and-forget safe; outcome in refreshState. */
  refresh(): Promise<void>;
  /**
   * Reports an id observed in recipe data — triggers the lazy
   * staleness refresh exactly once per unknown id per catalog
   * generation. Idempotent, render-safe (schedules, never fetch-loop).
   */
  observeCategoryId(id: CategoryId): void;
}

const CategoriesContext = createContext<CategoriesContextValue | null>(null);

/** Catalog snapshot — ONE immutable object so a render never tears (E5B.9). */
interface CatalogSnapshot {
  key: string;
  status: CategoriesStatus;
  customs: readonly CachedCategory[];
}

const SEEDS_ONLY = (key: string): CatalogSnapshot => ({ key, status: 'ready', customs: [] });

export interface CategoriesProviderProps extends PropsWithChildren {
  /** Test seam — the bound auth slice (defaults to useAuthOptional). */
  auth?: CategoriesAuthSeam | null;
  /** Test seam — read client double. */
  api?: CategoriesApi;
  /** Test seam — durable cache double/factory. */
  cacheStoreFactory?: () => ReturnType<typeof createCategoriesCacheStore>;
}

export function CategoriesProvider({
  children,
  auth: injectedAuth,
  api: injectedApi,
  cacheStoreFactory,
}: CategoriesProviderProps) {
  const contextAuth = useAuthOptional();
  const auth = injectedAuth !== undefined ? injectedAuth : contextAuth;

  // Same render-time owner resolution discipline as RecipesProvider:
  // the binding is read EVERY render because a same-user session
  // rotation changes gen/sid while userId stays identical.
  const ownerCtx = auth?.ownerContext() ?? null;
  const ownerKey = ownerCtx ? `${ownerCtx.gen}|${ownerCtx.sid}|${ownerCtx.userId}` : 'guest';
  const userId = ownerCtx?.userId ?? null;

  // One cache store + api per provider INSTANCE — lazy refs because
  // test seams are often inline factories whose identity changes every
  // render; the instance must not.
  const cacheStoreRef = useRef<ReturnType<typeof createCategoriesCacheStore> | null>(null);
  if (cacheStoreRef.current == null) {
    cacheStoreRef.current = (cacheStoreFactory ?? createCategoriesCacheStore)();
  }
  const cacheStore = cacheStoreRef.current;
  const apiRef = useRef<CategoriesApi | null>(null);
  if (apiRef.current == null) {
    apiRef.current = injectedApi ?? createCategoriesApi();
  }
  const api = apiRef.current;

  const ownerKeyRef = useRef(ownerKey);
  ownerKeyRef.current = ownerKey;
  const authRef = useRef(auth);
  authRef.current = auth;
  const isOwnerLive = useCallback((key: string) => {
    const cur = authRef.current?.ownerContext() ?? null;
    const curKey = cur ? `${cur.gen}|${cur.sid}|${cur.userId}` : 'guest';
    return curKey === key && ownerKeyRef.current === key;
  }, []);

  const [snapshot, setSnapshot] = useState<CatalogSnapshot>(() => SEEDS_ONLY(ownerKey));
  const snapshotRef = useRef(snapshot);
  const commitSnapshot = useCallback((next: CatalogSnapshot) => {
    snapshotRef.current = next;
    setSnapshot(next);
  }, []);

  // Refresh generation per owner binding — a superseded refresh (or one
  // belonging to a dead owner) commits nothing anywhere.
  const refreshSeqRef = useRef(0);
  // Lazy-refresh dedup: unknown ids already reported for THIS owner
  // generation — reset only on owner switch (the hydration effect).
  const lazyReportedRef = useRef<Set<string>>(new Set());
  const [refreshState, setRefreshState] = useState<'idle' | 'refreshing' | 'failed'>('idle');
  const refreshStateKeyRef = useRef(ownerKey);

  const runRefresh = useCallback(
    (key: string, forUserId: string): Promise<void> => {
      if (!auth) return Promise.resolve();
      // Owner-liveness FIRST (audit round 5): the render-ref comparison
      // at the public callback cannot see a session rotation that has
      // not yet re-rendered the provider — ownerKeyRef still holds the
      // rotated-away key, so that guard passes while the auth
      // controller already reports the new generation. isOwnerLive
      // consults the LIVE controller. This check precedes EVERYTHING:
      // the seq increment itself is state attributable to the caller —
      // a stale fire must not even invalidate the live generation's
      // in-flight refresh oracle — and of course no refreshState
      // mutation and no network request.
      if (!isOwnerLive(key)) return Promise.resolve();
      const seq = ++refreshSeqRef.current;
      /** The commit oracle — owner alive AND this refresh still the latest. */
      const live = () => seq === refreshSeqRef.current && isOwnerLive(key);
      if (refreshStateKeyRef.current === key) setRefreshState('refreshing');
      return auth
        .authedRequest((bearer) => api.list(bearer))
        .then(async (response) => {
          if (!live()) return;
          // The server returns seeds + customs; seeds are bundled-
          // authoritative client-side (immutable by contract), so only
          // owned entries feed the dynamic catalog.
          const customs: CachedCategory[] = response.items
            .filter((item) => item.ownerId != null)
            .map((item) => ({
              stableId: item.stableId,
              name: item.name,
              updatedAt: item.updatedAt,
            }));
          // Durable + in-memory are the SAME commit decision: the
          // persist evaluates the oracle inside the partition lock,
          // and the in-memory commit happens only when the oracle
          // still holds afterwards. A persist failure degrades the
          // refresh honestly: memory still commits (the data IS fresh
          // — durability is best-effort) but the failure surfaces in
          // refreshState so a persist-broken device is observable
          // rather than silently cacheless.
          const persisted = await cacheStore.persist(forUserId, customs, live);
          if (!live()) return;
          commitSnapshot({ key, status: 'ready', customs });
          // NOTE: the lazy-report dedup set is deliberately NOT cleared
          // here — it is scoped to the OWNER generation, not to a
          // refresh. An id still unknown right after a fresh refresh is
          // simply unknown: re-firing would fetch-loop forever (the
          // observation effect re-fires on every catalog commit).
          // Future staleness evidences itself through NEW unknown ids.
          if (refreshStateKeyRef.current === key) {
            setRefreshState(persisted ? 'idle' : 'failed');
          }
        })
        .catch(() => {
          // Refresh failure is NOT a catalog failure — the cached state
          // stays exactly as it was (stale-but-honest); only the
          // posture records it. Unknown-id fallback remains the honest
          // degradation surface.
          if (!live()) return;
          if (refreshStateKeyRef.current === key) setRefreshState('failed');
        });
    },
    [api, auth, cacheStore, commitSnapshot, isOwnerLive],
  );
  const runRefreshRef = useRef(runRefresh);
  runRefreshRef.current = runRefresh;

  // Hydration — owner-keyed: reset to seeds-only instantly (never
  // expose the previous owner's catalog), load THIS owner's durable
  // cache, commit it, then refresh in the background.
  useEffect(() => {
    refreshStateKeyRef.current = ownerKey;
    setRefreshState('idle');
    lazyReportedRef.current = new Set();
    refreshSeqRef.current += 1; // kill any in-flight refresh of the previous binding
    if (userId == null || !auth) {
      commitSnapshot(SEEDS_ONLY(ownerKey));
      return;
    }
    const key = ownerKey;
    const forUserId = userId;
    commitSnapshot({ key, status: 'loading', customs: [] });
    let cancelled = false;
    cacheStore.claim(forUserId);
    void cacheStore.load(forUserId).then((read) => {
      if (cancelled || !isOwnerLive(key)) return;
      // Cache-first render: whatever the read found — including
      // corrupt/empty (→ zero customs) — commits now; corruption is
      // never repaired by fabrication, the next successful refresh
      // rewrites the partition.
      commitSnapshot({ key, status: 'ready', customs: read.items });
      runRefreshRef.current(key, forUserId);
    });
    return () => {
      cancelled = true;
    };
    // Deps are ONLY the identity primitives — every other input is
    // ref-stabilized. object-identity deps here re-run the effect per
    // render, and each run commits a fresh snapshot object: a
    // self-feeding render loop (verified failure in the suite).
  }, [ownerKey, userId]);

  // What the CURRENT owner may see — key-tagged exactly like the
  // recipes lane: a key mismatch renders seeds-only, never the
  // previous owner's customs.
  const visible: CatalogSnapshot = snapshot.key === ownerKey ? snapshot : SEEDS_ONLY(ownerKey);

  const customsMap = useMemo(() => {
    const map = new Map<string, string>();
    for (const c of visible.customs) map.set(c.stableId, c.name);
    return map;
  }, [visible.customs]);

  const resolveCategory = useCallback(
    (id: CategoryId): CategoryResolution => {
      if (isSeedCategoryId(id)) return { kind: 'seed' };
      const name = customsMap.get(id);
      if (name != null) return { kind: 'custom', name };
      return { kind: 'unknown' };
    },
    [customsMap],
  );

  const refresh = useCallback((): Promise<void> => {
    if (userId == null) return Promise.resolve();
    // Generation binding (audit P1): `ownerKey` and `userId` are captured
    // from the SAME render — they always belong to one session generation,
    // never a mix of this session's key with a captured-in-closure userId
    // of another. A STALE callback (consumer fired it after an owner
    // switch or session rotation) verifies the generation is still the
    // live one BEFORE anything starts: zero network requests, zero
    // partition writes — the dead generation is inert end-to-end.
    const key = ownerKey;
    if (ownerKeyRef.current !== key) return Promise.resolve();
    return runRefreshRef.current(key, userId);
  }, [ownerKey, userId]);

  const observeCategoryId = useCallback(
    (id: CategoryId) => {
      // Generation guard (audit P1): a stale observation callback must
      // be fully inert — otherwise it would pollute the NEW generation's
      // dedup set with ids it never observed, suppressing legitimate
      // lazy refreshes. The guard precedes even the dedup mutation.
      if (ownerKeyRef.current !== ownerKey) return;
      // Lazy staleness trigger — seeds and known customs never fire;
      // unknowns fire ONCE per id per catalog generation (dedup set),
      // and only after the cache read settled: an unsettled catalog
      // must not fetch-storm on first paint.
      if (visible.status !== 'ready') return;
      if (isSeedCategoryId(id) || customsMap.has(id)) return;
      if (lazyReportedRef.current.has(id)) return;
      lazyReportedRef.current.add(id);
      void refresh();
    },
    [ownerKey, visible.status, customsMap, refresh],
  );

  const value = useMemo<CategoriesContextValue>(
    () => ({
      ownerKey,
      status: visible.status,
      customs: visible.customs,
      refreshState,
      resolveCategory,
      refresh,
      observeCategoryId,
    }),
    [
      ownerKey,
      visible.status,
      visible.customs,
      refreshState,
      resolveCategory,
      refresh,
      observeCategoryId,
    ],
  );

  return <CategoriesContext.Provider value={value}>{children}</CategoriesContext.Provider>;
}

export function useCategories(): CategoriesContextValue {
  const ctx = useContext(CategoriesContext);
  if (!ctx) throw new Error('useCategories must be used inside CategoriesProvider');
  return ctx;
}

/**
 * The single sanctioned label path (E5B.5): seed → localized bundled
 * label; custom → the owner's name verbatim; unknown → the neutral
 * `categories.unknown` fallback AND the lazy staleness report (the
 * observation is effect-scheduled — never a render-phase side effect).
 * Synchronous always: zero network in the render path.
 */
export function useCategoryLabel(id: CategoryId | undefined): string | null {
  const { t } = useI18n();
  const { resolveCategory, observeCategoryId, status } = useCategories();
  const resolution = id != null ? resolveCategory(id) : null;
  // Hooks run unconditionally — hook order never depends on the id.
  useEffect(() => {
    if (id != null && status === 'ready' && resolution?.kind === 'unknown') {
      observeCategoryId(id);
    }
  }, [id, status, resolution?.kind, observeCategoryId]);
  if (id == null || resolution == null) return null;
  if (resolution.kind === 'seed') {
    const key = seedCategoryLabelKey(id);
    return key ? t(key) : t('categories.unknown');
  }
  if (resolution.kind === 'custom') return resolution.name;
  return t('categories.unknown');
}
