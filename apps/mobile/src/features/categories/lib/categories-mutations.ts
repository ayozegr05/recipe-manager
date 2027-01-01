import { ApiError, ApiNetworkError, ApiTimeoutError } from '@/lib/api-client';

/**
 * Custom-category mutation seam (Phase 5.1c, design §3.4/D3) — the
 * pure half: name validation and error classification. The stateful
 * half (owner fencing, write-through commit, generation coordination)
 * lives in CategoriesProvider; this module carries zero React state so
 * every classification is unit-testable in isolation.
 *
 * Doctrine:
 *  - Mutations are ONLINE-ONLY and NEVER queued — there is no local
 *    intent, no journal, nothing durable before the server confirms
 *    (invariant 6). A transport failure therefore produces no local
 *    effect whatsoever — but it also cannot prove the SERVER applied
 *    nothing: the request may have landed before the connection died
 *    (R12). The honest classification for any transport/timeout
 *    failure is 'uncertain', never "failed cleanly".
 *  - Definitive server rejections map to typed kinds whose copies
 *    name the real cause — never a generic fallback when a typed
 *    verdict exists.
 */

/** Client-side name check mirroring the server contract exactly
 * (trimmed 1–40 chars, not whitespace-only). Pre-validating locally
 * spares a round-trip for input the server would reject verbatim —
 * the server stays the sole authority. */
export type CategoryNameValidation = 'ok' | 'required' | 'too-long' | 'whitespace-only';

export function validateCategoryNameInput(raw: string): CategoryNameValidation {
  const trimmed = raw.trim();
  if (trimmed.length === 0) return 'required';
  if (trimmed.length > 40) return 'too-long';
  if (trimmed.replace(/\s+/g, '').length === 0) return 'whitespace-only';
  return 'ok';
}

export type CategoryMutationErrorKind =
  /** Transport failure or timeout AFTER dispatch — the server may or
   * may not have applied the change (R12 accepted residual). Copy
   * must never claim either outcome. */
  | 'uncertain'
  /** 409 CATEGORY_NAME_DUPLICATE — normalization-exact collision. */
  | 'duplicate'
  /** 403 CATEGORY_LIMIT — the 24-custom ceiling. */
  | 'limit'
  /** 409 CATEGORY_REASSIGN_TARGET_GONE — destination deleted
   * concurrently; the user re-picks (design §3.2a case (a)). */
  | 'target-gone'
  /** 409 CATEGORY_CONCURRENT_MODIFICATION — retry budget exhausted
   * server-side under a concurrent write race. */
  | 'concurrent'
  /** 400 CATEGORY_REASSIGN_INVALID — missing/itself destination. */
  | 'reassign-invalid'
  /** 404 — the victim is already gone (or never existed for this
   * owner); the catalog self-heals on the next refresh. */
  | 'not-found'
  /** 422 UPGRADE_REQUIRED — stale client train (design §3.3a layer 2). */
  | 'upgrade-required'
  /** 422 CATEGORY_VALIDATION_FAILED — server rejected the payload
   * shape (client pre-validation should have caught it; surfaced
   * honestly rather than crashed). */
  | 'validation'
  /** Everything else — 5xx, auth rejection after the refresh machinery
   * exhausted, unparseable verdicts. NEVER used when a typed verdict
   * exists. */
  | 'failed';

export function classifyMutationError(err: unknown): CategoryMutationErrorKind {
  if (err instanceof ApiNetworkError || err instanceof ApiTimeoutError) return 'uncertain';
  if (err instanceof Error && err.name === 'AbortError') return 'uncertain';
  if (err instanceof ApiError) {
    if (err.status === 409 && err.code === 'CATEGORY_NAME_DUPLICATE') return 'duplicate';
    if (err.status === 403 && err.code === 'CATEGORY_LIMIT') return 'limit';
    if (err.status === 409 && err.code === 'CATEGORY_REASSIGN_TARGET_GONE') return 'target-gone';
    if (err.status === 409 && err.code === 'CATEGORY_CONCURRENT_MODIFICATION') return 'concurrent';
    if (err.status === 400 && err.code === 'CATEGORY_REASSIGN_INVALID') return 'reassign-invalid';
    // 503 TRANSACTION_OUTCOME_UNCERTAIN — the server's own commit
    // verdict was lost (the transaction runner could not prove either
    // outcome). Definitively uncertain BY THE SERVER'S OWN ACCOUNT:
    // the change may be fully applied, partially visible only after
    // refresh, or absent — copy must never claim success or failure.
    if (err.status === 503 && err.code === 'TRANSACTION_OUTCOME_UNCERTAIN') return 'uncertain';
    if (err.status === 404) return 'not-found';
    if (err.status === 422 && err.code === 'UPGRADE_REQUIRED') return 'upgrade-required';
    if (err.status === 422 && err.code === 'CATEGORY_VALIDATION_FAILED') return 'validation';
    // A transport-level rejection (network died mid-response) can also
    // surface as an ApiError with an unparseable/short envelope — but
    // those are still definitive HTTP statuses, EXCEPT INVALID_RESPONSE
    // on a 2xx, which means the server DID apply the mutation yet the
    // client cannot confirm the shape: honest uncertainty.
    if (err.code === 'INVALID_RESPONSE') return 'uncertain';
    return 'failed';
  }
  return 'failed';
}

/** The outcome vocabulary of one mutation attempt — a discriminated
 * union so UI surfaces can never confuse success with a typed refusal. */
export type CategoryMutationResult =
  | { kind: 'success' }
  | { kind: 'error'; error: CategoryMutationErrorKind }
  /** Another mutation is in flight for THIS owner generation, or the
   * catalog has not finished its first cache read — zero network, zero
   * state change. The UI normally prevents this (affordances disabled);
   * the seam enforces it regardless. */
  | { kind: 'busy' }
  /** The owner generation died before start or before the result could
   * apply — the mutation is inert end-to-end (a request started under
   * session A NEVER modifies session B's state). */
  | { kind: 'stale' };

/** The write-through delta the server confirmed — applied onto the
 * current catalog by stableId, so any base (even one a refresh raced
 * and re-committed mid-flight) converges to the confirmed truth for
 * the touched category. Canonical catalog ORDER is re-established by
 * the next refresh; write-through order is append/update/remove. */
export type CategoryWriteDelta =
  | { op: 'upsert'; stableId: string; name: string; updatedAt: string }
  | { op: 'remove'; stableId: string };

export function applyWriteDelta(
  customs: readonly { stableId: string; name: string; updatedAt: string }[],
  delta: CategoryWriteDelta,
): { stableId: string; name: string; updatedAt: string }[] {
  if (delta.op === 'remove') return customs.filter((c) => c.stableId !== delta.stableId);
  const existing = customs.findIndex((c) => c.stableId === delta.stableId);
  const entry = { stableId: delta.stableId, name: delta.name, updatedAt: delta.updatedAt };
  if (existing === -1) return [...customs, entry];
  return customs.map((c, i) => (i === existing ? entry : c));
}
