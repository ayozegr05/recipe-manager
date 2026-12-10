/**
 * Bounds an async operation: resolves to `fallback` if `promise` has not
 * settled within `timeoutMs`. Used by startup preference loads — a hung
 * AsyncStorage read must degrade to defaults, not freeze the splash gate.
 * The underlying promise is left pending (harmless for storage reads).
 */
export async function withTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  fallback: T,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<T>((resolve) => {
    timer = setTimeout(() => resolve(fallback), timeoutMs);
  });
  try {
    return await Promise.race([promise, timedOut]);
  } finally {
    clearTimeout(timer);
  }
}
