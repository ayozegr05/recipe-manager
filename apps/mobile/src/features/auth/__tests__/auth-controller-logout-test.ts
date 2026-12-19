import { deferred, waitFor } from '@/test-utils/mem-store';
import {
  ENTRY_KEY,
  PERMIT_KEY,
  SID_A,
  SID_B,
  apiFail,
  entryOf,
  failEverything,
  loginBody,
  mkStack,
  rotateUncertain,
  signInA,
  snap,
  standardAccounts,
  tok,
} from '@/test-utils/auth-harness';

const bothFail = (m: ReturnType<typeof mkStack>) => {
  m.as.failNext('del');
  m.sec.failNext('del');
};
const seedPair = async (m: ReturnType<typeof mkStack>, rev = 'rZ') => {
  m.secM.set(ENTRY_KEY, JSON.stringify(entryOf(rev, null, SID_A, 'secZ')));
  m.asM.set(PERMIT_KEY, JSON.stringify({ v: 1, rev }));
};
/** unreadable snapshot (entry+permit) + both denial mechanisms fail — consumed by ONE logout/expiry job */
const failUnknown = failEverything;

describe('logout durability + independent denial mechanisms (A2/A4)', () => {
  it('failed SecureStore delete + offline server → durable denial via the permit; LOGGED_OUT_LOCAL', async () => {
    const m = mkStack();
    await signInA(m);
    m.api.on('logout', () => {
      throw apiFail(503, 'SERVICE_UNAVAILABLE');
    });
    m.sec.failNext('del');
    const res = await m.controller.signOut();
    expect(res.outcome).toBe('LOGGED_OUT_LOCAL');
    expect(snap(m).notice!.kind).toBe('LOGGED_OUT_LOCAL');
    expect(m.secM.has(ENTRY_KEY)).toBe(true);
    expect((await m.restart()).kind).toBe('denied');
  });

  it('permit removal fails → independent entry deletion establishes durable logout (both attempted)', async () => {
    const m = mkStack();
    await signInA(m);
    m.as.failNext('del');
    const res = await m.controller.signOut();
    expect(res.outcome).toBe('LOGGED_OUT');
    expect(m.as.ops).toContain(`del:${PERMIT_KEY}`);
    expect(m.sec.ops).toContain(`del:${ENTRY_KEY}`);
    expect((await m.restart()).kind).toBe('absent');
  });

  it('both mechanisms fail once → honest INCOMPLETE → guarded retry completes; warning cleared only after the verified outcome', async () => {
    const m = mkStack();
    await signInA(m);
    bothFail(m);
    expect((await m.controller.signOut()).outcome).toBe('SIGN_OUT_INCOMPLETE');
    expect(snap(m).notice!.kind).toBe('SIGN_OUT_INCOMPLETE');
    expect((await m.restart()).kind).toBe('valid'); // honestly still restorable
    const retry = await m.controller.retrySignOutCleanup();
    expect(retry).toMatchObject({ kind: 'ok', verdict: 'confirmed' });
    expect(snap(m).notice).toBeNull();
    expect((await m.restart()).kind).toBe('absent');
  });

  it('persistent failure incl. retry → warning RETAINED; restart restores (accepted limitation)', async () => {
    const m = mkStack();
    await signInA(m);
    bothFail(m);
    bothFail(m);
    expect((await m.controller.signOut()).outcome).toBe('SIGN_OUT_INCOMPLETE');
    expect((await m.controller.retrySignOutCleanup()).kind).toBe('failed');
    expect(m.controller.pendingCleanup).not.toBeNull();
    expect(snap(m).notice!.kind).toBe('SIGN_OUT_INCOMPLETE');
    expect((await m.restart()).kind).toBe('valid');
  });

  it('a failed entry read never blocks permit invalidation', async () => {
    const m = mkStack();
    await signInA(m);
    m.sec.failNext('get');
    expect((await m.controller.signOut()).outcome).toBe('LOGGED_OUT');
    expect((await m.restart()).kind).not.toBe('valid');
  });

  it('repeat sign-out for the same session never re-dispatches the remote logout', async () => {
    const m = mkStack();
    await signInA(m);
    await m.controller.signOut();
    const res2 = await m.controller.signOut();
    expect(m.api.count('logout')).toBe(1);
    expect(res2.outcome).toBeDefined();
  });

  it('session-scoped dedupe: logout A → login B → logout B revokes EACH token', async () => {
    const m = mkStack();
    standardAccounts(m.api);
    await m.controller.signIn('a@x.test', 'pw');
    expect((await m.controller.signOut()).outcome).toBe('LOGGED_OUT');
    await m.controller.signIn('b@x.test', 'pw');
    expect((await m.controller.signOut()).outcome).toBe('LOGGED_OUT');
    expect(m.api.args('logout')).toEqual([tok(SID_A, 'secA'), tok(SID_B, 'secB')]);
  });

  it('logout vs next login (held delete): B survives; the remote logout carries only A’s token', async () => {
    const m = mkStack();
    standardAccounts(m.api);
    await m.controller.signIn('a@x.test', 'pw');
    const gate = deferred();
    m.sec.hold('del', ENTRY_KEY, gate.promise);
    const logoutP = m.controller.signOut();
    const signInP = m.controller.signIn('b@x.test', 'pw');
    gate.resolve();
    const [lo, si] = await Promise.all([logoutP, signInP]);
    expect(si.kind).toBe('ok');
    expect(lo.outcome).toBe('LOGGED_OUT');
    const rd = await m.restart();
    expect(rd.kind === 'valid' && rd.entry.user.id).toBe('uB');
    expect(m.api.args('logout')).toEqual([tok(SID_A, 'secA')]);
  });
});

