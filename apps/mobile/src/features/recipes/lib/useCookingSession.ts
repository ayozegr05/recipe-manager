import { useCallback, useEffect, useState } from 'react';
import { MAX_SERVINGS, MIN_SERVINGS, clampServings } from './quantity';

export interface CookingSession {
  servings: number;
  minServings: number;
  maxServings: number;
  decrementServings: () => void;
  incrementServings: () => void;
  preparedIds: ReadonlySet<string>;
  togglePrepared: (entryId: string) => void;
  resetPrepared: () => void;
  doneStepIds: ReadonlySet<string>;
  toggleStep: (stepId: string) => void;
  resetSteps: () => void;
}

function toggleInSet(prev: ReadonlySet<string>, id: string): ReadonlySet<string> {
  const next = new Set(prev);
  if (next.has(id)) {
    next.delete(id);
  } else {
    next.add(id);
  }
  return next;
}

/**
 * Local cooking-session state for the detail screen — servings chosen by
 * the user, checked ingredients and completed steps. Kept in memory only:
 * opening a different recipe resets the session (each recipe gets a fresh
 * checklist). Never persisted and never written to the saved recipe or
 * FavoritesProvider.
 */
export function useCookingSession(recipeId: string, baseServings: number): CookingSession {
  const [servings, setServings] = useState(() => clampServings(baseServings));
  const [preparedIds, setPreparedIds] = useState<ReadonlySet<string>>(new Set());
  const [doneStepIds, setDoneStepIds] = useState<ReadonlySet<string>>(new Set());

  // A different recipe starts a new session.
  useEffect(() => {
    setServings(clampServings(baseServings));
    setPreparedIds(new Set());
    setDoneStepIds(new Set());
  }, [recipeId, baseServings]);

  const decrementServings = useCallback(() => {
    setServings((value) => clampServings(value - 1));
  }, []);
  const incrementServings = useCallback(() => {
    setServings((value) => clampServings(value + 1));
  }, []);

  const togglePrepared = useCallback((entryId: string) => {
    setPreparedIds((prev) => toggleInSet(prev, entryId));
  }, []);
  const resetPrepared = useCallback(() => setPreparedIds(new Set()), []);

  const toggleStep = useCallback((stepId: string) => {
    setDoneStepIds((prev) => toggleInSet(prev, stepId));
  }, []);
  const resetSteps = useCallback(() => setDoneStepIds(new Set()), []);

  return {
    servings,
    minServings: MIN_SERVINGS,
    maxServings: MAX_SERVINGS,
    decrementServings,
    incrementServings,
    preparedIds,
    togglePrepared,
    resetPrepared,
    doneStepIds,
    toggleStep,
    resetSteps,
  };
}
