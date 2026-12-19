import * as Crypto from 'expo-crypto';
import { deferred, waitFor } from '@/test-utils/mem-store';
import {
  ENTRY_KEY,
  PERMIT_KEY,
  SID_A,
  TEST_PW,
  SID_B,
  apiFail,
  entryOf,
  loginBody,
  mkStack,
  refreshBody,
  signInA,
  snap,
  standardAccounts,
  supersedeDuringReconcile,
  tok,
  user,
} from '@/test-utils/auth-harness';

const tokensA = { accessToken: 'atN', refreshToken: tok(SID_A, 'new') };
const commit = (m: ReturnType<typeof mkStack>, prevRev: string | null = null, tokens = tokensA) =>
  m.controller.commitCredentials(tokens, user('uA'), {
    gen: m.controller.currentGeneration,
    prevRev,
  });

describe('commit protocol — uncertain write outcomes (A1)', () => {
  it('entry write rejects BEFORE mutation → prior pair already denied; fail closed; honest failure', async () => {
    const m = mkStack();
    m.asM.set(PERMIT_KEY, JSON.stringify({ v: 1, rev: 'r0' }));
    m.secM.set(ENTRY_KEY, JSON.stringify(entryOf('r0', null, SID_A, 'old')));
    m.sec.failNext('set');
    const c = await commit(m, 'r0');
    expect(c.kind).toBe('write-failed');
    expect((await m.restart()).kind).toBe('denied');
    expect(m.controller.activeEntry).toBeNull();
  });

  it('permit write commits THEN rejects → reconcile confirms the landed pair', async () => {
    const m = mkStack();
    m.as.failNext('set', { committed: true });
    expect((await commit(m)).kind).toBe('ok');
    expect((await m.restart()).kind).toBe('valid');
    expect(snap(m).status).toBe('authenticated');
  });

  it('entry lands, permit rejects, compensating erase fails → denial VERIFIED; tokens never enter memory', async () => {
    const m = mkStack();
    m.as.failNext('set');
    m.sec.failNext('del');
    expect((await commit(m)).kind).toBe('write-failed');
    expect(m.controller.activeEntry).toBeNull();
    expect((await m.restart()).kind).toBe('denied'); // stray entry unrestorable without its permit
  });

  it('invalidate-first rejects but may have landed: outcome is reconciled, never assumed unchanged', async () => {
    const m = mkStack();
    m.secM.set(ENTRY_KEY, JSON.stringify(entryOf('r0', null, SID_A, 'old')));
    m.asM.set(PERMIT_KEY, JSON.stringify({ v: 1, rev: 'r0' }));
    m.as.failNext('del', { committed: true }); // the removal LANDS then rejects
    const c = await commit(m, 'r0');
    expect(c.kind).toBe('write-failed');
    expect((await m.restart()).kind).not.toBe('valid');
  });

  it('verification-read failure → typed write-uncertain; restorable pair reported honestly', async () => {
    const m = mkStack();
    m.as.failNext('set', { committed: true });
    m.sec.failNext('get');
    const c = await commit(m);
    expect(c.kind).toBe('write-uncertain');
    expect(m.controller.activeEntry).toBeNull();
    expect((await m.restart()).kind).toBe('valid');
  });

  it('crash between entry and permit writes → restart denied', async () => {
    const m = mkStack();
    m.secM.set(ENTRY_KEY, JSON.stringify(entryOf('rc', null, SID_A, 's')));
    expect((await m.restart()).kind).toBe('denied');
  });

  it('oversized entry → typed vault-unavailable, nothing restorable', async () => {
    const m = mkStack();
    const big = { ...user('uA'), displayName: 'x'.repeat(4000) };
    const c = await m.controller.commitCredentials(tokensA, big, { gen: 0, prevRev: null });
    expect(c.kind).toBe('vault-unavailable');
    expect((await m.restart()).kind).not.toBe('valid');
  });
});

