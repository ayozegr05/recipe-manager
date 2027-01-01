import AsyncStorage from '@react-native-async-storage/async-storage';
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type PropsWithChildren,
} from 'react';
import { withTimeout } from '@/lib/withTimeout';
import { isSyncedRecipe, type OwnedRecipe, type Recipe } from '../data/local-recipe';
import { favoritesStore, type FavoritesStore } from './favorites-store';
import type { HydrationCause, HydrationResult, StoredRecipe } from './local-recipe-store';
import { RemoteRecipeStoreError } from './remote-recipe-store';
import { useRecipesOptional } from './RecipesProvider';

/**
 * Favorites — Phase 4C split semantics (design §6.2):
 *
 *  - SYNCED recipe → `favorite` is a server field; toggling routes
 *    through the recipes lane as a fenced PATCH (the record carries
 *    its own `rev`) — never the local set.
 *  - DEMO recipe (and anything unresolved) → the local id set below.
 *
 * The local set persists ONLY demo favorite ids under a clearly
 * namespaced key, kept apart from authenticated user data.
 */
const FAVORITES_KEY = '@recipme/demo-favorites';

/** Bounds the startup read like the other preference loads. */
const LOAD_TIMEOUT_MS = 2_000;

/**
 * Copy discriminator of a visible toggle rejection (Phase 5.2 §3.6) —
 * driven EXCLUSIVELY by the typed hydration status/cause forwarded by
 * the recipes lane, never inferred from error text or recipe counts.
 * `device-save-failed` is the demo/local-lane durable-write failure:
 * the toggle was never applied (fail-closed) and the surface says so.
 */
export type FavoriteRejectionKind = HydrationCause | 'corrupt' | 'timeout' | 'device-save-failed';

export interface FavoriteRejection {
  recipeId: string;
  kind: FavoriteRejectionKind;
}

export interface FavoritesContextValue {
  /** True once the persisted ids have been loaded. */
  isReady: boolean;
  isFavorite: (id: string) => boolean;
  toggleFavorite: (id: string) => void;
  /**
   * The latest visible toggle rejection (5.2) — a write REFUSAL where
   * zero durable intent exists: the heart must never render pending
   * for it, and the copy names the real cause. Cleared by a fresh
   * successful remote hydration (write access is only ever restored
   * that way) or explicitly by the user.
   */
  rejection: FavoriteRejection | null;
  dismissRejection: () => void;
}

/** The slice of the recipes context favorites needs — injectable seam. */
export interface FavoritesRecipesSeam {
  getRecipe(id: string | undefined): Recipe | undefined;
  saveLocalRecipe(recipe: OwnedRecipe): Promise<StoredRecipe>;
  /** Typed hydration surface forwarded by the recipes lane (5.2). */
  status?: HydrationResult['status'] | 'loading';
  hydrationCause?: HydrationCause | null;
  /**
   * Session binding of the owning lane (PR#58 audit P2-isolation):
   * `ownerKey` is captured at gesture time and the live oracle is
   * re-validated before ANY async continuation publishes a rejection —
   * a dead session never surfaces a notice into the new session, nor
   * mutates its state. Present in production (the recipes context
   * carries both); optional only for minimal injected test seams.
   */
  ownerKey?: string;
  isOwnerSessionLive?: (sessionKey: string) => boolean;
}

/**
 * The rejection copy discriminator for a guard-refused synced toggle —
 * the typed cause verbatim, with corrupt/timeout carried by the status
 * itself. Never inferred, never generic when a typed cause exists.
 */
function rejectionKindOf(
  status: HydrationResult['status'] | 'loading' | undefined,
  cause: HydrationCause | null | undefined,
): FavoriteRejectionKind {
  if (status === 'corrupt') return 'corrupt';
  if (status === 'timeout') return 'timeout';
  return cause ?? 'unknown';
}

const FavoritesContext = createContext<FavoritesContextValue | null>(null);

interface FavoritesLoad {
  ids: string[];
  /** True when the stored payload could not be read/parsed. */
  failed: boolean;
}

async function loadFavoriteIds(): Promise<FavoritesLoad> {
  try {
    const raw = await withTimeout(AsyncStorage.getItem(FAVORITES_KEY), LOAD_TIMEOUT_MS, null);
    if (raw == null) return { ids: [], failed: false };
    const parsed: unknown = JSON.parse(raw);
    return {
      ids: Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === 'string') : [],
      failed: !Array.isArray(parsed),
    };
  } catch {
    return { ids: [], failed: true };
  }
}

