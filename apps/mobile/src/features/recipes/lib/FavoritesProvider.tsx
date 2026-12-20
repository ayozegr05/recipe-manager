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
}: PropsWithChildren<{ recipes?: FavoritesRecipesSeam | null }>) {
  const contextRecipes = useRecipesOptional();
  const recipes = injectedRecipes !== undefined ? injectedRecipes : contextRecipes;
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

  // Persistence lives in an effect, not inside the state updater (which
  // React may re-run and must stay pure). Gated on hydration AND a clean
  // load so an empty session state can never clobber stored favorites,
  // and keyed to `ids` so rapid toggles settle into one write.
  useEffect(() => {
    if (!isReady || loadFailed) return;
    AsyncStorage.setItem(FAVORITES_KEY, JSON.stringify([...ids])).catch(() => {
      // Non-fatal: the session state still applies.
    });
  }, [ids, isReady, loadFailed]);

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
      setIds((prev) => {
        const next = new Set(prev);
        if (next.has(id)) {
          next.delete(id);
        } else {
          next.add(id);
        }
        return next;
      });
    },
    [recipes],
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
