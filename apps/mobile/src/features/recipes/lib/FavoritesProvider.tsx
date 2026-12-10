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

/**
 * Single source of truth for demo-recipe favorites, shared by every
 * screen under the provider. Persists ONLY the demo favorite ids under
 * a clearly-namespaced key — kept apart from any future authenticated
 * user data.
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

const FavoritesContext = createContext<FavoritesContextValue | null>(null);

async function loadFavoriteIds(): Promise<string[]> {
  try {
    const raw = await withTimeout(AsyncStorage.getItem(FAVORITES_KEY), LOAD_TIMEOUT_MS, null);
    const parsed: unknown = raw ? JSON.parse(raw) : [];
    return Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === 'string') : [];
  } catch {
    return [];
  }
}

export function FavoritesProvider({ children }: PropsWithChildren) {
  const [ids, setIds] = useState<ReadonlySet<string>>(new Set());
  const [isReady, setIsReady] = useState(false);

  // Hydrate once on mount.
  useEffect(() => {
    let mounted = true;
    loadFavoriteIds().then((stored) => {
      if (mounted) {
        setIds(new Set(stored));
        setIsReady(true);
      }
    });
    return () => {
      mounted = false;
    };
  }, []);

  // Persistence lives in an effect, not inside the state updater (which
  // React may re-run and must stay pure). Gated on hydration so the
  // initial empty state can never clobber stored favorites, and keyed to
  // `ids` so rapid toggles settle into one write of the final state.
  useEffect(() => {
    if (!isReady) return;
    AsyncStorage.setItem(FAVORITES_KEY, JSON.stringify([...ids])).catch(() => {
      // Non-fatal: the session state still applies.
    });
  }, [ids, isReady]);

  const isFavorite = useCallback((id: string) => ids.has(id), [ids]);

  const toggleFavorite = useCallback((id: string) => {
    setIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) {
        next.delete(id);
      } else {
        next.add(id);
      }
      return next;
    });
  }, []);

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