describe('Protocol B — observed-state target attribution (P1-2)', () => {
  it('stale retry after a newer commit → proven `superseded`; B pair intact', async () => {
    const m = mkStack();
    standardAccounts(m.api);
    await m.controller.signIn('a@x.test', 'pw');
    bothFail(m);
    expect((await m.controller.signOut()).outcome).toBe('SIGN_OUT_INCOMPLETE');
    expect(m.controller.pendingCleanup!.owner!.sid).toBe(SID_A);
    await m.controller.signIn('b@x.test', 'pw');
    const retry = await m.controller.retrySignOutCleanup();
    expect(retry.kind === 'ok' && retry.verdict).toBe('superseded');
    const rd = await m.restart();
    expect(rd.kind === 'valid' && rd.entry.user.id).toBe('uB');
  });

  it('unknown target (all reads fail) → unchanged epoch proves the present pair IS the target (L8)', async () => {
    const m = mkStack();
    await seedPair(m);
    failUnknown(m);
    expect((await m.controller.signOut()).outcome).toBe('SIGN_OUT_INCOMPLETE');
    const pc = m.controller.pendingCleanup!;
    expect(pc).toMatchObject({
      owner: null,
      entryRev: null,
      permitRev: null,
      known: false,
      epochAtLogout: 0,
    });
    const retry = await m.controller.retrySignOutCleanup();
    expect(retry).toMatchObject({ kind: 'ok', verdict: 'confirmed' });
    expect(m.controller.pendingCleanup).toBeNull();
    expect((await m.restart()).kind).toBe('absent');
  });

  it('unknown target + newer commit → `uncertain`; B untouched; warning retained (L9)', async () => {
    const m = mkStack();
    await seedPair(m);
    failUnknown(m);
    expect((await m.controller.signOut()).outcome).toBe('SIGN_OUT_INCOMPLETE');
    standardAccounts(m.api);
    await m.controller.signIn('b@x.test', 'pw'); // advances the epoch
    const retry = await m.controller.retrySignOutCleanup();
    expect(retry.kind === 'failed' && retry.verdict).toBe('uncertain');
    expect(m.controller.pendingCleanup).not.toBeNull();
    const rd = await m.restart();
    expect(rd.kind === 'valid' && rd.entry.user.id).toBe('uB');
  });

  it('stale-memory rev, entry read fails, permit observed → target = OBSERVED permit rev (L11)', async () => {
    const m = mkStack();
    const { revOld, revNew } = await rotateUncertain(m);
    m.sec.failNext('get');
    bothFail(m);
    expect((await m.controller.signOut()).outcome).toBe('SIGN_OUT_INCOMPLETE');
    const pc = m.controller.pendingCleanup!;
    expect(pc).toMatchObject({
      known: true,
      rev: revNew,
      owner: null,
      entryRev: null,
      permitRev: revNew,
    });
    expect(pc.hint!.rev).toBe(revOld); // memory = non-attributive hint
    const retry = await m.controller.retrySignOutCleanup();
    expect(retry.kind === 'ok' && retry.verdict).toBe('confirmed');
    expect((await m.restart()).kind).toBe('absent');
  });

  it('unknown target + newer UNCERTAIN commit → epoch advanced → `uncertain`; B untouched (L12)', async () => {
    const m = mkStack();
    await seedPair(m);
    failUnknown(m);
    expect((await m.controller.signOut()).outcome).toBe('SIGN_OUT_INCOMPLETE');
    standardAccounts(m.api);
    m.as.failNext('set', { committed: true });
    m.sec.failNext('get');
    expect((await m.controller.signIn('b@x.test', 'pw')).kind).toBe('write-uncertain');
    const retry = await m.controller.retrySignOutCleanup();
    expect(retry.kind === 'failed' && retry.verdict).toBe('uncertain');
    const rd = await m.restart();
    expect(rd.kind === 'valid' && rd.entry.user.id).toBe('uB');
  });

  it('an older retry never clears a newer marker or its warning (L13)', async () => {
    const m = mkStack();
    await seedPair(m);
    failUnknown(m);
    await m.controller.signOut();
    const m1 = m.controller.pendingCleanup!;
    failUnknown(m);
    await m.controller.signOut();
    const m2 = m.controller.pendingCleanup!;
    expect(m2.id).not.toBe(m1.id);
    const stale = await m.controller.retrySignOutCleanup(m1);
    expect(stale.kind).toBe('ok');
    expect(m.controller.pendingCleanup).toBe(m2); // newer marker preserved
    expect((await m.controller.retrySignOutCleanup()).kind).toBe('ok');
    expect(m.controller.pendingCleanup).toBeNull();
  });

  it('retry fallback parity: the retry’s own permit removal fails → entry deletion denies (L14)', async () => {
    const m = mkStack();
    await signInA(m);
    bothFail(m);
    expect((await m.controller.signOut()).outcome).toBe('SIGN_OUT_INCOMPLETE');
    m.as.failNext('del');
    expect((await m.controller.retrySignOutCleanup()).kind === 'ok').toBe(true);
    expect((await m.restart()).kind).toBe('absent');
  });

  it('exact auditor sequence: marker owns the PERSISTED B pair, not stale memory A (L15)', async () => {
    const m = mkStack();
    const gate = deferred<object>();
    m.api.on('login', (b: { email: string }) =>
      b.email.startsWith('a')
        ? loginBody('uA', SID_A, 'secA', 'atA')
        : loginBody('uB', SID_B, 'secB', 'atB'),
    );
    m.api.on('logout', () => gate.promise);
    await m.controller.signIn('a@x.test', 'pw');
    const out1 = m.controller.signOut(); // durable denial; remote HELD
    await waitFor(
      () => m.sec.ops.includes(`del:${ENTRY_KEY}`) && m.controller.activeEntry === null,
    );
    await waitFor(
      () =>
        m.controller.currentGeneration === 2 &&
        m.sec.ops.filter((o) => o === `del:${ENTRY_KEY}`).length >= 1,
    );
    m.as.failNext('set', { committed: true });
    m.sec.failNext('get');
    expect((await m.controller.signIn('b@x.test', 'pw')).kind).toBe('write-uncertain');
    gate.resolve({});
    expect((await out1).outcome).toBe('LOGGED_OUT');
    bothFail(m);
    expect((await m.controller.signOut()).outcome).toBe('SIGN_OUT_INCOMPLETE');
    const pc = m.controller.pendingCleanup!;
    expect(pc.owner!.sid).toBe(SID_B);
    expect(pc.entryRev).toBe(JSON.parse(m.secM.get(ENTRY_KEY)!).rev);
    expect((await m.controller.retrySignOutCleanup()).kind).toBe('ok');
    expect(m.controller.pendingCleanup).toBeNull();
    expect((await m.restart()).kind).toBe('absent');
  });

  it('newer same-user / same-session commit after a failed logout → superseded, zero destructive ops (L16/T5)', async () => {
    const m = mkStack();
    const { revNew } = await rotateUncertain(m);
    bothFail(m);
    expect((await m.controller.signOut()).outcome).toBe('SIGN_OUT_INCOMPLETE');
    const t = m.controller.pendingCleanup!;
    expect(t).toMatchObject({ known: true, rev: revNew });
    m.api.on('login', () => loginBody('uA', SID_A, 'secA3', 'atA3'));
    await m.controller.signIn('a@x.test', 'pw'); // same user + same sid, newer commit
    const dels0 = m.sec.ops.filter((o) => o.startsWith('del:')).length;
    const retry = await m.controller.retrySignOutCleanup();
    expect(retry.kind === 'ok' && retry.verdict).toBe('superseded');
    expect(m.sec.ops.filter((o) => o.startsWith('del:')).length).toBe(dels0);
    const rd = await m.restart();
    expect(rd.kind === 'valid' && rd.entry.refreshToken).toBe(tok(SID_A, 'secA3'));
  });
});

