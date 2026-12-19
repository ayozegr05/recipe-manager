import AsyncStorage from '@react-native-async-storage/async-storage';
import * as Crypto from 'expo-crypto';
import * as SecureStore from 'expo-secure-store';
import { publicUserSchema, refreshTokenSchema, type PublicUser } from '@recipe-manager/shared';
import { withTimeout } from './withTimeout';

/**
 * Two-store credential vault (Phase 3D design §2).
 *
 *  - SecureStore entry  `recipme.auth-session.v1`   → the refresh credential + user + lineage.
 *  - AsyncStorage permit `@recipme/auth-session-permit/v1` → NON-SECRET `{v,rev}` restore permission.
 *
 * A pair is restorable ONLY when `entry.rev === permit.rev`. Every commit
 * invalidates the previous permit FIRST, so any interrupted or rejected
 * commit fails closed. Mutating methods here are building blocks — the
 * AuthProvider controller calls them exclusively from inside its serialized
 * transition queue and owns ordering, generation checks and compensation.
 *
 * Keys obey the REAL expo-secure-store predicate `/^[\w.-]+$/` (a `/` in a
 * key is rejected by the published 58.0.4 module).
 */
export const ENTRY_KEY = 'recipme.auth-session.v1';
export const PERMIT_KEY = '@recipme/auth-session-permit/v1';

/** Expo documents a 2048-byte value budget for SecureStore. */
export const MAX_ENTRY_BYTES = 2048;
const READ_TIMEOUT_MS = 1_000;

export interface StoredEntry {
  v: 1;
  /** Fresh nonce per commit — commit identity for ownership guards. */
  rev: string;
  /** The revision this commit replaces (null for a first login) — freshness lineage. */
  prevRev: string | null;
  refreshToken: string;
  user: PublicUser;
  storedAt: string;
}

export interface RestorePermit {
  v: 1;
  rev: string;
}

export interface SecureAdapter {
  getItemAsync(key: string): Promise<string | null>;
  setItemAsync(key: string, value: string): Promise<void>;
  deleteItemAsync(key: string): Promise<void>;
  isAvailableAsync?(): Promise<boolean>;
}

export interface PermitAdapter {
  getItem(key: string): Promise<string | null>;
  setItem(key: string, value: string): Promise<void>;
  removeItem(key: string): Promise<void>;
}

export class VaultUnavailableError extends Error {
  override name = 'VaultUnavailableError';
}

/** `unknown` marks an unreadable store — it is NEVER evidence of absence. */
export type Observed<T> = T | null | 'unknown';
export interface VaultSnapshot {
  entry: Observed<StoredEntry>;
  permit: Observed<RestorePermit>;
}

export type VaultRead =
  | { kind: 'absent' }
  | { kind: 'corrupt' }
  | { kind: 'denied'; entry: StoredEntry }
  | { kind: 'error' }
  | { kind: 'valid'; entry: StoredEntry };

export type GuardedOutcome = 'removed' | 'deleted' | 'absent' | 'foreign';
export type ReconcileVerdict = 'committed' | 'prior-remains' | 'clean' | 'uncertain';

/**
 * Fresh nonce per commit — commit identity for ownership guards. Uses the
 * NATIVE CSPRNG through expo-crypto (`globalThis.crypto` does not exist on
 * Hermes). `getRandomBytesAsync` has NO insecure fallback (unlike the sync
 * variant, which degrades to Math.random under remote debugging); a native
 * failure rejects — the caller converts it into a typed outcome.
 */
export const nonce = async (): Promise<string> => {
  const bytes = await Crypto.getRandomBytesAsync(12);
  return `rev_${Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')}`;
};

