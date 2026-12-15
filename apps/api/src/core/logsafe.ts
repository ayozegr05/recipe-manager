import { redactCredentials } from './db';

/**
 * Controlled diagnostic shape for log output (Phase 3B audit item A).
 *
 * Serializing arbitrary error objects can leak credentials (connection
 * strings echoed by drivers), request bodies, tokens or deep cause
 * chains. `toLogSafeError` produces an explicit, bounded shape:
 * name/message/stack (all credential-redacted), a `code` when present,
 * a bounded cause chain, and own enumerable scalar properties except
 * anything whose key looks sensitive.
 */

const SENSITIVE_KEYS =
  /pass|secret|token|authorization|cookie|credential|uri|body|apikey|api[-_]?key/i;
const MAX_DEPTH = 5;
const MAX_VALUE_LENGTH = 500;

export function toLogSafeError(err: unknown, depth = 0): Record<string, unknown> {
  if (err instanceof Error) {
    const shape: Record<string, unknown> = {
      name: err.name,
      message: redactCredentials(err.message),
    };
    if (err.stack) shape.stack = redactCredentials(err.stack);

    for (const [key, value] of Object.entries(err)) {
      if (key === 'message' || key === 'stack' || key === 'name' || key === 'cause') continue;
      if (SENSITIVE_KEYS.test(key)) continue;
      if (typeof value === 'string') {
        shape[key] = redactCredentials(value.slice(0, MAX_VALUE_LENGTH));
      } else if (typeof value === 'number' || typeof value === 'boolean') {
        shape[key] = value;
      }
    }
    if (err.cause !== undefined && depth < MAX_DEPTH) {
      shape.cause = toLogSafeError(err.cause, depth + 1);
    }
    return shape;
  }

  // Non-Error throws (string, number, object) — normalize to a bounded shape.
  let repr: string;
  try {
    repr = typeof err === 'string' ? err : (JSON.stringify(err) ?? String(err));
  } catch {
    repr = String(err);
  }
  return { thrown: redactCredentials(repr.slice(0, MAX_VALUE_LENGTH)) };
}