describe('stale memory + unreadable persisted target (Rev-3.3 P1)', () => {
  it('memory rev is NOT promoted to a known target; unchanged epoch denies the REAL pair (T1)', async () => {
    const m = mkStack();
    const { revOld, revNew } = await rotateUncertain(m);
    failEverything(m);
    expect((await m.controller.signOut()).outcome).toBe('SIGN_OUT_INCOMPLETE');
    const pc = m.controller.pendingCleanup!;
    expect(pc).toMatchObject({
      known: false,
      rev: null,
      entryRev: null,
      permitRev: null,
      owner: null,
    });
    expect(pc.hint!.rev).toBe(revOld);
    expect(pc.epochAtLogout).toBe(2); // login commit + rotation commit
    const retry = await m.controller.retrySignOutCleanup();
    expect(retry.kind === 'ok' && retry.verdict).toBe('confirmed'); // NOT 'superseded'
    expect(m.controller.cleanupObligations).toHaveLength(0);
    expect(snap(m).notice).toBeNull();
    expect(m.secM.has(ENTRY_KEY)).toBe(false);
    expect((await m.restart()).kind).toBe('absent');
    expect(revNew).not.toBe(revOld);
  });

  it('unknown target + intervening ABORTED commit → `uncertain`; pair untouched; obligation retained (T2)', async () => {
    const m = mkStack();
    const { revNew } = await rotateUncertain(m);
    failEverything(m);
    expect((await m.controller.signOut()).outcome).toBe('SIGN_OUT_INCOMPLETE');
    m.api.on('login', () => loginBody('uB', SID_B, 'secB', 'atB'));
    m.as.failNext('del'); // B's invalidate-first rejects → commit aborts, epoch still claimed
    expect((await m.controller.signIn('b@x.test', 'pw')).kind).not.toBe('ok');
    const retry = await m.controller.retrySignOutCleanup();
    expect(retry.kind === 'failed' && retry.verdict).toBe('uncertain');
    expect(m.controller.cleanupObligations).toHaveLength(1);
    const rd = await m.restart();
    expect(rd.kind === 'valid' && rd.entry.rev).toBe(revNew);
  });
});

