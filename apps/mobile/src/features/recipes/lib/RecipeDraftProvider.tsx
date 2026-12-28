import {
  createContext,
  useCallback,
  useContext,
  useMemo,
  useRef,
  useState,
  type PropsWithChildren,
} from 'react';
import type { OwnedRecipe } from '../data/local-recipe';
import { draftFromRecipe, emptyDraft, type RecipeDraft } from './recipe-draft';
import { isSyncedRecipe } from '../data/local-recipe';

/**
 * Holds the editor draft across routes — the form mutates it step by
 * step, the preview reads it, and only a successful save or an explicit
 * discard clears it. A previous draft can never leak into a new recipe:
 * `startNewDraft`/`startEditDraft` always replace it wholesale.
 */

interface DraftContextValue {
  draft: RecipeDraft | null;
  /** The persisted recipe being edited — for dirty-check + file refs. */
  sourceRecipe: OwnedRecipe | null;
  startNewDraft(): void;
  startEditDraft(recipe: OwnedRecipe): void;
  updateDraft(patch: Partial<RecipeDraft>): void;
  /**
   * Silent editor-base rebase after a confirmed own photo echo (Phase
   * 4F.2, P1.3) — the caller has ALREADY proven the echo's mutable text
   * equals the current base's (`sameMutableContent`), so only photos,
   * rev and server-managed fields move forward. The user's typed text
   * (dirty or not) is NEVER touched: the draft fields stay exactly as
   * they are; only the photo entries re-derive from the echo and the
   * base record advances so a later save fences at the fresh rev. Not
   * a new session — in-flight operations keep their session guard.
   */
  rebaseSourceForEcho(record: OwnedRecipe): void;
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
  const [sourceRecipe, setSourceRecipe] = useState<OwnedRecipe | null>(null);
  const sessionRef = useRef(0);
  const getDraftSession = useCallback(() => sessionRef.current, []);

  const startNewDraft = useCallback(() => {
    sessionRef.current += 1;
    setSourceRecipe(null);
    setDraft(emptyDraft());
  }, []);

  const startEditDraft = useCallback((recipe: OwnedRecipe) => {
    sessionRef.current += 1;
    setSourceRecipe(recipe);
    setDraft(draftFromRecipe(recipe));
  }, []);

  const updateDraft = useCallback((patch: Partial<RecipeDraft>) => {
    setDraft((current) => (current ? { ...current, ...patch } : current));
  }, []);

  const rebaseSourceForEcho = useCallback((record: OwnedRecipe) => {
    setSourceRecipe(record);
    setDraft((current) => {
      if (current == null || current.sourceRecipeId !== record.id) return current;
      if (!isSyncedRecipe(record)) return current;
      // Photo entries re-derive wholesale from the echo — no local
      // staging exists in synced editing (ops are immediate, D1), so
      // nothing user-owned is lost. The cover reference survives only
      // while its photo still exists remotely.
      const photos = record.photos.map((p) => ({ id: p.id, remote: p, isNew: false }));
      const coverPhotoId =
        current.coverPhotoId != null && photos.some((p) => p.id === current.coverPhotoId)
          ? current.coverPhotoId
          : (record.coverPhotoId ?? photos[0]?.id ?? null);
      return { ...current, photos, coverPhotoId };
    });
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
      rebaseSourceForEcho,
      clearDraft,
      getDraftSession,
    }),
    [
      draft,
      sourceRecipe,
      startNewDraft,
      startEditDraft,
      updateDraft,
      rebaseSourceForEcho,
      clearDraft,
      getDraftSession,
    ],
  );
  return <DraftContext.Provider value={value}>{children}</DraftContext.Provider>;
}

export function useRecipeDraft(): DraftContextValue {
  const ctx = useContext(DraftContext);
  if (!ctx) throw new Error('useRecipeDraft must be used inside RecipeDraftProvider');
  return ctx;
}
