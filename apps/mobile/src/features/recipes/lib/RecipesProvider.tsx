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
import { DEMO_RECIPES } from '../data/demo-recipes';
import {
  isLocalRecipe,
  isSyncedRecipe,
  localPhotoFileNames,
  type LocalRecipe,
  type OwnedRecipe,
  type Recipe,
} from '../data/local-recipe';
import {
  createLocalRecipeStore,
  type HydrationResult,
  type RecipeStore,
  type StoredRecipe,
} from './local-recipe-store';
import {
  createRemoteRecipeStore,
  RemoteRecipeStoreError,
  type RemoteOwner,
  type RemoteRecipeStoreDeps,
} from './remote-recipe-store';
import type { RecipesApi } from './sync-client';
import type { AuthStatus, OwnerContext, RequestOptions } from '@/features/auth/auth-controller';
import { useAuthOptional } from '@/features/auth/AuthProvider';
import { cleanupOrphanPhotos, deletePhotoFile } from './recipe-photos';

/**
 * Unified recipe collection — bundled demo recipes (read-only) plus the
 * user's OWNED recipes, resolved by owner (Phase 4C, design §6.2):
 *
 *  - guest            → LocalRecipeStore (AsyncStorage)
 *  - authenticated    → RemoteRecipeStore bound to {gen,sid,userId}
 *  - owner transition → NEW store instance (E4C.11): the collection is
 *                       reset to DEMO-only until the fresh hydrate
 *                       resolves — another owner's data is never shown
 *                       (never-merged collections).
 *
 * The store is memoized per {gen,sid,userId}: logout → re-login as the
 * same user still rebuilds it (gen rotated). Every async boundary inside
 * the store re-verifies the originating binding — a late settle can
 * never touch the new owner's state.
 *
 * On hydration failure the provider still serves demo content and marks
 * `status: 'error'` — writes are refused so persisted data can't be
 * clobbered after a bad read.
 */

export type RecipesStatus = 'loading' | HydrationResult['status'];

/** Sync posture surfaced to consumers — 'guest' covers the local store. */
export type SyncState = 'guest' | 'syncing' | 'synced' | 'offline-pending' | 'error';

/**
 * The slice of the auth stack the provider binds to — injectable so
 * tests can drive owner transitions without a full AuthController.
 */
export interface RecipesAuthSeam {
  status: AuthStatus;
  user: { id: string } | null;
  ownerContext(): OwnerContext | null;
  authedRequest<T>(run: (bearer: string) => Promise<T>, options?: RequestOptions): Promise<T>;
}

interface RecipesContextValue {
  status: RecipesStatus;
  /** Demo first, then owned — stable merge order. */
  recipes: Recipe[];
  /** Owned records (local drafts or synced records) in confirmed order. */
  localRecipes: OwnedRecipe[];
  /** Sync posture — 'guest' for the local store, else the remote pipeline. */
  syncState: SyncState;
  /** Records with an unresolved write — 0 for guests. */
  pendingCount: number;
  getRecipe(id: string | undefined): Recipe | undefined;
  /** Persist an owned recipe (create or update). Rejects on failure. */
  saveLocalRecipe(recipe: OwnedRecipe): Promise<StoredRecipe>;
  /**
   * Delete an owned recipe. The collection updates only after the store
   * confirms the write — a failed or ambiguous removal leaves state and
   * any local photo files untouched. On success, photo files not
   * referenced by any remaining recipe are deleted.
   */
  removeLocalRecipe(id: string): Promise<void>;
}

const RecipesContext = createContext<RecipesContextValue | null>(null);

export interface RecipesProviderProps extends PropsWithChildren {
  /** Test seam — bypasses owner resolution entirely. */
  store?: RecipeStore;
  /** Test seam — the bound auth slice (defaults to useAuthOptional). */
  auth?: RecipesAuthSeam | null;
  /** Test seam — spy-able factory (E4C.10). Called per owner binding. */
  storeFactory?: (owner: RemoteOwner | null) => RecipeStore;
  api?: RecipesApi;
  storage?: RemoteRecipeStoreDeps['storage'];
}

