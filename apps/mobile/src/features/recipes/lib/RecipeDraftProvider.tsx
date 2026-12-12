import {
  createContext,
  useCallback,
  useContext,
  useMemo,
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
}

const DraftContext = createContext<DraftContextValue | null>(null);

export function RecipeDraftProvider({ children }: PropsWithChildren) {
  const [draft, setDraft] = useState<RecipeDraft | null>(null);
  const [sourceRecipe, setSourceRecipe] = useState<LocalRecipe | null>(null);

  const startNewDraft = useCallback(() => {
    setSourceRecipe(null);
    setDraft(emptyDraft());
  }, []);

  const startEditDraft = useCallback((recipe: LocalRecipe) => {
    setSourceRecipe(recipe);
    setDraft(draftFromRecipe(recipe));
  }, []);

  const updateDraft = useCallback((patch: Partial<RecipeDraft>) => {
    setDraft((current) => (current ? { ...current, ...patch } : current));
  }, []);

  const clearDraft = useCallback(() => {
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
    }),
    [draft, sourceRecipe, startNewDraft, startEditDraft, updateDraft, clearDraft],
  );
  return <DraftContext.Provider value={value}>{children}</DraftContext.Provider>;
}

export function useRecipeDraft(): DraftContextValue {
  const ctx = useContext(DraftContext);
  if (!ctx) throw new Error('useRecipeDraft must be used inside RecipeDraftProvider');
  return ctx;
}
