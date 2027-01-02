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
  type HydrationCause,
  type HydrationResult,
  type RecipeStore,
  type StoredRecipe,
} from './local-recipe-store';
import {
  createRemoteRecipeStore,
  RemoteRecipeStoreError,
  type PendingPhotoOp,
  type RemoteOwner,
  type RemoteRecipeStore,
  type RemoteRecipeStoreDeps,
} from './remote-recipe-store';
import type { RecipesApi } from './sync-client';
import {
  useMigrationController,
  type MigrationSurface,
} from '@/features/sync/use-migration-controller';
import type { AuthStatus, OwnerContext, RequestOptions } from '@/features/auth/auth-controller';
import { useAuthOptional } from '@/features/auth/AuthProvider';
import { deletePhotoFile } from './recipe-photos';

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
  /**
   * Session binding token (`gen|sid|userId`, 'guest' for the local
   * store). Async user gestures (the photo picker round-trip spans
   * several awaits) capture it at start and re-validate before every
   * dispatch: a selection minted under a previous session must never
   * dispatch against a NEW owner's store after logout/re-login.
   */
  ownerKey: string;
  /**
   * Live oracle for async gesture continuations: true iff the session
   * key captured when the gesture started still matches the CURRENT
   * owner binding. Reads the provider-level binding at call time —
   * independent of the calling component's lifecycle: a continuation
   * whose editor unmounted mid-gesture (the photo picker round-trip
   * spans several awaits) still revalidates against the live session
   * here, and dies after a logout/re-login instead of dispatching
   * against the NEW owner's store. Live as long as this provider is
   * mounted — it outlives every editor; on full app teardown the
   * process itself is going away.
   */
  isOwnerSessionLive(sessionKey: string): boolean;
  /**
   * User-facing refresh (Phase 5.1b pull-to-refresh): re-runs the
   * store's hydration — the ONLY sanctioned refresh semantics of the
   * recipes lane — and commits the result under the SAME generation
   * guard as the binding effect. Unlike the binding effect it never
   * pre-resets to 'loading': the collection stays warm while the
   * refresh is in flight, and a superseded result (owner switched
   * mid-refresh) commits nothing. Concurrent hydration is safe by the
   * store's own generation discipline (3E listSeq generalized).
   */
  refresh(): Promise<void>;
  status: RecipesStatus;
  /**
   * Typed cause of the CURRENT hydration failure (Phase 5.2 §3.6) —
   * forwarded verbatim from the store result, never inferred. Present
   * only while the committed status is a failure; the rejection copy
   * of every write-refusal surface (favorites §3.6) is driven
   * exclusively by this discriminator together with `status`.
   */
  hydrationCause: HydrationCause | null;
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
   * Delete an owned recipe. `baseRev` is the revision the caller
   * confirmed deleting (captured when the confirmation UI opened) —
   * fenced end-to-end so a record that moved mid-confirmation conflicts
   * instead of deleting a newer rev. When omitted, the rev is resolved
   * from the bound collection at call time. The collection updates only
   * after the store confirms the write — a failed or ambiguous removal
   * leaves state and any local photo files untouched. On success, photo
   * files not referenced by any remaining recipe are deleted.
   */
  removeLocalRecipe(id: string, baseRev?: number): Promise<void>;
  /** True while a persisted unconfirmed write intent exists for the record. */
  hasPendingWrite(id: string): boolean;
  /**
   * Re-dispatch the persisted uncertain write, fenced with its ORIGINAL
   * baseRev — never rebased; a record that moved since conflicts honestly.
   * Same binding guarantees as `saveLocalRecipe`/`removeLocalRecipe`.
   */
  retryPendingWrite(id: string): Promise<StoredRecipe | void>;
  /**
   * Drop the persisted intent and unblock the record — LOCAL only.
   * Does NOT cancel anything server-side: a late commit may still land
   * and surface on the next pull. The caller warns the user of this.
   */
  discardPendingWrite(id: string): Promise<void>;
  /**
   * Migration surface (Phase 4D.7) — consent/progress/pending-creates
   * derived from the real engine sharing this provider's remote store.
   * `status:'unavailable'` for guests and non-remote stores.
   */
  migration: MigrationSurface;
  /**
   * Surfaced durable state of every photo intent (Phase 4F.2) — polled
   * from the bound remote store; empty for guests. Ops settle inside
   * the store's serialized queue with no user interaction, so this
   * state is the ONLY way the UI observes them (design §3.5/D4).
   */
  photoOps: PendingPhotoOp[];
  /**
   * Immediate photo ops on synced records (Phase 4F.2, D1) — never
   * tied to the editor's Save. Same binding discipline as writes: the
   * originating store is captured before the await and re-validated
   * before ANY state mutation; a dead owner commits nothing local.
   * Guests reject `'invalid'` — synced records never exist there.
   */
  addSyncedPhoto(input: { recipeId: string; photoId: string; fileName: string }): Promise<void>;
  removeSyncedPhoto(input: { recipeId: string; photoId: string }): Promise<void>;
  /** P2.4 — synchronous in-memory veto + durable cancellation. */
  cancelPhotoOp(recipeId: string, photoId: string): Promise<{ durable: boolean }>;
  /** Explicit re-drive of an uncertain/cancelled op — stable photoId. */
  retryPhotoOp(recipeId: string, photoId: string, expectedRevision?: number): Promise<void>;
  /** LOCAL consume — probes once so a late landing surfaces honestly. */
  discardPhotoOp(recipeId: string, photoId: string): Promise<{ remotePhotoPresent: boolean }>;
  /** P2.1 — user-authorized re-fence of every held op of the recipe. */
  resumeHeldPhotoOps(recipeId: string): Promise<void>;
  /** LOCAL consume of every held op of the recipe — zero traffic. */
  discardHeldPhotoOps(recipeId: string): Promise<void>;
  /** P2.4 — explicit authorization of recovery-pending ops (global). */
  resumePhotoOps(recipeId?: string): Promise<void>;
}