describe('definitive expiry — full provider transition (B3) + equivalent cleanup paths', () => {
  const expiredApi = (m: ReturnType<typeof mkStack>) => {
    m.api.on('login', () => loginBody('uA', SID_A, 'secA', 'atA'));
    m.api.on('refresh', () => {
      throw apiFail(401, 'INVALID_CREDENTIALS');
    });
    m.api.on('logout', () => ({}));
  };
  const request = (m: ReturnType<typeof mkStack>) =>
    m.controller
      .authedRequest(async () => {
        throw apiFail(401, 'TOKEN_EXPIRED');
      })
      .then(
        () => ({ outcome: 'ok' }),
        (e: { name: string; outcome?: string }) => ({ outcome: e.outcome ?? e.name }),
      );

  it('INVALID_CREDENTIALS on refresh → memory cleared, vault denied, SESSION_EXPIRED raised', async () => {
    const m = mkStack();
    expiredApi(m);
    await m.controller.signIn('a@x.test', 'pw');
    expect((await request(m)).outcome).toBe('expired');
    expect(m.controller.activeEntry).toBeNull();
    expect(snap(m)).toMatchObject({ status: 'guest', user: null });
    expect(snap(m).notice!.kind).toBe('SESSION_EXPIRED');
    expect((await m.restart()).kind).not.toBe('valid');
  });

  it('expiry denial failure → owned obligation + guarded retry; SESSION_EXPIRED notice survives cleanup (X3/T3)', async () => {
    const m = mkStack();
    expiredApi(m);
    await m.controller.signIn('a@x.test', 'pw');
    bothFail(m);
    expect((await request(m)).outcome).toBe('expired');
    const pc = m.controller.pendingCleanup!;
    expect(pc).toMatchObject({ kind: 'expiry', known: true });
    expect(pc.owner!.sid).toBe(SID_A);
    const nid = snap(m).notice!.id;
    const retry = await m.controller.retrySignOutCleanup();
    expect(retry.kind).toBe('ok');
    expect(snap(m).notice).toMatchObject({ kind: 'SESSION_EXPIRED', id: nid }); // expiry notice NOT cleared
    expect((await m.restart()).kind).not.toBe('valid');
  });

  it('expiry with stale memory + unreadable target → unknown target attributed by epoch only', async () => {
    const m = mkStack();
    m.api.on('login', () => loginBody('uA', SID_A, 'secA', 'atA'));
    m.api.on('refresh', () => {
      throw apiFail(401, 'INVALID_CREDENTIALS');
    });
    const { revOld } = await rotateUncertain(m);
    failEverything(m);
    expect((await request(m)).outcome).toBe('expired');
    const pc = m.controller.pendingCleanup!;
    expect(pc).toMatchObject({ kind: 'expiry', known: false });
    expect(pc.hint!.rev).toBe(revOld);
    expect(snap(m).notice!.kind).toBe('SESSION_EXPIRED');
    const nid = snap(m).notice!.id;
    expect((await m.controller.retrySignOutCleanup()).kind === 'ok').toBe(true);
    expect(snap(m).notice!.id).toBe(nid);
    expect((await m.restart()).kind).toBe('absent');
  });

  it('cleanup settlement never clears an UNRELATED SESSION_EXPIRED notice (identity-bound) (T4)', async () => {
    const m = mkStack();
    m.api.on('login', (b: { email: string }) =>
      b.email.startsWith('a')
        ? loginBody('uA', SID_A, 'secA', 'atA')
        : loginBody('uB', SID_B, 'secB', 'atB'),
    );
    m.api.on('refresh', () => {
      throw apiFail(401, 'INVALID_CREDENTIALS');
    });
    m.api.on('logout', () => ({}));
    await m.controller.signIn('a@x.test', 'pw');
    bothFail(m);
    expect((await m.controller.signOut()).outcome).toBe('SIGN_OUT_INCOMPLETE');
    const incompleteId = snap(m).notice!.id;
    await m.controller.signIn('b@x.test', 'pw');
    expect((await request(m)).outcome).toBe('expired');
    expect(snap(m).notice!.id).not.toBe(incompleteId);
    expect(m.controller.cleanupObligations).toHaveLength(1);
    expect((await m.controller.retrySignOutCleanup()).kind).toBe('ok');
    expect(m.controller.cleanupObligations).toHaveLength(0);
    expect(snap(m).notice!.kind).toBe('SESSION_EXPIRED'); // unrelated notice NOT cleared
  });
});

