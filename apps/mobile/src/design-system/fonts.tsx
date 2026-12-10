import { createContext, useContext, type PropsWithChildren } from 'react';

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