describe('generation protection (A3)', () => {
  it('delayed login A after login B committed → superseded; B survives restart', async () => {
    const m = mkStack();
    const loginA = deferred<ReturnType<typeof loginBody>>();
    const loginB = deferred<ReturnType<typeof loginBody>>();
    let n = 0;
    m.api.on('login', () => (++n === 1 ? loginA.promise : loginB.promise));
    const pA = m.controller.signIn('a@x.test', 'pw');
    const pB = m.controller.signIn('b@x.test', 'pw');
    loginB.resolve(loginBody('uB', SID_B, 'secB', 'atB'));
    await pB;
    loginA.resolve(loginBody('uA', SID_A, 'secA', 'atA'));
    expect((await pA).kind).toBe('superseded');
    const rd = await m.restart();
    expect(rd.kind === 'valid' && rd.entry.user.id).toBe('uB');
  });

  it('stale login FAILURE is discarded — does not disturb the new generation', async () => {
    const m = mkStack();
    const loginA = deferred<never>();
    const loginB = deferred<ReturnType<typeof loginBody>>();
    let n = 0;
    m.api.on('login', () => (++n === 1 ? loginA.promise : loginB.promise));
    const pA = m.controller.signIn('a@x.test', 'pw');
    const pB = m.controller.signIn('b@x.test', 'pw');
    loginB.resolve(loginBody('uB', SID_B, 'secB', 'atB'));
    await pB;
    loginA.reject(apiFail(401, 'INVALID_CREDENTIALS'));
    expect((await pA).kind).toBe('superseded');
    expect(snap(m).status).toBe('authenticated');
  });

  it('supersession after the permit write was dispatched → in-job compensation denies the pair', async () => {
    const m = mkStack();
    const gate = deferred();
    m.as.hold('set', PERMIT_KEY, gate.promise);
    const commitP = commit(m);
    await waitFor(() => m.as.ops.includes(`set:${PERMIT_KEY}`));
    m.api.on('logout', () => ({}));
    const outP = m.controller.signOut(); // bumps gen synchronously; its job queues BEHIND the held commit
    gate.resolve();
    const [c] = await Promise.all([commitP, outP]);
    expect(c.kind).toBe('superseded');
    expect((await m.restart()).kind).not.toBe('valid');
  });

  it('superseded commit whose permit landed then rejected → verified + denied before queue release (V7)', async () => {
    const m = mkStack();
    const gate = deferred();
    m.as.hold('set', PERMIT_KEY, gate.promise);
    m.as.failNext('set', { committed: true });
    const a = commit(m);
    await waitFor(() => m.as.ops.includes(`set:${PERMIT_KEY}`));
    m.api.on('login', () => {
      throw apiFail(401, 'INVALID_CREDENTIALS');
    });
    expect((await m.controller.signIn('b@x.test', 'pw')).kind).toBe('rejected'); // supersedes
    gate.resolve();
    expect((await a).kind).toBe('superseded');
    expect(snap(m).status).toBe('guest');
    expect(m.controller.activeEntry).toBeNull();
    expect((await m.restart()).kind).not.toBe('valid');
  });

  it('supersession DURING verify-on-reject → never publishes; denied in the same job (G7)', async () => {
    const m = mkStack();
    const ra = await supersedeDuringReconcile(m);
    expect(ra.kind).toBe('superseded');
    expect(m.controller.activeEntry).toBeNull();
    expect(snap(m).status).toBe('guest');
    expect((await m.restart()).kind).not.toBe('valid');
  });

  it('signIn is refused while a session is active (no silent account switch)', async () => {
    const m = mkStack();
    await signInA(m);
    expect((await m.controller.signIn('b@x.test', 'pw')).kind).toBe('already-authenticated');
    expect(m.api.count('login')).toBe(1);
  });

  it('rejected sign-in returns the failure descriptor and stays guest with an untouched vault', async () => {
    const m = mkStack();
    m.api.on('login', () => {
      throw apiFail(401, 'INVALID_CREDENTIALS');
    });
    const r = await m.controller.signIn('a@x.test', 'pw');
    expect(r).toMatchObject({
      kind: 'rejected',
      failure: { status: 401, code: 'INVALID_CREDENTIALS' },
    });
    expect(snap(m).status).toBe('guest');
    expect(m.sec.mutations + m.as.mutations).toBe(0);
  });

  it('signUp commits through the same guarded protocol', async () => {
    const m = mkStack();
    m.api.on('register', () => loginBody('uA', SID_A, 'secA', 'atA'));
    expect((await m.controller.signUp('Ana', 'a@x.test', TEST_PW)).kind).toBe('ok');
    expect((await m.restart()).kind).toBe('valid');
    expect(m.api.args('register')).toEqual([
      { displayName: 'Ana', email: 'a@x.test', password: TEST_PW },
    ]);
  });
});