describe('D34-01 — late remote logout must not publish an obsolete incomplete outcome', () => {
  it('held remote + successful retry → LOGGED_OUT, no incomplete notice, ledger empty, fresh process denied', async () => {
    const m = mkStack();
    const gate = deferred<object>();
    await signInA(m);
    m.api.on('logout', () => gate.promise);
    bothFail(m); // local denial fails → owned obligation
    const outP = m.controller.signOut();
    await waitFor(() => m.controller.pendingCleanup !== null); // obligation retained, remote still PENDING
    expect(snap(m).recoveryPending).toBe(true);
    expect(snap(m).notice).toBeNull(); // nothing published before the remote settles

    const retry = await m.controller.retrySignOutCleanup();
    expect(retry).toMatchObject({ kind: 'ok', verdict: 'confirmed' });
    expect(m.controller.cleanupObligations).toHaveLength(0);

    gate.resolve({}); // the ORIGINAL remote logout completes AFTER the cleanup resolved
    const res = await outP;
    expect(res).toEqual({ outcome: 'LOGGED_OUT', remote: 200 }); // derived from settled evidence
    expect(snap(m).notice!.kind).toBe('LOGGED_OUT');
    expect(snap(m).notice!.kind).not.toBe('SIGN_OUT_INCOMPLETE');
    expect(snap(m).recoveryPending).toBe(false);
    expect((await m.restart()).kind).toBe('absent');
  });

  it('same sequence with a failing remote keeps the local/remote distinction → LOGGED_OUT_LOCAL', async () => {
    const m = mkStack();
    const gate = deferred<object>();
    await signInA(m);
    m.api.on('logout', () => gate.promise);
    bothFail(m);
    const outP = m.controller.signOut();
    await waitFor(() => m.controller.pendingCleanup !== null);
    await m.controller.retrySignOutCleanup();
    gate.reject(apiFail(503, 'SERVICE_UNAVAILABLE'));
    expect(await outP).toEqual({ outcome: 'LOGGED_OUT_LOCAL', remote: 503 });
    expect(snap(m).notice!.kind).toBe('LOGGED_OUT_LOCAL');
    expect((await m.restart()).kind).toBe('absent');
  });

  it('control: WITHOUT a successful retry the incomplete outcome + notice identity are still published', async () => {
    const m = mkStack();
    const gate = deferred<object>();
    await signInA(m);
    m.api.on('logout', () => gate.promise);
    bothFail(m);
    const outP = m.controller.signOut();
    await waitFor(() => m.controller.pendingCleanup !== null);
    gate.resolve({});
    expect((await outP).outcome).toBe('SIGN_OUT_INCOMPLETE');
    expect(snap(m).notice!.kind).toBe('SIGN_OUT_INCOMPLETE');
    expect(m.controller.pendingCleanup!.noticeId).toBe(snap(m).notice!.id);
    expect(snap(m).recoveryPending).toBe(true);
  });

  it('a superseded logout (newer transition) publishes no notice at all', async () => {
    const m = mkStack();
    const gate = deferred<object>();
    await signInA(m);
    m.api.on('logout', () => gate.promise);
    const outP = m.controller.signOut();
    standardAccounts(m.api);
    m.api.on('logout', () => gate.promise);
    await waitFor(() => m.controller.currentGeneration === 2);
    await m.controller.signIn('b@x.test', 'pw'); // supersedes the pending logout
    gate.resolve({});
    await outP;
    expect(snap(m).notice).toBeNull();
    expect(snap(m).status).toBe('authenticated');
  });
});