export function parseEntry(raw: string | null): StoredEntry | null {
  if (raw == null) return null;
  try {
    const e = JSON.parse(raw) as Partial<StoredEntry> | null;
    if (!e || e.v !== 1 || typeof e.rev !== 'string') return null;
    if (!(typeof e.prevRev === 'string' || e.prevRev === null)) return null;
    if (!refreshTokenSchema.safeParse(e.refreshToken).success) return null;
    if (!publicUserSchema.safeParse(e.user).success) return null;
    if (typeof e.storedAt !== 'string') return null;
    return e as StoredEntry;
  } catch {
    return null;
  }
}

export function parsePermit(raw: string | null): RestorePermit | null {
  if (raw == null) return null;
  try {
    const p = JSON.parse(raw) as Partial<RestorePermit> | null;
    return p && p.v === 1 && typeof p.rev === 'string' ? (p as RestorePermit) : null;
  } catch {
    return null;
  }
}

export const isRestorable = (
  s: VaultSnapshot,
): s is { entry: StoredEntry; permit: RestorePermit } =>
  s.entry !== 'unknown' &&
  s.entry !== null &&
  s.permit !== 'unknown' &&
  s.permit !== null &&
  s.permit.rev === s.entry.rev;

export interface VaultOptions {
  /** Bound for every NON-MUTATING store read — a hung read yields 'unknown' evidence. */
  readTimeoutMs?: number;
}