export function RecipesProvider({
  children,
  store: injectedStore,
  auth: injectedAuth,
  api,
  storage,
  storeFactory,
}: RecipesProviderProps) {
  const contextAuth = useAuthOptional();
  const auth = injectedAuth !== undefined ? injectedAuth : contextAuth;
  const authStatus: AuthStatus | 'none' = auth?.status ?? 'none';
  const authUserId = auth?.user?.id ?? null;

  // Originating {gen,sid,userId} — minted only on owner transitions
  // (ownerContext allocates an opSeq; keying on status+userId bounds it).
  // NOTE: the auth seam OBJECT may be recreated per render — deps are
  // the stable primitives only; the memo body reads the seam's live
  // ownerContext() at bind time.
  const ownerBinding = useMemo<RemoteOwner | null>(() => {
    const ctx = auth?.ownerContext() ?? null;
    if (!ctx) return null;
    return { gen: ctx.gen, sid: ctx.sid, userId: ctx.userId };
  }, [authStatus, authUserId]);
  // Primitive key — the memo below must NOT depend on object identity.
  const ownerKey = ownerBinding
    ? `${ownerBinding.gen}|${ownerBinding.sid}|${ownerBinding.userId}`
    : 'guest';

  // One store instance per owner binding — rebuilt on gen rotation.
  const store = useMemo<RecipeStore>(() => {
    if (injectedStore) return injectedStore;
    if (storeFactory) return storeFactory(ownerBinding);
    if (!ownerBinding || !auth) return createLocalRecipeStore(storage);
    const origin = ownerBinding;
    const seam = auth;
    return createRemoteRecipeStore({
      api,
      authedRequest: (run) => seam.authedRequest(run),
      isOwner: () => {
        const cur = seam.ownerContext();
        return (
          cur != null &&
          cur.gen === origin.gen &&
          cur.sid === origin.sid &&
          cur.userId === origin.userId
        );
      },
      owner: origin,
      storage,
    });
  }, [injectedStore, storeFactory, ownerKey]);

  const [status, setStatus] = useState<RecipesStatus>('loading');
  const [localRecipes, setLocalRecipes] = useState<OwnedRecipe[]>([]);
  const storeRef = useRef(store);
  storeRef.current = store;
  // The confirmed collection — the single source of truth. Mutated
  // ONLY at points where the store confirmed a write (hydration,
  // save, remove), never during render: a discarded concurrent render
  // can never roll it back, and concurrent mutations see each other
  // because the store serializes them in order.
  const confirmedRef = useRef<OwnedRecipe[]>([]);

  useEffect(() => {
    let cancelled = false;
    // Owner switch: the previous collection is NEVER shown under the new
    // owner — reset to DEMO-only until the fresh hydrate resolves.
    confirmedRef.current = [];
    setLocalRecipes([]);
    setStatus('loading');
    store.hydrate().then((result) => {
      if (cancelled) return;
      confirmedRef.current = result.recipes;
      setStatus(result.status);
      setLocalRecipes(result.recipes);
      // Orphan cleanup runs ONLY for the local (guest) store on a clean
      // hydration — a remote hydrate must never reap guest photo files,
      // and error/corrupt/timeout can never prove committed data. Safe
      // against drafts: the form waits for status !== 'loading' before
      // starting one.
      if (ownerBinding == null && (result.status === 'ready' || result.status === 'empty')) {
        const keep = new Set(result.recipes.flatMap((r) => localPhotoFileNames(r)));
        cleanupOrphanPhotos(keep);
      }
    });
    return () => {
      cancelled = true;
    };
  }, [store]);

  const pendingCount = useMemo(
    () => localRecipes.filter((r) => isSyncedRecipe(r) && r.pendingSync === true).length,
    [localRecipes],
  );

  const syncState: SyncState =
    ownerBinding == null
      ? 'guest'
      : status === 'loading'
        ? 'syncing'
        : status === 'error' || status === 'corrupt' || status === 'timeout'
          ? 'error'
          : pendingCount > 0
            ? 'offline-pending'
            : 'synced';

  const saveLocalRecipe = useCallback(async (recipe: OwnedRecipe) => {
    // The originating store is captured BEFORE the await — a late
    // resolution can only land if it still owns state (P1: an owner
    // switch mid-write must see no state merge and no file cleanup).
    const store = storeRef.current;
    // The confirmed record this save replaces — its dropped photo
    // files leave only after the write commits.
    const before = confirmedRef.current.find((r) => r.id === recipe.id);
    const saved = await store.save(recipe);
    if (storeRef.current !== store) {
      // Another owner took over while the write settled — the result
      // belongs to the dead binding; provider state and local photo
      // files stay exactly as the NEW owner found them.
      throw new RemoteRecipeStoreError('stale-owner', 'operation superseded by an owner change');
    }
    const current = confirmedRef.current;
    const exists = current.some((r) => r.id === saved.id);
    const next = exists ? current.map((r) => (r.id === saved.id ? saved : r)) : [...current, saved];
    confirmedRef.current = next;
    setLocalRecipes(next);
    // Photo files dropped by this edit are deleted only when NO
    // confirmed recipe still references them — another recipe may
    // share the file (over-keeping is safe: orphan cleanup reaps
    // unreferenced files on hydration).
    const stillUsed = new Set(next.flatMap((r) => localPhotoFileNames(r)));
    (before ? localPhotoFileNames(before) : []).forEach((fileName) => {
      if (!stillUsed.has(fileName)) deletePhotoFile(fileName);
    });
    return saved;
  }, []);

  const removeLocalRecipe = useCallback(async (id: string) => {
    // Same binding rule as save: capture the store, re-validate before
    // ANY state or file mutation after the await.
    const store = storeRef.current;
    await store.remove(id);
    if (storeRef.current !== store) {
      throw new RemoteRecipeStoreError('stale-owner', 'operation superseded by an owner change');
    }
    // The write is confirmed — files the removed recipe owned can leave
    // once no remaining confirmed recipe still references them.
    const removed = confirmedRef.current.find((r) => r.id === id);
    const next = confirmedRef.current.filter((r) => r.id !== id);
    const stillUsed = new Set(next.flatMap((r) => localPhotoFileNames(r)));
    confirmedRef.current = next;
    setLocalRecipes(next);
    (removed ? localPhotoFileNames(removed) : []).forEach((fileName) => {
      if (!stillUsed.has(fileName)) deletePhotoFile(fileName);
    });
  }, []);

  const getRecipe = useCallback(
    (id: string | undefined): Recipe | undefined => {
      if (id == null) return undefined;
      return DEMO_RECIPES.find((r) => r.id === id) ?? localRecipes.find((r) => r.id === id);
    },
    [localRecipes],
  );

  const value = useMemo<RecipesContextValue>(
    () => ({
      status,
      recipes: [...DEMO_RECIPES, ...localRecipes],
      localRecipes,
      syncState,
      pendingCount,
      getRecipe,
      saveLocalRecipe,
      removeLocalRecipe,
    }),
    [status, localRecipes, syncState, pendingCount, getRecipe, saveLocalRecipe, removeLocalRecipe],
  );
  return <RecipesContext.Provider value={value}>{children}</RecipesContext.Provider>;
}

export function useRecipes(): RecipesContextValue {
  const ctx = useContext(RecipesContext);
  if (!ctx) throw new Error('useRecipes must be used inside RecipesProvider');
  return ctx;
}

/**
 * Non-throwing variant — returns null outside a RecipesProvider so
 * downstream providers (favorites) can degrade to demo-only semantics.
 */
export function useRecipesOptional(): Pick<
  RecipesContextValue,
  'getRecipe' | 'saveLocalRecipe'
> | null {
  const ctx = useContext(RecipesContext);
  return ctx;
}

export { isLocalRecipe };
export type { LocalRecipe };
