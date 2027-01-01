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
import {
  applyWriteDelta,
  classifyMutationError,
  type CategoryMutationResult,
  type CategoryWriteDelta,
} from './categories-mutations';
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
  /**
   * Online-only custom-category mutations (Phase 5.1c, design D3) —
   * NEVER queued, NEVER optimistic: success means the server confirmed
   * and the catalog write-through committed atomically; any failure
   * produces zero local effect. One mutation at a time per owner
   * generation (double-submit guard); a dead generation is inert
   * end-to-end.
   */
  createCategory(name: string): Promise<CategoryMutationResult>;
  renameCategory(stableId: string, name: string): Promise<CategoryMutationResult>;
  deleteCategory(stableId: string, reassignTo: string): Promise<CategoryMutationResult>;
  /** True while a mutation of the CURRENT owner generation is in
   * flight — UIs disable every mutation affordance on it. */
  categoryMutationBusy: boolean;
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

  // ── Online-only mutations (Phase 5.1c) ─────────────────────────
  // In-flight tracking: `{id, key}` — the id tag matters because a
  // zombie mutation of a DEAD generation must neither block nor clear
  // the busy state of the LIVE generation's own mutation (rotation
  // mid-flight). A mutation of another key never blocks: its oracle
  // is dead, it can commit nothing anywhere.
  const activeMutationRef = useRef<{ id: number; key: string } | null>(null);
  const mutationIdSeqRef = useRef(0);
  const [mutationBusyKey, setMutationBusyKey] = useState<string | null>(null);

  /**
   * The mutation engine — one generic pipeline for create/rename/
   * delete:
   *  1. Owner-liveness of the LIVE auth controller FIRST (same audit
   *     round-5 discipline as runRefresh — a render-stale callback
   *     must not even start).
   *  2. Single-flight per owner generation + catalog-readiness gate:
   *     write-through needs the committed catalog as its basis, so a
   *     mutation cannot start before the first cache read settled.
   *  3. `execute` runs through authedRequest — token refresh/session
   *     expiry stay inside the existing auth machinery, untouched.
   *  4. SUCCESS write-through: the mutation becomes the NEWEST catalog
   *     generation (refreshSeq bump) so no in-flight refresh — whose
   *     list response may predate the mutation server-side — can
   *     overwrite the confirmed delta. The delta applies by stableId
   *     onto the CURRENT committed customs, durable persist evaluates
   *     the oracle inside the partition lock exactly like a refresh,
   *     and the in-memory commit is one atomic snapshot swap.
   *  5. ANY failure: zero state mutation, zero durable bytes — the
   *     error classifies into the typed honesty vocabulary. Nothing
   *     is ever queued or optimistically shown (invariant 6).
   */
  const runMutation = useCallback(
    async (
      key: string,
      forUserId: string,
      execute: (bearer: string) => Promise<CategoryWriteDelta>,
    ): Promise<CategoryMutationResult> => {
      if (!auth) return { kind: 'stale' };
      if (!isOwnerLive(key)) return { kind: 'stale' };
      const active = activeMutationRef.current;
      if (active != null && active.key === key) return { kind: 'busy' };
      if (snapshotRef.current.status !== 'ready') return { kind: 'busy' };
      const id = ++mutationIdSeqRef.current;
      activeMutationRef.current = { id, key };
      setMutationBusyKey(key);
      try {
        const delta = await auth.authedRequest(execute);
        // Owner revalidation IMMEDIATELY after the await and BEFORE
        // the generation claim: the increment itself is state
        // attributable to the caller — it invalidates every in-flight
        // refresh oracle, including the LIVE generation's. A stale
        // response of a dead generation must never even invalidate
        // the new owner's refresh, let alone write anything.
        if (!isOwnerLive(key)) return { kind: 'stale' };
        // The server CONFIRMED — the commit decision from here is
        // OWNER-ONLY, never refresh-generation-dependent. Causality:
        // any refresh starting after this point fetches its list after
        // the confirmation landed server-side, so a successful one
        // carries newer-or-equal truth and the delta converges onto it
        // harmlessly (stableId-keyed upsert/remove); a FAILED one
        // changes nothing — the confirmed delta remains the newest
        // available truth and MUST commit: dropping it here would
        // strand the catalog behind a change the server already
        // applied, with 'stale' lying to the user about a confirmed
        // mutation (audit round 2). The generation bump still happens —
        // its job is the opposite direction: invalidating every
        // PRE-confirmation in-flight refresh so a stale list can never
        // overwrite this newer truth. The one bounded imperfection: a
        // cross-device write newer than this confirmation can be
        // overwritten by the delta until the next refresh reconverges —
        // accepted residual, self-healing by design.
        refreshSeqRef.current += 1;
        const live = () => isOwnerLive(key);
        if (!live()) return { kind: 'stale' };
        const next = applyWriteDelta(snapshotRef.current.customs, delta);
        const persisted = await cacheStore.persist(forUserId, next, live);
        if (!live()) return { kind: 'stale' };
        commitSnapshot({ key, status: 'ready', customs: next });
        if (!persisted && refreshStateKeyRef.current === key) setRefreshState('failed');
        return { kind: 'success' };
      } catch (err) {
        return { kind: 'error', error: classifyMutationError(err) };
      } finally {
        if (activeMutationRef.current?.id === id) {
          activeMutationRef.current = null;
          setMutationBusyKey(null);
        }
      }
    },
    [auth, cacheStore, commitSnapshot, isOwnerLive],
  );
  const runMutationRef = useRef(runMutation);
  runMutationRef.current = runMutation;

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
    // Claim + read are serialized inside the partition lock by the
    // store itself (audit round 3): the read can never bypass a
    // pending write of this partition, and the owner oracle is
    // revalidated at lock acquisition — a rotation landing while the
    // load waits produces zero claim, zero read.
    void cacheStore
      .load(forUserId, () => isOwnerLive(key))
      .then((read) => {
        if (cancelled || !isOwnerLive(key)) return;
        if (read.status === 'stale-owner') return;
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

  /**
   * Public mutation entries — same generation-binding discipline as
   * `refresh`: key and userId are captured from the SAME render, and a
   * stale callback verifies the generation is still live before
   * anything starts. The server contract trims names; the client sends
   * the canonical trimmed value verbatim.
   */
  const createCategory = useCallback(
    (name: string): Promise<CategoryMutationResult> => {
      if (userId == null) return Promise.resolve({ kind: 'stale' });
      const key = ownerKey;
      if (ownerKeyRef.current !== key) return Promise.resolve({ kind: 'stale' });
      const trimmed = name.trim();
      return runMutationRef.current(key, userId, (bearer) =>
        api.create(bearer, trimmed).then(({ category }) => ({
          op: 'upsert',
          stableId: category.stableId,
          name: category.name,
          updatedAt: category.updatedAt,
        })),
      );
    },
    [ownerKey, userId, api],
  );

  const renameCategory = useCallback(
    (stableId: string, name: string): Promise<CategoryMutationResult> => {
      if (userId == null) return Promise.resolve({ kind: 'stale' });
      const key = ownerKey;
      if (ownerKeyRef.current !== key) return Promise.resolve({ kind: 'stale' });
      const trimmed = name.trim();
      return runMutationRef.current(key, userId, (bearer) =>
        api.rename(bearer, stableId, trimmed).then(({ category }) => ({
          op: 'upsert',
          stableId: category.stableId,
          name: category.name,
          updatedAt: category.updatedAt,
        })),
      );
    },
    [ownerKey, userId, api],
  );

  const deleteCategory = useCallback(
    (stableId: string, reassignTo: string): Promise<CategoryMutationResult> => {
      if (userId == null) return Promise.resolve({ kind: 'stale' });
      const key = ownerKey;
      if (ownerKeyRef.current !== key) return Promise.resolve({ kind: 'stale' });
      return runMutationRef.current(key, userId, async (bearer) => {
        await api.remove(bearer, stableId, reassignTo);
        return { op: 'remove', stableId };
      });
    },
    [ownerKey, userId, api],
  );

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
      createCategory,
      renameCategory,
      deleteCategory,
      categoryMutationBusy: mutationBusyKey === ownerKey,
    }),
    [
      ownerKey,
      visible.status,
      visible.customs,
      refreshState,
      resolveCategory,
      refresh,
      observeCategoryId,
      createCategory,
      renameCategory,
      deleteCategory,
      mutationBusyKey,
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
