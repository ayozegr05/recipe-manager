/**
 * Allowlisted diagnostic representation for log output (Phase 3B audit
 * items A/2, hardened in re-audit finding 1).
 *
 * Principle: NO untrusted free-form text is ever logged. Scrubbing
 * arbitrary messages/stacks with regexes is insufficient — credentials
 * hide inside quoted JSON, percent-encoded names and unlabelled text.
 * Instead, errors are described by an explicitly allowlisted shape:
 *
 *   Error  → { name, category, code?, statusCode?, errno?, syscall?,
 *              codeName?, signal?, type?, extraProps?: [keyNames],
 *              cause?: <same shape, depth-capped> }
 *   other  → { thrown: primitiveValue | {type, length} | {type, keys[]} }
 *
 * Messages, stacks, arbitrary property values and arbitrary object
 * serializations are never emitted. `name`/`category` are class
 * identifiers (developer/trusted), the scalar props are enumerated
 * operational metadata, and cause chains are bounded (circular-safe).
 */

const MAX_DEPTH = 5;
const MAX_KEYS = 10;

/** Property names that may carry credentials or request payload — never
 * logged even as key names. */
const SENSITIVE_KEYS =
  /pass|secret|token|authorization|cookie|credential|uri|body|apikey|api[-_]?key/i;

/** Own enumerable Error props that are enumerated metadata (not text). */
const SAFE_ERROR_PROPS = new Set([
  'code',
  'codeName',
  'statusCode',
  'errno',
  'syscall',
  'signal',
  'type',
]);

/** Coarse error family — a trusted classifier, not free text. */
function errorCategory(err: Error): string {
  const name = typeof err?.name === 'string' ? err.name : '';
  if (name === 'AppError') return 'app';
  if (
    name.startsWith('Mongo') ||
    name === 'MongooseError' ||
    name === 'ValidationError' ||
    name === 'CastError'
  ) {
    return 'mongo';
  }
  if (typeof (err as { type?: unknown }).type === 'string') return 'client';
  return 'unexpected';
}

const SAFE_SCALAR = (v: unknown) =>
  typeof v === 'string' && v.length <= 64
    ? v
    : typeof v === 'number' || typeof v === 'boolean'
      ? v
      : undefined;

/**
 * Structural Error check — covers real Errors AND cross-realm Error
 * objects (Jest VM, workers) plus error-like thrown objects
 * ({name,message,stack} or {type,message,stack}), which get the same
 * allowlisted treatment instead of an opaque object dump.
 */
const isErrorLike = (v: unknown): v is Error & Record<string, unknown> =>
  typeof v === 'object' &&
  v !== null &&
  (typeof (v as { name?: unknown }).name === 'string' ||
    (typeof (v as { message?: unknown }).message === 'string' &&
      typeof (v as { stack?: unknown }).stack === 'string'));

/**
 * Converts any thrown value into the allowlisted diagnostic shape.
 * No message, stack or property VALUE is ever emitted — only error
 * identity, category, enumerated codes and surviving key names.
 */
export function toLogSafeError(err: unknown, depth = 0): Record<string, unknown> {
  if (err instanceof Error || isErrorLike(err)) {
    const rec = err as unknown as Record<string, unknown>;
    const shape: Record<string, unknown> = {
      name:
        typeof rec.name === 'string' ? rec.name : typeof rec.type === 'string' ? rec.type : 'Error',
      category: errorCategory(err as Error),
    };
    const extraProps: string[] = [];
    for (const [key, value] of Object.entries(rec)) {
      if (key === 'name' || key === 'message' || key === 'stack' || key === 'cause') continue;
      if (SENSITIVE_KEYS.test(key)) continue;
      if (SAFE_ERROR_PROPS.has(key)) {
        const scalar = SAFE_SCALAR(value);
        if (scalar !== undefined) shape[key] = scalar;
      } else if (extraProps.length < MAX_KEYS) {
        // Property existence is useful; property values are untrusted.
        extraProps.push(key);
      }
    }
    if (extraProps.length) shape.extraProps = extraProps;

    if (rec.cause !== undefined) {
      shape.cause = depth < MAX_DEPTH ? toLogSafeError(rec.cause, depth + 1) : '<depth-capped>';
    }
    return shape;
  }

  if (typeof err === 'string') {
    // A thrown string is pure untrusted text — log only its shape.
    return { thrown: { type: 'string', length: err.length } };
  }
  if (typeof err === 'number' || typeof err === 'boolean' || typeof err === 'bigint') {
    return { thrown: String(err) };
  }
  if (err === null || err === undefined) return { thrown: String(err) };
  if (typeof err === 'function' || typeof err === 'symbol') return { thrown: String(err) };

  // Object/array throw — describe structure only; values are untrusted.
  const allKeys = Object.keys(err as object);
  const keys = allKeys.filter((k) => !SENSITIVE_KEYS.test(k)).slice(0, MAX_KEYS);
  const hidden = allKeys.length - keys.length;
  return {
    thrown: {
      type: Array.isArray(err) ? 'array' : 'object',
      keys,
      ...(hidden > 0 ? { omitted: hidden } : {}),
    },
  };
}

// --- Connection-string scrubbing (kept for driver error sanitization) --------

const URI_CREDENTIALS = /([a-z][a-z0-9+.-]*:\/\/)[^\s'"/:@]+:[^\s'"]*@/gi;

/**
 * Strips `scheme://user:pass@` credentials from a URI-bearing string —
 * greedy to the LAST '@' so userinfo containing '@' is fully eaten.
 * Used by `sanitizeMongoError` for driver messages that echo the
 * connection string; NOT used for general error text (see the
 * allowlisted shape above).
 */
export function redactCredentials(text: string): string {
  return text.replace(URI_CREDENTIALS, '$1<redacted>@');
}