const RecipesContext = createContext<RecipesContextValue | null>(null);

/** Confirmed collection bound to the ownerKey that produced it. */
interface BoundCollection {
  key: string;
  status: RecipesStatus;
  recipes: OwnedRecipe[];
  /** Typed hydration-failure cause — null on any non-error commit. */
  cause: HydrationCause | null;
}

export interface RecipesProviderProps extends PropsWithChildren {
  /** Test seam — bypasses owner resolution entirely. */
  store?: RecipeStore;
  /** Test seam — the bound auth slice (defaults to useAuthOptional). */
  auth?: RecipesAuthSeam | null;
  /** Test seam — spy-able factory (E4C.10). Called per owner binding. */
  storeFactory?: (owner: RemoteOwner | null) => RecipeStore;
  api?: RecipesApi;
  storage?: RemoteRecipeStoreDeps['storage'];
  /** Test seam — migration photo deps (`null` disables photo transfer). */
  migrationPhotoDeps?: Parameters<typeof useMigrationController>[0]['photoDeps'];
  /** Test seam — migration engine factory override. */
  migrationEngineFactory?: Parameters<typeof useMigrationController>[0]['engineFactory'];
  /** Test seam — migration poll interval override (ms). */
  migrationPollIntervalMs?: number;
  /** Test seam — photo-ops observer poll interval override (ms, 4F.2). */
  photoOpsPollIntervalMs?: number;
}

