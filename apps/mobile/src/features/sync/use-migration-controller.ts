/**
 * Migration UI controller (Phase 4D.7, design §8) — owns the migration
 * engine instance bound to the CURRENT owner and derives the reactive
 * surface the consent prompt, progress slice, pending-creates banner
 * and settings section render. Every act the surface exposes is the
 * explicit user act the engine/journal contracts require — nothing
 * here auto-dispatches, auto-resumes or rebuilds state:
 *
 *  - `startMigration` is the ONLY consent act; it runs exclusively
 *    from the prompt button or the settings action.
 *  - `resumeMigration` mints live runtime authorization — offered
 *    when the decision is `interrupted`/`aborted`, never implicit.
 *  - `'later'` suppresses the prompt until the next sign-in: the
 *    journal carries the durable consent and a UI-side marker records
 *    the owner session (gen|sid) it was chosen under — a rotated gen
 *    is a new sign-in and re-prompts (§3).
 *  - `'never'` is durable suppression, reversible from settings via
 *    `reEnablePrompt` (journal `recordConsent('pending')`).
 *
 * Reactivity: the engine/journal are in-memory authoritative once
 * hydrated — a light tick re-reads the snapshot while the controller
 * is mounted, so drive progress surfaces truthfully (E4D.48). Every
 * user act refreshes immediately after settling. The guest partition
 * count is read at hydration and after acts (the partition cannot
 * change under an authed owner except through the migration itself).
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import AsyncStorage from '@react-native-async-storage/async-storage';
import {
  createMigrationJournal,
  type JournalDecision,
  type MigrationConsent,
  type MigrationEntry,
  type MigrationJournal,
} from './migration-journal';
import {
  createMigrationEngine,
  type MigrationEngine,
  type MigrationPhotoDeps,
  type MigrationProgress,
} from './migration-engine';
import { createMigrationPhotoDeps } from './migration-wiring';
import {
  createLocalRecipeStore,
  readGuestPartitionFile,
  subscribeGuestPartition,
  type RecipeStore,
} from '../recipes/lib/local-recipe-store';
import { createFavoritesStore } from '../recipes/lib/favorites-store';
import type { PendingCreate, RemoteRecipeStore } from '../recipes/lib/remote-recipe-store';
import type { RecipesAuthSeam } from '../recipes/lib/RecipesProvider';

interface StorageAdapter {
  getItem(key: string): Promise<string | null>;
  setItem(key: string, value: string): Promise<void>;
  removeItem?(key: string): Promise<void>;
}

export type MigrationControllerStatus = 'unavailable' | 'loading' | 'ready' | 'error';

export interface MigrationSurface {
  status: MigrationControllerStatus;
  /** Durable consent once hydrated — null before/without a run owner. */
  consent: MigrationConsent | null;
  decision: JournalDecision | null;
  /** True when the consent prompt should render (E4D.49 gating). */
  promptVisible: boolean;
  /** `local-` records currently held in the guest partition. */
  migratableCount: number;
  /** Truthful engine progress slice — null without a run. */
  progress: MigrationProgress | null;
  /** Run entries in seq order (empty without a run) — titles via snapshot. */
  entries: readonly MigrationEntry[];
  /** Persisted create intents of the owner store (held/uncertain/conflicted/corrupt). */
  pendingCreates: readonly PendingCreate[];
  /**
   * Migration-bound create intents of a PREVIOUS run still unresolved
   * (held/uncertain/corrupt — never the terminally-conflicted): their
   * presence blocks a new batch (engine veto) — surfaced durably so the
   * UI can explain WHY starting is unavailable and point at the safe
   * resolution path (review/discard — explicit, never default).
   */
  unresolvedMigrationCreates: readonly PendingCreate[];
  /** Journal quarantined — mutations refused, honest recovery surface required. */
  quarantined: boolean;
  /** A surface act is in flight — buttons disable, never double-act. */
  working: boolean;
  /** Last act failure, human-keyed for i18n — cleared on the next act. */
  actError: string | null;
  startMigration(): Promise<void>;
  decideLater(): Promise<void>;
  neverAskAgain(): Promise<void>;
  resumeMigration(): Promise<void>;
  abortMigration(): Promise<void>;
  finishWithoutPhotos(entrySeq: number): Promise<void>;
  reEnablePrompt(): Promise<void>;
  discardPendingCreate(clientId: string): Promise<void>;
  /**
   * 4F.3 — explicit attribution retry of a frozen create (§3.3.2): the
   * ONLY resolution path for `unresolved-attribution`; re-dispatches the
   * frozen create verbatim. Never a manual association.
   */
  retryPendingCreate(clientId: string): Promise<void>;
  /** Test/refresh seam — re-reads the in-memory surfaces now. */
  refresh(): void;
}

