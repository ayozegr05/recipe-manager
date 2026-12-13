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
import { isLocalRecipe, type LocalRecipe, type Recipe } from '../data/local-recipe';
import {
  createLocalRecipeStore,
  type HydrationResult,
  type RecipeStore,
} from './local-recipe-store';
import { cleanupOrphanPhotos, deletePhotoFile } from './recipe-photos';

/**
 * Unified recipe collection — bundled demo recipes (read-only) plus the
 * user's locally stored recipes. Screens read `recipes` and never care
 * where a recipe came from; Phase 4 will swap LocalRecipeStore for an
 * API-backed implementation without touching consumers.
 *
 * On hydration failure the provider still serves demo content and marks
 * `status: 'error'` — writes are refused so persisted data can't be
 * clobbered after a bad read.
 */

export type RecipesStatus = 'loading' | HydrationResult['status'];

interface RecipesContextValue {
  status: RecipesStatus;
  /** Demo first, then local — stable merge order. */
  recipes: Recipe[];
  localRecipes: LocalRecipe[];
  getRecipe(id: string | undefined): Recipe | undefined;
  /** Persist a local recipe (create or update). Rejects on failure. */
  saveLocalRecipe(recipe: LocalRecipe): Promise<LocalRecipe>;
  /**
   * Delete a local recipe. The collection updates only after the store
   * confirms the write — a failed or ambiguous removal leaves state and
   * the recipe's photo files untouched. On success, photo files not
   * referenced by any remaining recipe are deleted.
   */
  removeLocalRecipe(id: string): Promise<void>;
}

const RecipesContext = createContext<RecipesContextValue | null>(null);

export function RecipesProvider({
  children,
  store = createLocalRecipeStore(),
}: PropsWithChildren<{ store?: RecipeStore }>) {
  const [status, setStatus] = useState<RecipesStatus>('loading');
  const [localRecipes, setLocalRecipes] = useState<LocalRecipe[]>([]);
  const storeRef = useRef(store);

  useEffect(() => {
    let cancelled = false;
    storeRef.current.hydrate().then((result) => {
      if (cancelled) return;
      setStatus(result.status);
      setLocalRecipes(result.recipes);
      // Orphan cleanup runs only on a CLEAN hydration — never after
      // error/corrupt/timeout, where the keep-set cannot reflect
      // committed data. Safe against drafts: the form waits for
      // status !== 'loading' before starting one, so no draft (and its
      // staged photo files) can exist while this runs.
      if (result.status === 'ready' || result.status === 'empty') {
        const keep = new Set(result.recipes.flatMap((r) => r.photos.map((p) => p.fileName)));
        cleanupOrphanPhotos(keep);
      }
    });
    return () => {
      cancelled = true;
    };
  }, []);

  const saveLocalRecipe = useCallback(async (recipe: LocalRecipe) => {
    const saved = await storeRef.current.save(recipe);
    setLocalRecipes((current) => {
      const exists = current.some((r) => r.id === saved.id);
      return exists ? current.map((r) => (r.id === saved.id ? saved : r)) : [...current, saved];
    });
    return saved;
  }, []);

  // Snapshot of the committed collection — lets removeLocalRecipe run
  // its photo bookkeeping synchronously after the store confirms, and
  // keeps concurrent removals consistent (each sees the others).
  const localRef = useRef(localRecipes);
  localRef.current = localRecipes;

  const removeLocalRecipe = useCallback(async (id: string) => {
    await storeRef.current.remove(id);
    // The write is confirmed — files the removed recipe owned can leave
    // once no remaining recipe still references them (over-keeping is
    // safe: orphan cleanup reaps unreferenced files on hydration).
    const removed = localRef.current.find((r) => r.id === id);
    const next = localRef.current.filter((r) => r.id !== id);
    const stillUsed = new Set(next.flatMap((r) => r.photos.map((p) => p.fileName)));
    localRef.current = next;
    setLocalRecipes(next);
    removed?.photos.forEach((p) => {
      if (!stillUsed.has(p.fileName)) deletePhotoFile(p.fileName);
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
      getRecipe,
      saveLocalRecipe,
      removeLocalRecipe,
    }),
    [status, localRecipes, getRecipe, saveLocalRecipe, removeLocalRecipe],
  );
  return <RecipesContext.Provider value={value}>{children}</RecipesContext.Provider>;
}

export function useRecipes(): RecipesContextValue {
  const ctx = useContext(RecipesContext);
  if (!ctx) throw new Error('useRecipes must be used inside RecipesProvider');
  return ctx;
}

export { isLocalRecipe };