export function FavoritesProvider({
  children,
  recipes: injectedRecipes,
  favorites: injectedStore,
}: PropsWithChildren<{ recipes?: FavoritesRecipesSeam | null; favorites?: FavoritesStore }>) {
  const contextRecipes = useRecipesOptional();
  const recipes = injectedRecipes !== undefined ? injectedRecipes : contextRecipes;
  // The serialized storage seam (§7.3) — injectable for deterministic
  // interleaving tests; production binds the AsyncStorage singleton.
  const store = injectedStore ?? favoritesStore();
  const [ids, setIds] = useState<ReadonlySet<string>>(new Set());
  const [isReady, setIsReady] = useState(false);
  // A failed startup load must NEVER clobber the persisted ids — writes
  // stay gated off for the session (fail-closed), same rule as the
  // recipe stores.
  const [loadFailed, setLoadFailed] = useState(false);

  // Hydrate once on mount.
  useEffect(() => {
    let mounted = true;
    loadFavoriteIds().then((stored) => {
      if (mounted) {
        setIds(new Set(stored.ids));
        setLoadFailed(stored.failed);
        setIsReady(true);
      }
    });
    return () => {
      mounted = false;
    };
  }, []);

  // Persistence lives INSIDE the serialized favorites lock (§7.3,
  // P2-02) — never in an effect: every mutation re-reads fresh state
  // at its lock position and persists before releasing, so a delayed
  // or queued write can never overwrite newer membership. There is no
  // effect-persist — the in-memory set is a VIEW of durable state,
  // never its writer.
  const isFavorite = useCallback(
    (id: string) => {
      const recipe = recipes?.getRecipe(id);
      if (recipe && isSyncedRecipe(recipe)) return recipe.favorite;
      return ids.has(id);
    },
    [ids, recipes],
  );

  const [rejection, setRejection] = useState<FavoriteRejection | null>(null);
  const dismissRejection = useCallback(() => setRejection(null), []);

  // Recovery is exclusively a fresh successful remote hydration (5.2
  // §3.6): write access is never restored silently or by connectivity
  // alone — when the lane commits a healthy status the refusal that
  // the user saw is stale, and the notice clears.
  // Session isolation (PR#58 P2-isolation): a visible rejection belongs
  // to the session that produced it — on owner rotation the notice
  // clears instead of leaking into the new session.
  const recipesOwnerKey = recipes?.ownerKey;
  useEffect(() => {
    setRejection(null);
  }, [recipesOwnerKey]);

  const recipesStatus = recipes?.status;
  useEffect(() => {
    // Only lane-related refusals clear — a demo/local durable-write
    // failure is unrelated to remote hydration and stays until the
    // user dismisses it (or a later toggle succeeds).
    if (recipesStatus === 'ready' || recipesStatus === 'empty') {
      setRejection((cur) => (cur != null && cur.kind !== 'device-save-failed' ? null : cur));
    }
  }, [recipesStatus]);

  const toggleFavorite = useCallback(
    (id: string) => {
      const seam = recipes;
      const recipe = seam?.getRecipe(id);
      if (recipe && isSyncedRecipe(recipe) && seam) {
        // Awaited seam (5.2 §3.6): the gesture outcome is observed —
        // the heart's visual state is wired to the record's REAL
        // durable state (`pendingSync`), never to this promise. A
        // guard refusal means ZERO durable intent exists: the heart
        // must not render pending, and the user gets an explicit
        // visible rejection whose copy names the typed cause. Every
        // other failure mode (uncertain write, conflict) carries its
        // own durable evidence and surfaces through the established
        // pending/conflict surface — never here.
        // Session binding captured AT GESTURE TIME (PR#58 P2-isolation):
        // the async continuation revalidates the live oracle before
        // publishing anything — a rejection minted by a dead session
        // never surfaces in the new session.
        const sessionKey = seam.ownerKey;
        void seam.saveLocalRecipe({ ...recipe, favorite: !recipe.favorite }).catch((e: unknown) => {
          if (
            sessionKey != null &&
            seam.isOwnerSessionLive != null &&
            !seam.isOwnerSessionLive(sessionKey)
          ) {
            return;
          }
          if (!(e instanceof RemoteRecipeStoreError)) return;
          if (e.reason === 'persist-failed') {
            // The intent never became durable on THIS device — a local
            // persistence failure, honestly typed at the store boundary
            // (PR#58 P2): the copy never attributes it to connectivity.
            setRejection({ recipeId: id, kind: 'device-save-failed' });
            return;
          }
          if (e.reason === 'write-failed' || e.reason === 'not-hydrated') {
            setRejection({
              recipeId: id,
              kind: rejectionKindOf(seam.status, seam.hydrationCause),
            });
          }
        });
        return;
      }
      // A failed startup load must never mutate the persisted set —
      // fail-closed, same rule as before.
      if (!isReady || loadFailed) return;
      // Serialized through the store lock: fresh read → mutate →
      // persist, all inside. State commits ONLY from the persisted
      // result — a failed write applies nothing, and the surface says
      // so honestly (5.2: fail-closed is silent no more).
      void store
        .toggleFavorite(id)
        .then((fresh) => setIds(new Set(fresh)))
        .catch(() => {
          setRejection({ recipeId: id, kind: 'device-save-failed' });
        });
    },
    [recipes, isReady, loadFailed, store],
  );

  const value = useMemo(
    () => ({ isReady, isFavorite, toggleFavorite, rejection, dismissRejection }),
    [isReady, isFavorite, toggleFavorite, rejection, dismissRejection],
  );

  return <FavoritesContext.Provider value={value}>{children}</FavoritesContext.Provider>;
}

export function useFavorites(): FavoritesContextValue {
  const ctx = useContext(FavoritesContext);
  if (!ctx) throw new Error('useFavorites must be used within <FavoritesProvider>');
  return ctx;
}
