import { createContext, useContext, useEffect, useState, type PropsWithChildren } from 'react';

/**
 * Signals whether the bundled Inter/Lora faces actually loaded.
 * Default `false` is the safe choice: typography tokens name custom
 * families that Android would otherwise request unloaded — components
 * must only apply `fontFamily` when this context says they exist.
 */
const FontsLoadedContext = createContext(false);

export function FontsProvider({ loaded, children }: PropsWithChildren<{ loaded: boolean }>) {
  return <FontsLoadedContext.Provider value={loaded}>{children}</FontsLoadedContext.Provider>;
}

/** True only when the custom font faces finished loading successfully. */
export function useFontsLoaded(): boolean {
  return useContext(FontsLoadedContext);
}

/** Startup bound for expo-font's useFonts, which never rejects on its own. */
export const FONT_LOAD_TIMEOUT_MS = 5000;

/**
 * Bounds a possibly-forever-pending font load: returns true once the
 * load has settled (loaded or errored) or `timeoutMs` elapsed, so the
 * startup gate can release and render with system fonts. If the load
 * resolves late, `resolved` flips the return back through the same path.
 */
export function useFontReadiness(
  resolved: boolean,
  timeoutMs: number = FONT_LOAD_TIMEOUT_MS,
): boolean {
  const [timedOut, setTimedOut] = useState(false);
  useEffect(() => {
    if (resolved) return;
    const id = setTimeout(() => setTimedOut(true), timeoutMs);
    return () => clearTimeout(id);
  }, [resolved, timeoutMs]);
  return resolved || timedOut;
}