describe('bounded vault reads — hung reads never block the transition queue (P1-03)', () => {
  it('hung reads on BOTH stores: confirmed mutations still deny → LOGGED_OUT in bounded time', async () => {
    const m = mkStack({ readTimeoutMs: 30 });
    await signInA(m);
    m.sec.holdAlways('get', ENTRY_KEY);
    m.as.holdAlways('get', PERMIT_KEY);
    const r = await m.controller.signOut();
    expect(r.outcome).toBe('LOGGED_OUT'); // the confirmed permit-removal mutation IS the evidence
    expect(m.controller.cleanupObligations).toHaveLength(0);
    expect((await m.restart()).kind).toBe('absent');
  });

  it('hung entry read alone: the independent permit mechanism still proves denial', async () => {
    const m = mkStack({ readTimeoutMs: 30 });
    await signInA(m);
    m.sec.holdAlways('get', ENTRY_KEY);
    const r = await m.controller.signOut();
    expect(r.outcome).toBe('LOGGED_OUT');
    expect(m.controller.cleanupObligations).toHaveLength(0);
    expect((await m.restart()).kind).toBe('absent');
  });

  it('hung permit read alone: denial proceeds and the erasure still lands', async () => {
    const m = mkStack({ readTimeoutMs: 30 });
    await signInA(m);
    m.as.holdAlways('get', PERMIT_KEY);
    const r = await m.controller.signOut();
    expect(r.outcome).toBe('LOGGED_OUT');
    expect(m.controller.cleanupObligations).toHaveLength(0);
    expect((await m.restart()).kind).toBe('absent');
  });

  it('hung reads + failing mutations → honest INCOMPLETE + retained obligation; queue stays free for retry', async () => {
    const m = mkStack({ readTimeoutMs: 30 });
    await signInA(m);
    m.sec.holdAlways('get', ENTRY_KEY);
    m.as.holdAlways('get', PERMIT_KEY);
    m.as.failNext('del'); // the permit-removal mutation rejects without mutating
    m.sec.failNext('del'); // the fallback entry delete rejects too
    const r = await m.controller.signOut();
    expect(r.outcome).toBe('SIGN_OUT_INCOMPLETE'); // unknown evidence never claims durable logout
    expect(m.controller.cleanupObligations).toHaveLength(1);

    const retry = await m.controller.retrySignOutCleanup(); // the hung reads did NOT hold the queue
    expect(retry).toMatchObject({ kind: 'failed', verdict: 'uncertain' });
    expect(m.controller.cleanupObligations).toHaveLength(1); // retained — nothing settled on unknowns

    m.sec.release();
    m.as.release();
    const retry2 = await m.controller.retrySignOutCleanup();
    expect(retry2.kind).toBe('ok');
    expect(m.controller.cleanupObligations).toHaveLength(0);
    expect((await m.restart()).kind).toBe('absent');
  });

  it('simulated restart: a hung restore read degrades to guest without clearing a VALID pair', async () => {
    const m = mkStack({ readTimeoutMs: 30 });
    await seedPair(m, 'rX');
    m.sec.holdAlways('get', ENTRY_KEY);
    await m.controller.hydrate();
    expect(snap(m).status).toBe('guest'); // 'error' read → guest, NOT a crash and NOT a denial
    expect(m.sec.mutations + m.as.mutations).toBe(0); // nothing mutated on unknown evidence
    m.sec.release();
    expect((await m.restart()).kind).toBe('valid'); // the pair was preserved — restart-safe
  });
});