export function createVault(sec: SecureAdapter, as: PermitAdapter, opts: VaultOptions = {}) {
  const readBound = opts.readTimeoutMs ?? READ_TIMEOUT_MS;
  const readEntry = async () => parseEntry(await sec.getItemAsync(ENTRY_KEY));
  const readPermit = async () => parsePermit(await as.getItem(PERMIT_KEY));
  /**
   * Bounded non-mutating read: rejection OR a hang resolve to 'unknown'
   * evidence — NEVER to null/'absent'. Mutations are deliberately unbounded:
   * a timed-out mutation cannot be treated as safely cancelled.
   */
  const observed = <T>(p: Promise<T>): Promise<Observed<T>> =>
    withTimeout(
      p.then(
        (v): Observed<T> => v,
        (): Observed<T> => 'unknown',
      ),
      readBound,
      'unknown',
    );
  const observedEntry = () => observed(readEntry());
  const observedPermit = () => observed(readPermit());

  /**
   * Tolerant snapshot — each store read independently bounded; a failure or
   * hang marks only that store 'unknown' and can never block the transition
   * queue or pass as evidence of absence.
   */
  async function snapshot(): Promise<VaultSnapshot> {
    const [entry, permit] = await Promise.all([observedEntry(), observedPermit()]);
    return { entry, permit };
  }

  const vault = {
    snapshot,

    /** Fail-closed restore read — error ≠ absent; bounded so a hung native read cannot freeze startup. */
    async read(timeoutMs: number = readBound): Promise<VaultRead> {
      const run = async (): Promise<VaultRead> => {
        let rawE: string | null;
        let rawP: string | null;
        try {
          [rawE, rawP] = await Promise.all([sec.getItemAsync(ENTRY_KEY), as.getItem(PERMIT_KEY)]);
        } catch {
          return { kind: 'error' };
        }
        if (rawE == null) return { kind: 'absent' };
        const entry = parseEntry(rawE);
        if (!entry) return { kind: 'corrupt' };
        const permit = parsePermit(rawP);
        if (!permit || permit.rev !== entry.rev) return { kind: 'denied', entry };
        return { kind: 'valid', entry };
      };
      return withTimeout(run(), timeoutMs, { kind: 'error' } as VaultRead);
    },

    async writeEntry(entry: StoredEntry): Promise<void> {
      // the availability probe is a read — bounded so a hung probe can't stall the queue
      if (sec.isAvailableAsync && !(await withTimeout(sec.isAvailableAsync(), readBound, false))) {
        throw new VaultUnavailableError('SecureStore is not available on this device');
      }
      const payload = JSON.stringify(entry);
      if (payload.length > MAX_ENTRY_BYTES) {
        throw new VaultUnavailableError('Credential entry exceeds the SecureStore value budget');
      }
      await sec.setItemAsync(ENTRY_KEY, payload);
    },

    writePermit: (rev: string) => as.setItem(PERMIT_KEY, JSON.stringify({ v: 1, rev })),

    /** Position-scoped: removes whatever permit exists NOW. */
    invalidatePermit: () => as.removeItem(PERMIT_KEY),

    /** Outcome-reporting guarded removal — a no-op is NEVER denial evidence by itself. */
    async invalidatePermitIfRev(rev: string): Promise<GuardedOutcome> {
      const p = await observedPermit();
      if (p === 'unknown') throw new VaultUnavailableError('permit read could not be bounded');
      if (!p) return 'absent';
      if (p.rev === rev) {
        await as.removeItem(PERMIT_KEY);
        return 'removed';
      }
      return 'foreign';
    },

    /**
     * Position-scoped entry erasure — reports what actually happened. An
     * UNREADABLE ('unknown') entry read does not stop the deletion: the
     * mutation itself is the evidence. Only an OBSERVED absence reports
     * 'absent'.
     */
    async eraseEntry(): Promise<'deleted' | 'absent'> {
      const e = await observedEntry();
      if (e === null) return 'absent';
      await sec.deleteItemAsync(ENTRY_KEY);
      return 'deleted';
    },

    async eraseEntryIfRev(rev: string): Promise<GuardedOutcome> {
      const e = await observedEntry();
      if (e === 'unknown') throw new VaultUnavailableError('entry read could not be bounded');
      if (!e) return 'absent';
      if (e.rev === rev) {
        await sec.deleteItemAsync(ENTRY_KEY);
        return 'deleted';
      }
      return 'foreign';
    },

    /**
     * Shared position-scoped denial (logout + expiry): EITHER confirmed
     * mechanism establishes denial, with independent fallback and a final
     * verification. The claim comes only from a confirmed mutation or a
     * verified unrestorable state — never from a successful no-op.
     */
    async denyAtPosition(): Promise<{ denied: boolean }> {
      let denied = false;
      try {
        await vault.invalidatePermit();
        denied = true;
      } catch {
        const current = await observedPermit(); // bounded — a hung read is 'unknown', never 'absent'
        if (current === null) {
          denied = true; // removal landed despite the rejection
        } else {
          try {
            const r = await vault.eraseEntry();
            denied = r === 'deleted' || r === 'absent';
          } catch {
            /* stays false */
          }
        }
      }
      if (denied)
        await vault.eraseEntry().catch(() => {}); // hygiene
      else {
        const chk = await snapshot();
        if (chk.entry !== 'unknown' && chk.permit !== 'unknown') denied = !isRestorable(chk);
      }
      return { denied };
    },

    /**
     * Verify-on-reject: classify what a failed commit actually left durable.
     * `clean` = restoration denial verified; `prior-remains` = a confirmed
     * prior matching pair survives; `uncertain` = state could not be
     * inspected or denied (a typed outcome, never an unclassified exception).
     */
    async reconcileCommit(attemptedRev: string): Promise<ReconcileVerdict> {
      const { entry, permit } = await snapshot();
      if (entry === 'unknown' || permit === 'unknown') return 'uncertain';
      if (entry?.rev === attemptedRev && permit?.rev === attemptedRev) return 'committed';
      const priorRemains = !!(entry && permit && permit.rev === entry.rev);
      try {
        await vault.invalidatePermitIfRev(attemptedRev);
      } catch {
        return 'uncertain';
      }
      await vault.eraseEntryIfRev(attemptedRev).catch(() => {}); // hygiene — denial already verified
      return priorRemains ? 'prior-remains' : 'clean';
    },
  };
  return vault;
}

export type Vault = ReturnType<typeof createVault>;

let defaultVault: Vault | null = null;
/** App-wide vault bound to the real native stores. */
export function getDefaultVault(): Vault {
  defaultVault ??= createVault(SecureStore, AsyncStorage);
  return defaultVault;
}