const IDLE_SURFACE: MigrationSurface = {
  status: 'unavailable',
  consent: null,
  decision: null,
  promptVisible: false,
  migratableCount: 0,
  progress: null,
  entries: [],
  pendingCreates: [],
  unresolvedMigrationCreates: [],
  quarantined: false,
  working: false,
  actError: null,
  startMigration: async () => {},
  decideLater: async () => {},
  neverAskAgain: async () => {},
  resumeMigration: async () => {},
  abortMigration: async () => {},
  finishWithoutPhotos: async () => {},
  reEnablePrompt: async () => {},
  discardPendingCreate: async () => {},
  retryPendingCreate: async () => {},
  refresh: () => {},
};

function laterMarkerKey(userId: string): string {
  return `@recipme/migration-later/${userId}`;
}

function hasRemoteSurface(store: RecipeStore): store is RemoteRecipeStore {
  return (
    typeof (store as Partial<RemoteRecipeStore>).pendingCreates === 'function' &&
    typeof (store as Partial<RemoteRecipeStore>).replayMigrationCreate === 'function'
  );
}

export interface MigrationControllerDeps {
  /** The primitive owner key the store memo is bound to — 'guest' or gen|sid|userId. */
  ownerKey: string;
  userId: string | null;
  auth: RecipesAuthSeam | null;
  /** The provider's store — the engine shares it when it is the remote store. */
  store: RecipeStore;
  storage?: StorageAdapter;
  /**
   * Test seam — photo transfer deps. `undefined` wires production
   * transfer+staging; explicit `null` disables photos (entries hold in
   * `photos` exactly as the un-wired engine does).
   */
  photoDeps?: MigrationPhotoDeps | null;
  /**
   * Test seam — intercepts the fully-built engine deps (the wiring is
   * unchanged): the factory may capture the journal/guest store and
   * MUST return an engine over exactly these deps (typically the real
   * `createMigrationEngine(deps)`).
   */
  engineFactory?: (deps: {
    journal: MigrationJournal;
    localStore: RecipeStore;
    remoteStore: RemoteRecipeStore;
    favorites: ReturnType<typeof createFavoritesStore>;
    storage: StorageAdapter;
    isOwner: () => boolean;
    photos?: MigrationPhotoDeps;
  }) => MigrationEngine;
  /** Test seam — poll interval override (ms). */
  pollIntervalMs?: number;
}

interface EngineBundle {
  journal: MigrationJournal;
  localStore: RecipeStore;
  engine: MigrationEngine;
}

const DEFAULT_POLL_MS = 750;