export function RecipesProvider({
  children,
  store: injectedStore,
  auth: injectedAuth,
  api,
  storage,
  storeFactory,
  migrationPhotoDeps,
  migrationEngineFactory,
  migrationPollIntervalMs,
  photoOpsPollIntervalMs,
}: RecipesProviderProps) {
  const contextAuth = useAuthOptional();
  const auth = injectedAuth !== undefined ? injectedAuth : contextAuth;

  // Originating {gen,sid,userId} — read EVERY render: a same-user
  // session rotation changes gen/sid while status and userId stay
  // identical, so no dependency list can be trusted to catch it (P1:
  // render-time owner isolation). ownerContext() mints a monotonic
  // opSeq per call — burning numbers per render is harmless.
  const ownerCtx = auth?.ownerContext() ?? null;
  const ownerBinding: RemoteOwner | null =
    ownerCtx != null ? { gen: ownerCtx.gen, sid: ownerCtx.sid, userId: ownerCtx.userId } : null;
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

  const migration = useMigrationController({
    ownerKey,
    userId: ownerBinding?.userId ?? null,
    auth: auth ?? null,
    store,
    storage,
    ...(migrationPhotoDeps !== undefined ? { photoDeps: migrationPhotoDeps } : {}),
    ...(migrationEngineFactory ? { engineFactory: migrationEngineFactory } : {}),
    ...(migrationPollIntervalMs != null ? { pollIntervalMs: migrationPollIntervalMs } : {}),
  });

  const storeRef = useRef(store);
  storeRef.current = store;
  const ownerKeyRef = useRef(ownerKey);
  ownerKeyRef.current = ownerKey;
  const authRef = useRef(auth);
  authRef.current = auth;
  // Stable identity + call-time read: closures captured by async
  // gestures outlive their render and must consult the LIVE binding.
  // The oracle reads the AUTH CONTROLLER at invocation time (P2 oracle,
  // PR#58): the render-ref alone answers true for a dead session when
  // the controller has already rotated but the provider has not
  // re-rendered yet. Both rails must agree — the render-ref still
  // fences the case where the controller is live but this provider
  // instance is itself superseded.
  const isOwnerSessionLive = useCallback((sessionKey: string) => {
    if (ownerKeyRef.current !== sessionKey) return false;
    const seam = authRef.current;
    const cur = seam?.ownerContext() ?? null;
    const liveKey = cur != null ? `${cur.gen}|${cur.sid}|${cur.userId}` : 'guest';
    return liveKey === sessionKey;
  }, []);
  // The confirmed collection — tagged with the ownerKey it belongs to.
  // State is mutated ONLY at points where the store confirmed a write
  // (hydration, save, remove, store-applied error state), never during
  // render: a discarded concurrent render can never roll it back.
  const [bound, setBound] = useState<BoundCollection>({
    key: ownerKey,
    status: 'loading',
    recipes: [],
    cause: null,
  });
  const boundRef = useRef<BoundCollection>(bound);
  const commitBound = useCallback(
    (
      key: string,
      status: RecipesStatus,
      recipes: OwnedRecipe[],
      cause: HydrationCause | null = null,
    ) => {
      const next: BoundCollection = { key, status, recipes, cause };
      boundRef.current = next;
      setBound(next);
    },
    [],
  );

  // What the CURRENT owner may see — the previous owner's collection is
  // never exposed, even for the render(s) before the hydrate effect
  // commits (P1: a key mismatch renders loading + demo-only).
  const status: RecipesStatus = bound.key === ownerKey ? bound.status : 'loading';
  const localRecipes: OwnedRecipe[] = bound.key === ownerKey ? bound.recipes : [];
  // Same key fencing as the collection — a previous owner's failure
  // cause is never exposed under the new binding.
  const hydrationCause: HydrationCause | null = bound.key === ownerKey ? bound.cause : null;

  useEffect(() => {
    let cancelled = false;
    // Owner switch: the committed view resets under THIS owner's key —
    // render already hid the stale collection via the key tag.
    commitBound(ownerKey, 'loading', []);
    store.hydrate().then((result) => {
      if (cancelled) return;
      // A superseded hydration is a typed NON-error outcome (5.2 §3.6):
      // the newer hydration owns the committed state — ignored entirely,
      // never committed, never a notice.
      if (result.status === 'superseded') return;
      commitBound(
        ownerKey,
        result.status,
        result.recipes,
        result.status === 'error' ? (result.cause ?? null) : null,
      );
      // Retention-first (Rev 4D.5): the hydrate-time orphan sweep is
      // RETIRED — no automatic physical deletion exists anywhere. The
      // only deleter is the user-initiated "Manage local photos" flow
      // (4D.8), gated by the full verified-eligibility predicate.
    });
    return () => {
      cancelled = true;
    };
  }, [store]);

  const refresh = useCallback(async () => {
    // Generation check BEFORE entering the store (audit P1.2): a stale
    // callback captured before a session rotation must be fully inert —
    // zero store invocations, because even a read-path entry has side
    // effects (hydrate's loadCache CLAIMS the partition unconditionally,
    // stealing it from the live generation). The settle-time check below
    // remains as the second fence for rotations landing mid-flight.
    const key = ownerKey;
    if (ownerKeyRef.current !== key) return;
    // Warm path when the store offers it (audit P1.1): the remote
    // store's refresh preserves live operations instead of applying
    // boot recovery semantics to them. Ledger-less lanes (the guest
    // local store) fall back to hydrate — safe there because no op
    // identity ledger exists to orphan.
    const result = await (store.refresh ? store.refresh() : store.hydrate());
    if (ownerKeyRef.current !== key) return;
    // Superseded is never committed (5.2 §3.6) — the surviving
    // hydration's result owns the state.
    if (result.status === 'superseded') return;
    commitBound(
      key,
      result.status,
      result.recipes,
      result.status === 'error' ? (result.cause ?? null) : null,
    );
  }, [store, ownerKey, commitBound]);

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

  // A rejection may still carry store-applied server state (409-carried
  // record, pendingSync marking): when the originating store still owns
  // the binding, publish it so conflicted/pendingSync flags reach
  // consumers — the rejection itself is preserved for UI messaging. A
  // dead owner gets nothing but the rejection.
  const settleRejection = useCallback(
    (store: RecipeStore, e: unknown) => {
      if (storeRef.current === store && e instanceof RemoteRecipeStoreError && e.collection) {
        commitBound(ownerKeyRef.current, e.collection.length > 0 ? 'ready' : 'empty', e.collection);
      }
    },
    [commitBound],
  );

  /**
   * Narrow a store to the remote implementation — photo ops exist only
   * there. Structural check: the local guest store simply lacks them.
   */
  const asRemote = useCallback(
    (store: RecipeStore): RemoteRecipeStore | null =>
      typeof (store as RemoteRecipeStore).addSyncedPhoto === 'function'
        ? (store as RemoteRecipeStore)
        : null,
    [],
  );

  /**
   * Fold the store's confirmed cache + photo intents into provider
   * state (Phase 4F.2). Photo ops settle inside the store's serialized
   * queue — possibly long after the initiating screen unmounted (D4)
   * or after a restart-recovered authorization — so observation cannot
   * rely on the op's own promise. Both the poll and the post-op
   * commits funnel through here: commits happen only while the
   * originating store still owns the binding, and only when the
   * content actually changed (cheap serialized keys — collections are
   * small), so idle polling costs no renders.
   */
  const [photoOps, setPhotoOps] = useState<PendingPhotoOp[]>([]);
  const photoOpsKeyRef = useRef('');
  const refreshFromStore = useCallback(
    (store: RecipeStore) => {
      const remote = asRemote(store);
      if (remote == null) return;
      if (storeRef.current !== store) return;
      const ops = remote.pendingPhotoOps();
      const opsKey = JSON.stringify(ops);
      if (opsKey !== photoOpsKeyRef.current) {
        photoOpsKeyRef.current = opsKey;
        setPhotoOps(ops);
      }
      if (boundRef.current.key !== ownerKeyRef.current) return;
      const snap = remote.snapshotRecipes();
      const current = boundRef.current.recipes;
      const changed =
        snap.length !== current.length ||
        snap.some((r, i) => {
          const b = current[i];
          return (
            b == null ||
            b.id !== r.id ||
            (b as { rev?: number }).rev !== r.rev ||
            b.updatedAt !== r.updatedAt ||
            JSON.stringify(b.photos) !== JSON.stringify(r.photos) ||
            (b as { pendingSync?: boolean }).pendingSync !== r.pendingSync ||
            (b as { conflicted?: boolean }).conflicted !== r.conflicted
          );
        });
      if (changed) {
        commitBound(ownerKeyRef.current, snap.length > 0 ? 'ready' : 'empty', snap);
      }
    },
    [asRemote, commitBound],
  );

  // Polling observer — same cadence discipline as the migration
  // controller. Only remote stores produce anything; guests skip.
  useEffect(() => {
    const store = storeRef.current;
    if (asRemote(store) == null) {
      if (photoOpsKeyRef.current !== '') {
        photoOpsKeyRef.current = '';
        setPhotoOps([]);
      }
      return;
    }
    const tick = () => refreshFromStore(store);
    tick();
    const id = setInterval(tick, photoOpsPollIntervalMs ?? 750);
    return () => clearInterval(id);
  }, [store, asRemote, refreshFromStore, photoOpsPollIntervalMs]);

  const saveLocalRecipe = useCallback(
    async (recipe: OwnedRecipe) => {
      // The originating store is captured BEFORE the await — a late
      // resolution can only land if it still owns state (P1: an owner
      // switch mid-write must see no state merge and no file cleanup).
      const store = storeRef.current;
      // The confirmed record this save replaces — its dropped photo
      // files leave only after the write commits.
      const before = boundRef.current.recipes.find((r) => r.id === recipe.id);
      let saved: StoredRecipe;
      try {
        saved = await store.save(recipe);
      } catch (e) {
        settleRejection(store, e);
        throw e;
      }
      if (storeRef.current !== store) {
        // Another owner took over while the write settled — the result
        // belongs to the dead binding; provider state and local photo
        // files stay exactly as the NEW owner found them.
        throw new RemoteRecipeStoreError('stale-owner', 'operation superseded by an owner change');
      }
      const current = boundRef.current.recipes;
      const exists = current.some((r) => r.id === saved.id);
      const next = exists
        ? current.map((r) => (r.id === saved.id ? saved : r))
        : [...current, saved];
      commitBound(ownerKeyRef.current, 'ready', next);
      // References dropped by this edit are released only when NO
      // confirmed recipe still references the file — another recipe may
      // share it. Retention-first: the physical file is never deleted
      // here (reference-removal only, §7.2).
      const stillUsed = new Set(next.flatMap((r) => localPhotoFileNames(r)));
      (before ? localPhotoFileNames(before) : []).forEach((fileName) => {
        if (!stillUsed.has(fileName)) deletePhotoFile(fileName);
      });
      return saved;
    },
    [commitBound, settleRejection],
  );

  const removeLocalRecipe = useCallback(
    async (id: string, confirmedRev?: number) => {
      // Same binding rule as save: capture the store, re-validate before
      // ANY state or file mutation after the await.
      const store = storeRef.current;
      // The rev the user CONFIRMED deleting — passed explicitly by the
      // confirmation UI (captured at dialog open); when absent, resolved
      // from the bound collection at call time. Either way it is fenced
      // end-to-end through the store queue and the API (P1: a queued
      // write landing first conflicts, never silently rebases).
      const target = boundRef.current.recipes.find((r) => r.id === id);
      const baseRev =
        confirmedRev ?? (target != null && isSyncedRecipe(target) ? target.rev : undefined);
      try {
        await store.remove(id, baseRev);
      } catch (e) {
        settleRejection(store, e);
        throw e;
      }
      if (storeRef.current !== store) {
        throw new RemoteRecipeStoreError('stale-owner', 'operation superseded by an owner change');
      }
      // The write is confirmed — references the removed recipe owned
      // are released once no remaining confirmed recipe still uses them
      // (the physical file is retained — reference-removal only, §7.2).
      const removed = boundRef.current.recipes.find((r) => r.id === id);
      const next = boundRef.current.recipes.filter((r) => r.id !== id);
      commitBound(ownerKeyRef.current, next.length > 0 ? 'ready' : 'empty', next);
      const stillUsed = new Set(next.flatMap((r) => localPhotoFileNames(r)));
      (removed ? localPhotoFileNames(removed) : []).forEach((fileName) => {
        if (!stillUsed.has(fileName)) deletePhotoFile(fileName);
      });
    },
    [commitBound, settleRejection],
  );

  const hasPendingWrite = useCallback((id: string) => storeRef.current.hasPendingWrite(id), []);

  const retryPendingWrite = useCallback(
    async (id: string) => {
      // Same binding rule as save/remove: capture the store first, then
      // re-validate before ANY state or file mutation after the await —
      // a retry settling under a dead owner commits nothing local.
      const store = storeRef.current;
      const before = boundRef.current.recipes.find((r) => r.id === id);
      let saved: StoredRecipe | void;
      try {
        saved = await store.retryPendingWrite(id);
      } catch (e) {
        settleRejection(store, e);
        throw e;
      }
      if (storeRef.current !== store) {
        throw new RemoteRecipeStoreError('stale-owner', 'operation superseded by an owner change');
      }
      if (saved != null) {
        const current = boundRef.current.recipes;
        const exists = current.some((r) => r.id === saved!.id);
        const next = exists
          ? current.map((r) => (r.id === saved!.id ? saved! : r))
          : [...current, saved!];
        commitBound(ownerKeyRef.current, 'ready', next);
      } else {
        // The persisted intent was a delete — the commit just landed.
        const next = boundRef.current.recipes.filter((r) => r.id !== id);
        commitBound(ownerKeyRef.current, next.length > 0 ? 'ready' : 'empty', next);
        const stillUsed = new Set(next.flatMap((r) => localPhotoFileNames(r)));
        (before ? localPhotoFileNames(before) : []).forEach((fileName) => {
          if (!stillUsed.has(fileName)) deletePhotoFile(fileName);
        });
      }
      return saved;
    },
    [commitBound, settleRejection],
  );

  const discardPendingWrite = useCallback(
    async (id: string) => {
      const store = storeRef.current;
      try {
        await store.discardPendingWrite(id);
      } catch (e) {
        settleRejection(store, e);
        throw e;
      }
      if (storeRef.current !== store) {
        throw new RemoteRecipeStoreError('stale-owner', 'operation superseded by an owner change');
      }
      // LOCAL unblock only — the bound record stays exactly as last
      // confirmed; a late server commit will surface on the next pull.
      const current = boundRef.current.recipes;
      if (current.some((r) => r.id === id && isSyncedRecipe(r) && r.pendingSync === true)) {
        const next = current.map((r) => (r.id === id ? { ...r, pendingSync: undefined } : r));
        commitBound(ownerKeyRef.current, 'ready', next);
      }
    },
    [commitBound, settleRejection],
  );

  /**
   * Shared binding discipline for the photo-op surface (Phase 4F.2):
   * capture the originating store BEFORE the await; re-validate it
   * still owns the binding before committing anything local; on
   * rejection, still fold store-applied state (a 409 may carry the
   * server record). `run` receives the narrowed remote store.
   */
  const runPhotoOp = useCallback(
    async <T,>(run: (remote: RemoteRecipeStore) => Promise<T>): Promise<T> => {
      const store = storeRef.current;
      const remote = asRemote(store);
      if (remote == null) {
        throw new RemoteRecipeStoreError('invalid', 'photo ops require a synced store');
      }
      let result: T;
      try {
        result = await run(remote);
      } catch (e) {
        settleRejection(store, e);
        refreshFromStore(store);
        throw e;
      }
      if (storeRef.current !== store) {
        throw new RemoteRecipeStoreError('stale-owner', 'operation superseded by an owner change');
      }
      // The settlement (echo-applied cache, consumed intents) is
      // folded eagerly — the poll would catch it within one tick, but
      // the initiating screen should reflect it in the same frame chain.
      refreshFromStore(store);
      return result;
    },
    [asRemote, settleRejection, refreshFromStore],
  );

  const addSyncedPhoto = useCallback(
    (input: { recipeId: string; photoId: string; fileName: string }) =>
      runPhotoOp((remote) => remote.addSyncedPhoto(input)).then(() => undefined),
    [runPhotoOp],
  );
  const removeSyncedPhoto = useCallback(
    (input: { recipeId: string; photoId: string }) =>
      runPhotoOp((remote) => remote.removeSyncedPhoto(input)),
    [runPhotoOp],
  );
  const cancelPhotoOp = useCallback(
    (recipeId: string, photoId: string) =>
      runPhotoOp((remote) => remote.cancelPhotoOp(recipeId, photoId)),
    [runPhotoOp],
  );
  const retryPhotoOp = useCallback(
    (recipeId: string, photoId: string, expectedRevision?: number) =>
      runPhotoOp((remote) => remote.retryPhotoOp(recipeId, photoId, expectedRevision)),
    [runPhotoOp],
  );
  const discardPhotoOp = useCallback(
    (recipeId: string, photoId: string) =>
      runPhotoOp((remote) => remote.discardPhotoOp(recipeId, photoId)),
    [runPhotoOp],
  );
  const resumeHeldPhotoOps = useCallback(
    (recipeId: string) => runPhotoOp((remote) => remote.resumeHeldPhotoOps(recipeId)),
    [runPhotoOp],
  );
  const discardHeldPhotoOps = useCallback(
    (recipeId: string) => runPhotoOp((remote) => remote.discardHeldPhotoOps(recipeId)),
    [runPhotoOp],
  );
  const resumePhotoOps = useCallback(
    (recipeId?: string) => runPhotoOp((remote) => remote.resumePhotoOps(recipeId)),
    [runPhotoOp],
  );

  const getRecipe = useCallback(
    (id: string | undefined): Recipe | undefined => {
      if (id == null) return undefined;
      return DEMO_RECIPES.find((r) => r.id === id) ?? localRecipes.find((r) => r.id === id);
    },
    [localRecipes],
  );

  const value = useMemo<RecipesContextValue>(
    () => ({
      ownerKey,
      isOwnerSessionLive,
      refresh,
      status,
      hydrationCause,
      recipes: [...DEMO_RECIPES, ...localRecipes],
      localRecipes,
      syncState,
      pendingCount,
      getRecipe,
      saveLocalRecipe,
      removeLocalRecipe,
      hasPendingWrite,
      retryPendingWrite,
      discardPendingWrite,
      migration,
      photoOps,
      addSyncedPhoto,
      removeSyncedPhoto,
      cancelPhotoOp,
      retryPhotoOp,
      discardPhotoOp,
      resumeHeldPhotoOps,
      discardHeldPhotoOps,
      resumePhotoOps,
    }),
    [
      ownerKey,
      isOwnerSessionLive,
      refresh,
      status,
      hydrationCause,
      localRecipes,
      syncState,
      pendingCount,
      getRecipe,
      saveLocalRecipe,
      removeLocalRecipe,
      hasPendingWrite,
      retryPendingWrite,
      discardPendingWrite,
      migration,
      photoOps,
      addSyncedPhoto,
      removeSyncedPhoto,
      cancelPhotoOp,
      retryPhotoOp,
      discardPhotoOp,
      resumeHeldPhotoOps,
      discardHeldPhotoOps,
      resumePhotoOps,
    ],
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
  'getRecipe' | 'saveLocalRecipe' | 'status' | 'hydrationCause' | 'ownerKey' | 'isOwnerSessionLive'
> | null {
  const ctx = useContext(RecipesContext);
  return ctx;
}

export { isLocalRecipe };
export type { LocalRecipe };
