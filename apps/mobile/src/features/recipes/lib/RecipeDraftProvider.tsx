import {
  createContext,
  useCallback,
  useContext,
  useMemo,
  useRef,
  useState,
  type PropsWithChildren,
} from 'react';
import type { LocalRecipe } from '../data/local-recipe';
import { draftFromRecipe, emptyDraft, type RecipeDraft } from './recipe-draft';

/**
 * Holds the editor draft across routes — the form mutates it step by
 * step, the preview reads it, and only a successful save or an explicit
 * discard clears it. A previous draft can never leak into a new recipe:
 * `startNewDraft`/`startEditDraft` always replace it wholesale.
 */

interface DraftContextValue {
  draft: RecipeDraft | null;
  /** The persisted recipe being edited — for dirty-check + file refs. */
  sourceRecipe: LocalRecipe | null;
  startNewDraft(): void;
  startEditDraft(recipe: LocalRecipe): void;
  updateDraft(patch: Partial<RecipeDraft>): void;
  clearDraft(): void;
  /**
   * Monotonic session counter — starts and clears bump it. Async
   * operations (photo ingest, save) capture it before awaiting and
   * compare afterwards: a stale resolution can then refuse to touch a
   * discarded draft or a later editing session.
   */
  getDraftSession(): number;
}

const DraftContext = createContext<DraftContextValue | null>(null);

export function RecipeDraftProvider({ children }: PropsWithChildren) {
  const [draft, setDraft] = useState<RecipeDraft | null>(null);
  const [sourceRecipe, setSourceRecipe] = useState<LocalRecipe | null>(null);
  const sessionRef = useRef(0);
  const getDraftSession = useCallback(() => sessionRef.current, []);

  const startNewDraft = useCallback(() => {
    sessionRef.current += 1;
    setSourceRecipe(null);
    setDraft(emptyDraft());
  }, []);

  const startEditDraft = useCallback((recipe: LocalRecipe) => {
    sessionRef.current += 1;
    setSourceRecipe(recipe);
    setDraft(draftFromRecipe(recipe));
  }, []);

  const updateDraft = useCallback((patch: Partial<RecipeDraft>) => {
    setDraft((current) => (current ? { ...current, ...patch } : current));
  }, []);

  const clearDraft = useCallback(() => {
    sessionRef.current += 1;
    setSourceRecipe(null);
    setDraft(null);
  }, []);

  const value = useMemo<DraftContextValue>(
    () => ({
      draft,
      sourceRecipe,
      startNewDraft,
      startEditDraft,
      updateDraft,
      clearDraft,
      getDraftSession,
    }),
    [draft, sourceRecipe, startNewDraft, startEditDraft, updateDraft, clearDraft, getDraftSession],
  );
  return <DraftContext.Provider value={value}>{children}</DraftContext.Provider>;
}

export function useRecipeDraft(): DraftContextValue {
  const ctx = useContext(DraftContext);
  if (!ctx) throw new Error('useRecipeDraft must be used inside RecipeDraftProvider');
  return ctx;
}