describe('Protocol A — one revision-scoped compensation for committed AND unverifiable outcomes', () => {
  it('permit deletion fails only → entry deletion denies; no obligation (C1)', async () => {
    const m = mkStack();
    const r = await supersedeDuringReconcile(m, { afterHold: () => m.as.failNext('del') });
    expect(r.kind).toBe('superseded');
    expect(m.controller.activeEntry).toBeNull();
    expect(m.controller.pendingCleanup).toBeNull();
    expect(m.sec.ops.filter((o) => o === `del:${ENTRY_KEY}`)).toHaveLength(1);
    expect(m.as.ops.filter((o) => o.startsWith('del:'))).toHaveLength(2); // invalidate-first + failed compensation
    expect(m.secM.has(ENTRY_KEY)).toBe(false);
    expect((await m.restart()).kind).toBe('absent');
  });

  it('entry deletion fails only → permit invalidation denies; no obligation (C2)', async () => {
    const m = mkStack();
    const r = await supersedeDuringReconcile(m, { afterHold: () => m.sec.failNext('del') });
    expect(r.kind).toBe('superseded');
    expect(m.controller.pendingCleanup).toBeNull();
    expect(m.asM.has(PERMIT_KEY)).toBe(false);
    expect(m.secM.has(ENTRY_KEY)).toBe(true); // stray entry — unrestorable without its permit
    expect((await m.restart()).kind).toBe('denied');
  });

  it('BOTH deletions fail on a VERIFIED commit → owned obligation, never silent; retry completes (C3)', async () => {
    const m = mkStack();
    const r = await supersedeDuringReconcile(m, {
      afterHold: () => {
        m.as.failNext('del');
        m.sec.failNext('del');
      },
    });
    expect(r.kind).toBe('superseded-uncertain');
    expect(m.controller.activeEntry).toBeNull();
    expect(snap(m).notice).toBeNull(); // unrelated notices untouched
    expect(snap(m).recoveryPending).toBe(true); // visible recovery path without a notice
    const pc = m.controller.pendingCleanup!;
    expect(pc).toMatchObject({ kind: 'compensation', known: true });
    expect(pc.rev).toBe(JSON.parse(m.secM.get(ENTRY_KEY)!).rev);
    expect(pc.owner!.sid).toBe(SID_A);
    expect(m.controller.cleanupObligations).toHaveLength(1);
    expect((await m.restart()).kind).toBe('valid'); // honestly still restorable — and the obligation says so
    const retry = await m.controller.retrySignOutCleanup();
    expect(retry).toMatchObject({ kind: 'ok', verdict: 'confirmed' });
    expect(m.controller.pendingCleanup).toBeNull();
    expect(snap(m).recoveryPending).toBe(false);
    expect((await m.restart()).kind).toBe('absent');
    expect((await m.controller.retrySignOutCleanup()).kind).toBe('noop');
  });

  it('UNVERIFIABLE superseded commit → same protocol, same obligation shape (C4 / V9 / V10)', async () => {
    const denied = mkStack();
    const r1 = await supersedeDuringReconcile(denied, { failVerifyRead: true });
    expect(r1.kind).toBe('superseded'); // denial still runs and is VERIFIED
    expect(denied.controller.activeEntry).toBeNull();
    expect((await denied.restart()).kind).not.toBe('valid');

    const m = mkStack();
    const r = await supersedeDuringReconcile(m, {
      failVerifyRead: true,
      afterHold: () => {
        m.as.failNext('del');
        m.sec.failNext('del');
      },
    });
    expect(r.kind).toBe('superseded-uncertain');
    const pc = m.controller.pendingCleanup!;
    expect(pc).toMatchObject({ kind: 'compensation', known: true });
    expect(pc.rev).toBe(pc.entryRev);
    expect(pc.rev).toBe(pc.permitRev);
    expect(snap(m).notice).toBeNull();
    expect(((await m.controller.retrySignOutCleanup()) as { verdict: string }).verdict).toBe(
      'confirmed',
    );
    expect((await m.restart()).kind).toBe('absent');
  });

  it('an older pending obligation never suppresses a NEWER unresolved one; each retired by its own evidence (C5)', async () => {
    const m = mkStack();
    const a = await signInA(m);
    m.as.failNext('del');
    m.sec.failNext('del');
    expect((await m.controller.signOut()).outcome).toBe('SIGN_OUT_INCOMPLETE');
    const older = m.controller.pendingCleanup!;
    expect(older).toMatchObject({ kind: 'logout', known: true, rev: a.rev });
    const olderNoticeId = snap(m).notice!.id;
    expect(snap(m).notice!.kind).toBe('SIGN_OUT_INCOMPLETE');

    const r = await supersedeDuringReconcile(m, {
      afterHold: () => {
        m.as.failNext('del');
        m.sec.failNext('del');
      },
    });
    expect(r.kind).toBe('superseded-uncertain');
    const obs = m.controller.cleanupObligations;
    expect(obs).toHaveLength(2);
    expect(obs[0]).toBe(older); // older untouched — same identity
    expect(m.controller.pendingCleanup!.kind).toBe('compensation');
    expect(m.controller.pendingCleanup!.rev).not.toBe(a.rev);
    expect(snap(m).notice!.id).toBe(olderNoticeId); // no notice overwritten
    const bRev = m.controller.pendingCleanup!.rev;

    const sec0 = m.sec.mutations;
    const as0 = m.as.mutations;
    const rOld = await m.controller.retrySignOutCleanup(older);
    expect(rOld.kind === 'ok' && rOld.verdict).toBe('superseded'); // proven by the single permit slot
    expect(m.sec.mutations).toBe(sec0); // zero mutations
    expect(m.as.mutations).toBe(as0);
    expect(m.controller.cleanupObligations).toHaveLength(1);
    expect(m.controller.pendingCleanup!.rev).toBe(bRev);
    expect(snap(m).notice).toBeNull(); // older's OWN notice settled by identity
    expect(snap(m).recoveryPending).toBe(true); // newer obligation still visible
    const rd = await m.restart();
    expect(rd.kind === 'valid' && rd.entry.rev).toBe(bRev); // B's pair intact until ITS retry

    expect((await m.controller.retrySignOutCleanup()).kind).toBe('ok');
    expect(m.controller.cleanupObligations).toHaveLength(0);
    expect((await m.restart()).kind).toBe('absent');
  });
});

