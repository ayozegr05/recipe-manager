import * as SecureStore from 'expo-secure-store';
import { MemStore, deferred, isValidSecureStoreKey } from '@/test-utils/mem-store';
import { entryOf, SID_A, user } from '@/test-utils/auth-harness';
import {
  ENTRY_KEY,
  MAX_ENTRY_BYTES,
  PERMIT_KEY,
  VaultUnavailableError,
  createVault,
  parseEntry,
} from '../secure-vault';

const mk = (opts?: Parameters<typeof createVault>[2]) => {
  const secM = new Map<string, string>();
  const asM = new Map<string, string>();
  const sec = new MemStore(secM, { keyCheck: true });
  const as = new MemStore(asM);
  return { secM, asM, sec, as, vault: createVault(sec, as, opts) };
};
const seed = (m: ReturnType<typeof mk>, entryRev: string, permitRev: string | null = entryRev) => {
  m.secM.set(ENTRY_KEY, JSON.stringify(entryOf(entryRev, null, SID_A, 'sec')));
  if (permitRev) m.asM.set(PERMIT_KEY, JSON.stringify({ v: 1, rev: permitRev }));
};

describe('secure-vault keys', () => {
  it('uses keys accepted by the REAL expo-secure-store predicate (a "/" key is rejected)', async () => {
    expect(isValidSecureStoreKey(ENTRY_KEY)).toBe(true);
    expect(isValidSecureStoreKey('recipme/auth-session/v1')).toBe(false);
    const store = (SecureStore as unknown as { __store: MemStore }).__store;
    await expect(store.setItemAsync('recipme/auth-session/v1', 'x')).rejects.toThrow(/Invalid key/);
    await store.setItemAsync(ENTRY_KEY, 'x');
    expect(await store.getItemAsync(ENTRY_KEY)).toBe('x');
    await store.deleteItemAsync(ENTRY_KEY);
  });
});

describe('secure-vault read classification (fail closed)', () => {
  it('absent / corrupt / denied (no permit | mismatched permit) / valid', async () => {
    const m = mk();
    expect((await m.vault.read()).kind).toBe('absent');
    m.secM.set(ENTRY_KEY, 'not-json{{');
    expect((await m.vault.read()).kind).toBe('corrupt');
    m.secM.set(ENTRY_KEY, JSON.stringify(entryOf('r1', null, SID_A, 's')));
    expect((await m.vault.read()).kind).toBe('denied');
    m.asM.set(PERMIT_KEY, JSON.stringify({ v: 1, rev: 'other' }));
    expect((await m.vault.read()).kind).toBe('denied');
    m.asM.set(PERMIT_KEY, JSON.stringify({ v: 1, rev: 'r1' }));
    expect((await m.vault.read()).kind).toBe('valid');
  });

  it('a rejected read is "error", never "absent"', async () => {
    const m = mk();
    seed(m, 'r1');
    m.sec.failNext('get');
    expect((await m.vault.read()).kind).toBe('error');
  });

  it('a hung native read degrades to "error" within the bound', async () => {
    const m = mk();
    seed(m, 'r1');
    m.sec.hold('get', ENTRY_KEY, new Promise(() => {}));
    expect((await m.vault.read(20)).kind).toBe('error');
  });

  it('entry shape is strictly validated (token shape, user contract)', () => {
    const good = entryOf('r', null, SID_A, 's');
    expect(parseEntry(JSON.stringify(good))).not.toBeNull();
    expect(parseEntry(JSON.stringify({ ...good, refreshToken: 'bad' }))).toBeNull();
    expect(parseEntry(JSON.stringify({ ...good, user: { id: 'x' } }))).toBeNull();
    expect(parseEntry(JSON.stringify({ ...good, prevRev: 5 }))).toBeNull();
    expect(parseEntry(null)).toBeNull();
  });
});

describe('secure-vault writes', () => {
  it('oversized payloads and unavailable SecureStore raise a typed error (never silent)', async () => {
    const m = mk();
    const big = {
      ...entryOf('r', null, SID_A, 's'),
      user: { ...user('u'), displayName: 'x'.repeat(MAX_ENTRY_BYTES) },
    };
    await expect(m.vault.writeEntry(big)).rejects.toBeInstanceOf(VaultUnavailableError);
    expect(m.sec.mutations).toBe(0);

    const unavailable = createVault(
      { ...m.sec, isAvailableAsync: async () => false } as never,
      m.as,
    );
    await expect(unavailable.writeEntry(entryOf('r', null, SID_A, 's'))).rejects.toBeInstanceOf(
      VaultUnavailableError,
    );
  });
});

describe('guarded operations report explicit outcomes', () => {
  it('invalidatePermitIfRev: removed / absent / foreign (a no-op is not denial evidence)', async () => {
    const m = mk();
    expect(await m.vault.invalidatePermitIfRev('r1')).toBe('absent');
    m.asM.set(PERMIT_KEY, JSON.stringify({ v: 1, rev: 'r2' }));
    expect(await m.vault.invalidatePermitIfRev('r1')).toBe('foreign');
    expect(m.as.mutations).toBe(0);
    expect(await m.vault.invalidatePermitIfRev('r2')).toBe('removed');
    expect(m.asM.has(PERMIT_KEY)).toBe(false);
  });

  it('eraseEntryIfRev: deleted / absent / foreign', async () => {
    const m = mk();
    expect(await m.vault.eraseEntryIfRev('r1')).toBe('absent');
    seed(m, 'r2', null);
    expect(await m.vault.eraseEntryIfRev('r1')).toBe('foreign');
    expect(m.sec.mutations).toBe(0);
    expect(await m.vault.eraseEntryIfRev('r2')).toBe('deleted');
  });
});