describe('expiry notice lifecycle on re-authentication (final P2)', () => {
  const expireSeed = async (m: ReturnType<typeof mkStack>, rev = 'rX') => {
    await seedPair(m, rev);
    m.api.on('refresh', () => {
      throw apiFail(401, 'INVALID_CREDENTIALS');
    });
    await m.controller.hydrate();
    expect(snap(m).notice?.kind).toBe('SESSION_EXPIRED');
    expect(snap(m).status).toBe('guest');
  };

  it('a successful login retires the obsolete SESSION_EXPIRED notice', async () => {
    const m = mkStack();
    await expireSeed(m);
    standardAccounts(m.api);
    const r = await m.controller.signIn('a@x.test', 'pw');
    expect(r.kind).toBe('ok');
    expect(snap(m).status).toBe('authenticated');
    expect(snap(m).notice).toBeNull(); // the live session supersedes the expiry warning
    expect((await m.restart()).kind).toBe('valid');
  });

  it('a FAILED login never clears the SESSION_EXPIRED notice', async () => {
    const m = mkStack();
    await expireSeed(m);
    m.api.on('login', () => {
      throw apiFail(401, 'INVALID_CREDENTIALS');
    });
    const r = await m.controller.signIn('a@x.test', 'pw');
    expect(r.kind).toBe('rejected');
    expect(snap(m).status).toBe('guest');
    expect(snap(m).notice?.kind).toBe('SESSION_EXPIRED'); // preserved — still the truth
  });

  it('successful login with pending cleanup preserves the obligation AND its warning', async () => {
    const m = mkStack();
    await signInA(m);
    bothFail(m); // logout denial fails → obligation + SIGN_OUT_INCOMPLETE notice
    await m.controller.signOut();
    expect(snap(m).notice?.kind).toBe('SIGN_OUT_INCOMPLETE');
    expect(m.controller.cleanupObligations).toHaveLength(1);
    const r = await m.controller.signIn('a@x.test', 'pw');
    expect(r.kind).toBe('ok');
    expect(snap(m).status).toBe('authenticated');
    expect(snap(m).notice?.kind).toBe('SIGN_OUT_INCOMPLETE'); // obligation-bound warning preserved
    expect(m.controller.cleanupObligations).toHaveLength(1);
    expect(snap(m).recoveryPending).toBe(true);
  });

  it('a superseded login neither clears nor overwrites the live notice', async () => {
    const m = mkStack();
    const gate = deferred();
    m.api.on('login', async () => {
      await gate.promise;
      return loginBody('uA', SID_A, 'secA', 'atA');
    });
    const pending = m.controller.signIn('a@x.test', 'pw'); // parked at the network boundary
    await waitFor(() => m.api.count('login') === 1);
    await m.controller.signOut(); // supersedes the login AND publishes its own outcome notice
    const published = snap(m).notice;
    expect(published?.kind).toBe('LOGGED_OUT_LOCAL');
    gate.resolve();
    expect(await pending).toMatchObject({ kind: 'superseded' });
    expect(snap(m).notice).toEqual(published); // untouched by the superseded attempt
  });
});
