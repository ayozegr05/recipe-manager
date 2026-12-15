/**
 * Controlled diagnostic shape for log output (Phase 3B audit items A/2).
 *
 * Two guarantees:
 *  1. No credential ever reaches a log line — every free-form string is
 *     scrubbed by `scrubText` (credential URIs, Bearer/JWT tokens,
 *     refresh-token `sid.secret` pairs and `key=value` secrets), and the
 *     scrub ALWAYS runs before truncation so a cut can't split a secret
 *     in a way that leaves fragments behind.
 *  2. Only an explicitly allowlisted diagnostic shape is emitted — never
 *     an arbitrary serialization of an untrusted object. For non-Error
 *     throws the object is described (kind + own key names) but its
 *     values are never serialized, which also makes circular references
 *     impossible to hit.
 */

const MAX_DEPTH = 5;
const MAX_VALUE_LENGTH = 500;
const MAX_EXTRA_KEYS = 10;

/**
 * Property names that may carry credentials or request payload — never
 * logged even in allowlisted shapes.
 */
const SENSITIVE_KEYS =
  /pass|secret|token|authorization|cookie|credential|uri|body|apikey|api[-_]?key/i;

/** Error own-properties that are demonstrably safe diagnostics. */
const SAFE_ERROR_PROPS = new Set(['code', 'statusCode', 'errno', 'syscall', 'type']);

const SECRET_PATTERNS: RegExp[] = [
  // scheme://user:pass@ inside any URI (mongodb, postgres, amqp, ...)
  // — password segment is greedy up to the LAST '@' so userinfo that
  //   itself contains '@' (mongodb://admin:p@ss@host/db) is fully eaten.
  /([a-z][a-z0-9+.-]*:\/\/)[^\s'"/:@]+:[^\s'"]*@/gi,
  // Bearer <token>
  /Bearer\s+[^\s'",;)]+/gi,
  // JWT compact serialization (header.payload.signature)
  /\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]*/g,
  // Opaque refresh token — {24-hex session id}.{secret}
  /\b[0-9a-f]{24}\.[A-Za-z0-9_-]{16,}/g,
  // password=hunter2 / token: abc / api_key=xyz (incl. query strings)
  /\b((?:password|passwd|pwd|secret|token|api[-_]?key|apikey|authorization|credential|cookie|session|refresh|signature|access[_-]?token|refresh[_-]?token)\s*[=:]\s*['"]?)[^\s'",;}&]+/gi,
];

/** Strips credential material from arbitrary free-form text. */
export function scrubText(text: string): string {
  let out = text;
  for (const pattern of SECRET_PATTERNS) {
    out = out.replace(pattern, (_match, p1?: string) => {
      if (typeof p1 === 'string') {
        if (p1.endsWith('://')) return `${p1}<redacted>@`; // keep scheme, drop userinfo
        if (/[:=]\s*['"]?$/.test(p1)) return `${p1}<redacted>`; // keep key=
      }
      return '<redacted>';
    });
  }
  return out;
}

/** Redact FIRST, then bound — a truncation must never split a secret. */
const clip = (s: string, max = MAX_VALUE_LENGTH) => (s.length > max ? `${s.slice(0, max)}…` : s);

/**
 * Converts any thrown value into an allowlisted diagnostic shape.
 * Error → {name, message, stack, safeScalarProps, extraProps[], cause}.
 * Non-Error → {thrown: scrubbedString} for primitives, or
 * {thrown:{type,keys[]}} for objects (values are never serialized).
 */
export function toLogSafeError(err: unknown, depth = 0): Record<string, unknown> {
  if (err instanceof Error) {
    const shape: Record<string, unknown> = {
      name: err.name,
      message: clip(scrubText(err.message)),
    };
    if (err.stack) shape.stack = clip(scrubText(err.stack));

    const extraProps: string[] = [];
    for (const [key, value] of Object.entries(err)) {
      if (key === 'name' || key === 'message' || key === 'stack' || key === 'cause') continue;
      if (SENSITIVE_KEYS.test(key)) continue;
      if (SAFE_ERROR_PROPS.has(key)) {
        shape[key] = clip(scrubText(String(value)), 100);
      } else if (extraProps.length < MAX_EXTRA_KEYS) {
        // Property existence is useful; property values are untrusted.
        extraProps.push(key);
      }
    }
    if (extraProps.length) shape.extraProps = extraProps;

    if (err.cause !== undefined) {
      shape.cause = depth < MAX_DEPTH ? toLogSafeError(err.cause, depth + 1) : '<depth-capped>';
    }
    return shape;
  }

  if (typeof err === 'string') return { thrown: clip(scrubText(err)) };
  if (typeof err === 'number' || typeof err === 'boolean' || typeof err === 'bigint') {
    return { thrown: String(err) };
  }
  if (err === null || err === undefined) return { thrown: String(err) };
  if (typeof err === 'function' || typeof err === 'symbol') return { thrown: String(err) };

  // Object/array throw — describe structure only; values are untrusted.
  const allKeys = Object.keys(err as object);
  const keys = allKeys.filter((k) => !SENSITIVE_KEYS.test(k)).slice(0, MAX_EXTRA_KEYS);
  const hidden = allKeys.length - keys.length;
  return {
    thrown: {
      type: Array.isArray(err) ? 'array' : 'object',
      keys,
      ...(hidden > 0 ? { omitted: hidden } : {}),
    },
  };
}