describe('denyAtPosition (shared logout/expiry denial)', () => {
  it('permit removal alone establishes denial', async () => {
    const m = mk();
    seed(m, 'r1');
    expect((await m.vault.denyAtPosition()).denied).toBe(true);
    expect((await m.vault.read()).kind).toBe('absent');
  });

  it('permit removal fails → independent entry deletion establishes denial', async () => {
    const m = mk();
    seed(m, 'r1');
    m.as.failNext('del');
    expect((await m.vault.denyAtPosition()).denied).toBe(true);
    expect(m.sec.ops).toContain(`del:${ENTRY_KEY}`);
    expect((await m.vault.read()).kind).toBe('absent');
  });

  it('both mechanisms fail → not denied, pair still restorable (honest)', async () => {
    const m = mk();
    seed(m, 'r1');
    m.as.failNext('del');
    m.sec.failNext('del');
    expect((await m.vault.denyAtPosition()).denied).toBe(false);
    expect((await m.vault.read()).kind).toBe('valid');
  });

  it('permit removal lands then rejects → verified by re-read, no false failure', async () => {
    const m = mk();
    seed(m, 'r1');
    m.as.failNext('del', { committed: true });
    expect((await m.vault.denyAtPosition()).denied).toBe(true);
  });
});

describe('reconcileCommit (verify-on-reject)', () => {
  it('classifies committed / prior-remains / clean / uncertain', async () => {
    const m = mk();
    seed(m, 'rNew');
    expect(await m.vault.reconcileCommit('rNew')).toBe('committed');

    const prior = mk();
    seed(prior, 'rOld');
    expect(await prior.vault.reconcileCommit('rNew')).toBe('prior-remains');

    const clean = mk();
    expect(await clean.vault.reconcileCommit('rNew')).toBe('clean');

    const unreadable = mk();
    seed(unreadable, 'rNew');
    unreadable.sec.failNext('get');
    expect(await unreadable.vault.reconcileCommit('rNew')).toBe('uncertain');
  });

  it('an operation held at a barrier does not block independent store reads', async () => {
    const m = mk();
    seed(m, 'r1');
    const gate = deferred();
    m.sec.hold('get', ENTRY_KEY, gate.promise);
    const snapP = m.vault.snapshot();
    expect(await m.as.getItem(PERMIT_KEY)).not.toBeNull();
    gate.resolve();
    expect((await snapP).entry).not.toBe('unknown');
  });
});

describe('bounded non-mutating reads (P1-03)', () => {
  it('hung reads on BOTH stores resolve to unknown evidence — never absent, never blocking', async () => {
    const m = mk({ readTimeoutMs: 20 });
    seed(m, 'r1');
    m.sec.holdAlways('get', ENTRY_KEY);
    m.as.holdAlways('get', PERMIT_KEY);
    const s = await m.vault.snapshot();
    expect(s).toEqual({ entry: 'unknown', permit: 'unknown' });
    m.sec.release();
    m.as.release();
    const s2 = await m.vault.snapshot();
    expect(s2.entry !== 'unknown' && s2.entry?.rev).toBe('r1'); // real state once released
  });

  it('a hung guarded read rejects as unavailable — it can never report absent', async () => {
    const m = mk({ readTimeoutMs: 20 });
    seed(m, 'r1');
    m.sec.holdAlways('get', ENTRY_KEY);
    m.as.holdAlways('get', PERMIT_KEY);
    await expect(m.vault.eraseEntryIfRev('r1')).rejects.toBeInstanceOf(VaultUnavailableError);
    await expect(m.vault.invalidatePermitIfRev('r1')).rejects.toBeInstanceOf(VaultUnavailableError);
    expect(m.sec.mutations + m.as.mutations).toBe(0); // no blind mutation on unknown evidence
  });

  it('eraseEntry still issues the delete when its read hangs — the mutation itself is the evidence', async () => {
    const m = mk({ readTimeoutMs: 20 });
    seed(m, 'r1');
    m.sec.holdAlways('get', ENTRY_KEY);
    expect(await m.vault.eraseEntry()).toBe('deleted');
    expect(m.secM.has(ENTRY_KEY)).toBe(false);
  });

  it('denyAtPosition with hung reads + failing mutations → not denied, nothing falsely claimed', async () => {
    const m = mk({ readTimeoutMs: 20 });
    seed(m, 'r1');
    m.sec.holdAlways('get', ENTRY_KEY);
    m.as.holdAlways('get', PERMIT_KEY);
    m.as.failNext('del');
    m.sec.failNext('del');
    expect((await m.vault.denyAtPosition()).denied).toBe(false);
    m.sec.release();
    m.as.release();
    expect((await m.vault.read()).kind).toBe('valid'); // honestly still restorable
  });
});