describe('account switching', () => {
  it('login B after logout A durably denies A and commits B; A unreachable', async () => {
    const m = mkStack();
    standardAccounts(m.api);
    await m.controller.signIn('a@x.test', 'pw');
    await m.controller.signOut();
    await m.controller.signIn('b@x.test', 'pw');
    const rd = await m.restart();
    expect(rd.kind === 'valid' && rd.entry.user.id).toBe('uB');
    expect(rd.kind === 'valid' && rd.entry.prevRev).toBeNull();
  });
});

describe('native nonce generation (P1-01)', () => {
  afterEach(() => jest.restoreAllMocks());

  it('a native RNG failure is a controlled outcome — guest, zero mutations, never stuck connecting', async () => {
    const m = mkStack();
    m.api.on('login', () => loginBody('uA', SID_A, 'secA', 'atA'));
    jest.spyOn(Crypto, 'getRandomBytesAsync').mockRejectedValueOnce(new Error('rng down'));
    const r = await m.controller.signIn('a@x.test', TEST_PW);
    expect(r.kind).toBe('entropy-unavailable');
    expect(snap(m).status).toBe('guest'); // NOT 'connecting'
    expect(m.sec.mutations + m.as.mutations).toBe(0); // nothing durable was attempted
    const retry = await m.controller.signIn('a@x.test', TEST_PW); // entropy restored → recovers
    expect(retry.kind).toBe('ok');
    expect(snap(m).status).toBe('authenticated');
  });

  it('RNG failure on a refresh commit → expired (the rotated secret is unrecoverable), memory untouched', async () => {
    const m = mkStack();
    const a = await signInA(m);
    m.api.on('refresh', () => refreshBody(SID_A, 'secA2', 'atA2'));
    jest.spyOn(Crypto, 'getRandomBytesAsync').mockRejectedValueOnce(new Error('rng down'));
    const n0 = m.sec.mutations + m.as.mutations;
    const out = await m.controller.doRefresh({
      gen: m.controller.currentGeneration,
      rev: a.rev,
      sid: SID_A,
      userId: 'uA',
      secret: a.refreshToken.split('.')[1]!,
      token: a.refreshToken,
      user: a.user,
    });
    expect(out.kind).toBe('expired');
    expect(m.controller.activeEntry!.rev).toBe(a.rev); // no publication happened
    expect(m.sec.mutations + m.as.mutations).toBe(n0); // the failed commit touched nothing durable
    expect((await m.restart()).kind).toBe('valid'); // the prior pair still restores
  });

  it('nonce generation works with globalThis.crypto unavailable — the native path is the only path', async () => {
    const g = globalThis as { crypto?: unknown };
    const saved = g.crypto;
    g.crypto = undefined;
    try {
      const m = mkStack();
      await signInA(m);
      expect(m.controller.activeEntry!.rev).toMatch(/^rev_[0-9a-f]{24}$/);
    } finally {
      g.crypto = saved;
    }
  });

  it('every commit gets a fresh, unique revision nonce', async () => {
    const m = mkStack();
    const a = await signInA(m);
    await m.controller.signOut();
    const b = await signInA(m);
    expect(b.rev).not.toBe(a.rev);
    expect(b.rev).toMatch(/^rev_[0-9a-f]{24}$/);
  });
});