export function useMigrationController(deps: MigrationControllerDeps): MigrationSurface {
  const { ownerKey, userId, auth, store, storage, photoDeps, engineFactory, pollIntervalMs } = deps;
  const authed = ownerKey !== 'guest' && userId != null && auth != null && hasRemoteSurface(store);

  // One engine bundle per owner binding — the same lifetime discipline
  // as the store: an owner rotation discards the instance wholesale;
  // in-flight work is fenced by the engine's own isOwner predicate.
  //
  // CRITICAL lifetime invariant: the bundle must NEVER rebuild while
  // the owner binding is unchanged — the journal's live authorization
  // handle is in-memory per instance, and the engine's drive queue is
  // in-memory too. A rebuild mid-run silently strands both (the drive
  // vetoes every transition for lack of authorization). The test seams
  // therefore live in refs: they are construction-time constants by
  // contract and must never invalidate the memo.
  const engineFactoryRef = useRef(engineFactory);
  const photoDepsRef = useRef(photoDeps);
  const bundle = useMemo<EngineBundle | null>(() => {
    if (!authed || userId == null || auth == null) return null;
    const journal = createMigrationJournal(storage ?? AsyncStorage, userId);
    const localStore = createLocalRecipeStore(storage ?? AsyncStorage);
    const originKey = ownerKey;
    const seam = auth;
    const seamPhotoDeps = photoDepsRef.current;
    const photos =
      seamPhotoDeps === null
        ? undefined
        : (seamPhotoDeps ??
          createMigrationPhotoDeps({
            authedRequest: (run) => seam.authedRequest(run),
          }));
    const engineDeps = {
      journal,
      localStore,
      remoteStore: store as RemoteRecipeStore,
      favorites: createFavoritesStore(storage ?? AsyncStorage),
      storage: storage ?? AsyncStorage,
      isOwner: () => {
        const cur = seam.ownerContext();
        return cur != null && `${cur.gen}|${cur.sid}|${cur.userId}` === originKey;
      },
      ...(photos ? { photos } : {}),
    };
    const factory = engineFactoryRef.current;
    const engine = factory ? factory(engineDeps) : createMigrationEngine(engineDeps);
    return { journal, localStore, engine };
  }, [authed, ownerKey, userId, store, storage]);

  const [tick, setTick] = useState(0);
  const [hydrated, setHydrated] = useState(false);
  const [hydrationFailed, setHydrationFailed] = useState(false);
  const [migratableCount, setMigratableCount] = useState(0);
  const [laterMarker, setLaterMarker] = useState<string | null | undefined>(undefined);
  const [working, setWorking] = useState(false);
  const [actError, setActError] = useState<string | null>(null);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const lastSerialRef = useRef<string>('');
  const serialOf = useCallback((): string => {
    if (bundle == null) return '';
    const snap = bundle.journal.snapshot();
    const prog = snap.doc?.run != null ? bundle.engine.progress() : null;
    const pend = hasRemoteSurface(store) ? store.pendingCreates() : [];
    const ledger = hasRemoteSurface(store) ? store.intentsState() : 'n/a';
    return `${snap.doc?.writeSeq ?? -1}|${snap.decision}|${snap.pendingWrite}|${prog == null ? '-' : `${prog.done}/${prog.total}/${prog.current}/${prog.held.join(',')}/${prog.review.join(',')}/${prog.conflicted.join(',')}/${prog.deferred.join(',')}`}|${pend.map((p) => `${p.clientId}:${p.held ? 1 : 0}${p.conflicted ? 1 : 0}${p.corrupt ? 1 : 0}:${p.settlement ?? ''}`).join(',')}|${ledger}`;
  }, [bundle, store]);

  const refresh = useCallback(() => {
    if (!mountedRef.current) return;
    // The poll re-renders ONLY when the migration-relevant state moved
    // — an idle controller never repaints the collection screen.
    const serial = serialOf();
    if (serial !== lastSerialRef.current) {
      lastSerialRef.current = serial;
      setTick((n) => n + 1);
    }
  }, [serialOf]);

  /** Unconditional bump — user acts always repaint immediately. */
  const bump = useCallback(() => {
    if (!mountedRef.current) return;
    lastSerialRef.current = serialOf();
    setTick((n) => n + 1);
  }, [serialOf]);

  const countMigratable = useCallback(async (): Promise<void> => {
    const activeStorage = storage ?? AsyncStorage;
    try {
      const fresh = await readGuestPartitionFile(activeStorage);
      if (!mountedRef.current) return;
      // Fail closed on unknown state: an unreadable/missing partition is
      // NOT proof of zero — the last known count stands rather than
      // hiding real migratable records behind a guessed empty. A
      // definitively parsed partition (ready) or a definitively absent
      // one (empty — nothing was ever written) updates the count.
      if (fresh.status === 'ready') {
        setMigratableCount(fresh.recipes.length);
      } else if (fresh.status === 'empty') {
        setMigratableCount(0);
      }
    } catch {
      // A thrown read proves nothing either — the count is unchanged.
      // startMigration itself re-reads under the partition lock and
      // refuses honestly, so a stale count can never sweep wrongly.
    }
  }, [storage]);

  // Hydration — journal first (the engine requires it), the migration-
  // owned guest store alongside, the 'later' marker and the partition
  // count. A hydration failure is surfaced, never retried blindly.
  useEffect(() => {
    setHydrated(false);
    setHydrationFailed(false);
    setMigratableCount(0);
    setLaterMarker(undefined);
    setActError(null);
    if (!bundle || userId == null) return;
    let cancelled = false;
    const activeStorage = storage ?? AsyncStorage;
    void (async () => {
      try {
        const laterRaw = await activeStorage.getItem(laterMarkerKey(userId)).catch(() => null);
        await bundle.journal.hydrate();
        await bundle.localStore.hydrate();
        if (cancelled || !mountedRef.current) return;
        setLaterMarker(laterRaw);
        setHydrated(true);
        await countMigratable();
        refresh();
      } catch {
        if (!cancelled && mountedRef.current) setHydrationFailed(true);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [bundle, userId, storage, countMigratable, refresh]);

  // Reactive guest-partition count (P2, 4D.7): every confirmed write of
  // the guest partition — save, copy, migration release — notifies
  // through the store module's lane; the re-count reads the partition
  // fresh and fails closed on unknown state. No app restart is ever
  // needed for a new local recipe to surface the prompt/settings act.
  useEffect(() => {
    if (!bundle) return;
    const unsubscribe = subscribeGuestPartition(() => {
      void countMigratable().then(refresh);
    });
    return unsubscribe;
  }, [bundle, countMigratable, refresh]);

  // The reactive tick — the journal/engine snapshot is in-memory once
  // hydrated, so polling is cheap and truthful (E4D.48): drive passes
  // advance without user interaction and the surface must follow.
  const intervalMs = pollIntervalMs ?? DEFAULT_POLL_MS;
  useEffect(() => {
    if (!hydrated || bundle == null) return;
    const id = setInterval(refresh, intervalMs);
    return () => clearInterval(id);
  }, [hydrated, bundle, refresh, intervalMs]);

  const snapshot = bundle != null && hydrated ? bundle.journal.snapshot() : null;
  // `tick` invalidates the derived reads below — progress/entries are
  // in-memory views over the journal document.
  void tick;
  const progress: MigrationProgress | null =
    bundle != null && hydrated && snapshot != null && snapshot.doc?.run != null
      ? bundle.engine.progress()
      : null;
  const entries: readonly MigrationEntry[] = snapshot?.doc?.run?.entries ?? [];
  const remoteStore = hasRemoteSurface(store) ? store : null;
  const ledgerState = remoteStore != null ? remoteStore.intentsState() : 'ready';
  const pendingCreates: readonly PendingCreate[] =
    authed && hydrated && remoteStore != null ? remoteStore.pendingCreates() : [];
  const unresolvedMigrationCreates = pendingCreates.filter(
    (c) => c.migration != null && !c.conflicted,
  );

  const decision = snapshot?.decision ?? null;
  const consent = snapshot?.doc?.consent ?? null;
  const quarantined = snapshot?.quarantined === true;

  const promptVisible = useMemo(() => {
    // The prompt is itself a start surface: it stays hidden until the
    // create-intent ledger is VERIFIABLY loaded (4D.7r4) — otherwise
    // the user would see a 'Sync now' act that can only error out.
    // Fail closed: 'loading'/'unknown' never count as an empty ledger;
    // when the state turns 'ready' the memo recomputes and the prompt
    // appears if the consent conditions hold.
    if (!hydrated || quarantined || ledgerState !== 'ready' || migratableCount < 1) return false;
    if (decision === 'prompt') return true;
    // 'later' suppresses ONLY within the sign-in it was chosen — the
    // marker records gen|sid|userId; a rotated binding re-prompts (§3).
    if (consent === 'later' && decision === 'suppressed') {
      return laterMarker != null ? laterMarker !== ownerKey : true;
    }
    return false;
  }, [
    hydrated,
    quarantined,
    ledgerState,
    migratableCount,
    decision,
    consent,
    laterMarker,
    ownerKey,
  ]);

  const runAct = useCallback(
    async (act: () => Promise<void>) => {
      setWorking(true);
      setActError(null);
      try {
        await act();
      } catch (e) {
        if (mountedRef.current) {
          setActError(e instanceof Error ? e.message : String(e));
        }
      } finally {
        if (mountedRef.current) setWorking(false);
        await countMigratable();
        bump();
      }
    },
    [countMigratable, bump],
  );

  const surface = useMemo<MigrationSurface>(() => {
    if (bundle == null || !authed) return IDLE_SURFACE;
    const status: MigrationControllerStatus = hydrationFailed
      ? 'error'
      : !hydrated || ledgerState === 'loading'
        ? 'loading'
        : ledgerState === 'unknown'
          ? 'error'
          : 'ready';
    return {
      status,
      consent,
      decision,
      promptVisible,
      migratableCount,
      progress,
      entries,
      pendingCreates,
      unresolvedMigrationCreates,
      quarantined,
      working,
      actError,
      startMigration: () =>
        runAct(async () => {
          await bundle.engine.startMigration();
        }),
      decideLater: () =>
        runAct(async () => {
          await bundle.journal.recordConsent('later');
          await (storage ?? AsyncStorage).setItem(laterMarkerKey(userId!), ownerKey);
          if (mountedRef.current) setLaterMarker(ownerKey);
        }),
      neverAskAgain: () =>
        runAct(async () => {
          await bundle.journal.recordConsent('never');
        }),
      resumeMigration: () =>
        runAct(async () => {
          await bundle.engine.resumeMigration();
        }),
      abortMigration: () =>
        runAct(async () => {
          await bundle.engine.abortMigration();
        }),
      finishWithoutPhotos: (entrySeq: number) =>
        runAct(async () => {
          await bundle.engine.finishWithoutPhotos(entrySeq);
        }),
      reEnablePrompt: () =>
        runAct(async () => {
          await bundle.journal.recordConsent('pending');
        }),
      discardPendingCreate: (clientId: string) =>
        runAct(async () => {
          if (!hasRemoteSurface(store)) throw new Error('remote store unavailable');
          await store.discardPendingCreate(clientId);
        }),
      retryPendingCreate: (clientId: string) =>
        runAct(async () => {
          if (!hasRemoteSurface(store)) throw new Error('remote store unavailable');
          await store.retryPendingCreate(clientId);
        }),
      refresh,
    };
  }, [
    bundle,
    authed,
    hydrationFailed,
    hydrated,
    ledgerState,
    consent,
    decision,
    promptVisible,
    migratableCount,
    progress,
    entries,
    pendingCreates,
    unresolvedMigrationCreates,
    quarantined,
    working,
    actError,
    runAct,
    refresh,
    storage,
    userId,
    ownerKey,
    store,
    tick,
  ]);

  return surface;
}
