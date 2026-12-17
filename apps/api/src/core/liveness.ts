import { RequestExpiredError } from './errors';

/**
 * Request liveness predicate, injected by the route layer. Checked
 * IMMEDIATELY BEFORE every database mutation dispatch — including
 * after awaited reads and hashing work — so a request that expired or
 * disconnected while async work ran never starts a write. A write
 * already dispatched when liveness flips is NOT rolled back (outcome
 * documented as uncertain; see docs/follow-ups.md).
 *
 * Shared by auth.service and token-service (Phase 3C) — kept in core so
 * neither service module has to import the other.
 */
export type RequestLiveness = () => boolean;

export const ALWAYS_ALIVE: RequestLiveness = () => true;

export function assertAlive(alive: RequestLiveness): void {
  if (!alive()) throw new RequestExpiredError();
}
