import AsyncStorage from '@react-native-async-storage/async-storage';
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

export const nonce = (): string => {
  const bytes = new Uint8Array(12);
  globalThis.crypto.getRandomValues(bytes);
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

export function createVault(sec: SecureAdapter, as: PermitAdapter) {
  const readEntry = async () => parseEntry(await sec.getItemAsync(ENTRY_KEY));
  const readPermit = async () => parsePermit(await as.getItem(PERMIT_KEY));

  /** Tolerant snapshot — each store read independently; one failure never blocks the other. */
  async function snapshot(): Promise<VaultSnapshot> {
    let entry: Observed<StoredEntry> = 'unknown';
    let permit: Observed<RestorePermit> = 'unknown';
    try {
      entry = await readEntry();
    } catch {
      /* stays unknown */
    }
    try {
      permit = await readPermit();
    } catch {
      /* stays unknown */
    }
    return { entry, permit };
  }

  const vault = {
    snapshot,

    /** Fail-closed restore read — error ≠ absent; bounded so a hung native read cannot freeze startup. */
    async read(timeoutMs: number = READ_TIMEOUT_MS): Promise<VaultRead> {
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
      if (sec.isAvailableAsync && !(await sec.isAvailableAsync())) {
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
      const p = await readPermit();
      if (!p) return 'absent';
      if (p.rev === rev) {
        await as.removeItem(PERMIT_KEY);
        return 'removed';
      }
      return 'foreign';
    },

    /** Position-scoped entry erasure — reports what actually happened. */
    async eraseEntry(): Promise<'deleted' | 'absent'> {
      const e = await readEntry();
      if (!e) return 'absent';
      await sec.deleteItemAsync(ENTRY_KEY);
      return 'deleted';
    },

    async eraseEntryIfRev(rev: string): Promise<GuardedOutcome> {
      const e = await readEntry();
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
        let current: Observed<RestorePermit> = 'unknown';
        try {
          current = await readPermit();
        } catch {
          /* unknown */
        }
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
