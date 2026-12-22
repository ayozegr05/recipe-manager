/**
 * Cross-instance partition coordination (Phase 4D shared seam) — the
 * per-partition lock + claimant protocol extracted from
 * `remote-recipe-store.ts` so the guest local store, the per-owner
 * remote stores and the migration journal share ONE serialization
 * point per storage partition.
 *
 * Re-login under the same owner (or a guest → authed → guest cycle)
 * creates a new store generation while the old one may still hold
 * storage ops in flight — a stale `setItem` landing last would clobber
 * the new generation's state. Every storage op on a partition key
 * serializes through `withPartitionLock`; a persist executes only
 * while its store remains the latest claimed generation (checked
 * inside the lock — never silently durable).
 */

/** A store generation's claim token on a partition — one per instance. */
export type PartitionClaim = symbol;

const partitionLocks = new Map<string, Promise<unknown>>();
const partitionClaimants = new Map<string, PartitionClaim>();

/** Mint the claim token for a new store generation. */
export function createPartitionClaim(label: string): PartitionClaim {
  return Symbol(label);
}

/** Serialize an async storage op on `key` — ordering guaranteed. */
export function withPartitionLock<T>(key: string, run: () => Promise<T>): Promise<T> {
  const prev = partitionLocks.get(key) ?? Promise.resolve();
  const next = prev.then(run, run);
  partitionLocks.set(key, next);
  return next;
}

/**
 * Claim the partition for this generation. Call INSIDE the lock (the
 * hydrate pattern): a stale generation's in-flight write can only
 * queue before this claim (and land, consistent) or after it (and be
 * skipped by `holdsPartitionClaim`).
 */
export function claimPartition(key: string, claim: PartitionClaim): void {
  partitionClaimants.set(key, claim);
}

/** True while `claim` is still the partition's latest generation. */
export function holdsPartitionClaim(key: string, claim: PartitionClaim): boolean {
  return partitionClaimants.get(key) === claim;
}
