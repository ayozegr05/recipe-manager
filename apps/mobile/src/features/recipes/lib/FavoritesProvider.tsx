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
import type { StoredRecipe } from './local-recipe-store';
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

export interface FavoritesContextValue {
  /** True once the persisted ids have been loaded. */
  isReady: boolean;
  isFavorite: (id: string) => boolean;
  toggleFavorite: (id: string) => void;
}

/** The slice of the recipes context favorites needs — injectable seam. */
export interface FavoritesRecipesSeam {
  getRecipe(id: string | undefined): Recipe | undefined;
  saveLocalRecipe(recipe: OwnedRecipe): Promise<StoredRecipe>;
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

  const toggleFavorite = useCallback(
    (id: string) => {
      const seam = recipes;
      const recipe = seam?.getRecipe(id);
      if (recipe && isSyncedRecipe(recipe) && seam) {
        // The record carries its own rev — the fenced PATCH inside the
        // store's serialized lane does the ordering. Failures surface to
        // nothing here by design (same fire-and-forget shape as the
        // local set); the record's pendingSync flag reflects an
        // unresolved write.
        void seam.saveLocalRecipe({ ...recipe, favorite: !recipe.favorite }).catch(() => {});
        return;
      }
      // A failed startup load must never mutate the persisted set —
      // fail-closed, same rule as before.
      if (!isReady || loadFailed) return;
      // Serialized through the store lock: fresh read → mutate →
      // persist, all inside. State commits ONLY from the persisted
      // result — a failed write applies nothing.
      void store
        .toggleFavorite(id)
        .then((fresh) => setIds(new Set(fresh)))
        .catch(() => {});
    },
    [recipes, isReady, loadFailed, store],
  );

  const value = useMemo(
    () => ({ isReady, isFavorite, toggleFavorite }),
    [isReady, isFavorite, toggleFavorite],
  );

  return <FavoritesContext.Provider value={value}>{children}</FavoritesContext.Provider>;
}

export function useFavorites(): FavoritesContextValue {
  const ctx = useContext(FavoritesContext);
  if (!ctx) throw new Error('useFavorites must be used within <FavoritesProvider>');
  return ctx;
}
