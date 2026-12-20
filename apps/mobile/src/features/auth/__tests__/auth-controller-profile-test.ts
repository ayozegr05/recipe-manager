import { ApiTimeoutError } from '@/lib/api-client';
import { deferred, flush, waitFor } from '@/test-utils/mem-store';
import {
  SID_A,
  SID_B,
  apiFail,
  mkStack,
  signInA,
  snap,
  standardAccounts,
  tok,
  user,
} from '@/test-utils/auth-harness';
import type { PublicUser } from '@recipe-manager/shared';
import type { OwnerContext } from '../auth-controller';

/**
 * Phase 3E — profile ordering + mutation lane (acceptance matrix E4.x/E5.x).
 * Deterministic: every remote call is a deferred promise resolved by the
 * test; server commit order is controlled independently from delivery.
 */

const withProfile = (base: PublicUser, over: Partial<PublicUser>): PublicUser => ({
  ...base,
  ...over,
});

const applyRead = (m: ReturnType<typeof mkStack>, u: PublicUser, ctx: OwnerContext) =>
  m.controller.applyRemoteUser(u, ctx, 'read');

describe('ownerContext — {gen,sid}-scoped allocator', () => {
  it('mints atomically bound contexts; opSeq is monotonic across "remounts"', async () => {
    const m = mkStack();
    await signInA(m);
    const c1 = m.controller.ownerContext()!;
    const c2 = m.controller.ownerContext()!; // a remounted screen shares the allocator
    expect(c2.opSeq).toBe(c1.opSeq + 1);
    expect(c1).toMatchObject({ sid: SID_A, userId: 'uA' });
  });

  it('a new owner restarts opSeq and binds the new {gen,sid,userId}', async () => {
    const m = mkStack();
    standardAccounts(m.api);
    await m.controller.signIn('a@x.test', 'pw');
    m.controller.ownerContext();
    m.controller.ownerContext();
    await m.controller.signOut();
    await m.controller.signIn('b@x.test', 'pw');
    const ctx = m.controller.ownerContext()!;
    expect(ctx).toMatchObject({ sid: SID_B, userId: 'uB', opSeq: 1 });
  });

  it('returns null without an authenticated owner', async () => {
    const m = mkStack();
    expect(m.controller.ownerContext()).toBeNull();
  });
});

describe('applyRemoteUser — fencing, gates, ambiguity (E4)', () => {
  it('a mutation echo applies UNCONDITIONALLY — even with a lower updatedAt (E4.17)', async () => {
    const m = mkStack();
    await signInA(m);
    const applied = m.controller.activeEntry!.user;
    const older = withProfile(applied, {
      displayName: 'FromPatch',
      updatedAt: '2020-01-01T00:00:00.000Z',
    });
    const ctx = m.controller.ownerContext()!;
    const r = await m.controller.applyRemoteUser(older, ctx, 'mutation');
    expect(r).toBe('applied');
    expect(snap(m).user!.displayName).toBe('FromPatch');
  });

  it('reads minted before the mutation ack are fenced — regardless of timestamp (E4.7/E4.19)', async () => {
    const m = mkStack();
    await signInA(m);
    const old = m.controller.activeEntry!.user;
    const ctxPre = m.controller.ownerContext()!; // issued before the PATCH dispatch
    const flight = deferred<PublicUser>();
    m.api.on('updateMe', () => flight.promise);
    const save = m.controller.updateRemoteProfile({ displayName: 'Won' });
    await waitFor(() => m.api.count('updateMe') === 1);
    const ctxDuring = m.controller.ownerContext()!; // issued while the PATCH is in flight
    const echo = withProfile(old, { displayName: 'Won' });
    flight.resolve(echo); // ack — barrier captures every seq minted so far
    expect((await save).kind).toBe('saved');

    const pre = await applyRead(m, withProfile(old, { displayName: 'PreStale' }), ctxPre);
    const during = await applyRead(m, withProfile(old, { displayName: 'DuringStale' }), ctxDuring);
    expect(pre).toBe('dropped');
    expect(during).toBe('dropped');
    expect(snap(m).user!.displayName).toBe('Won');
  });

  it('a newer read minted after the barrier applies via the strict ts gate', async () => {
    const m = mkStack();
    await signInA(m);
    const old = m.controller.activeEntry!.user;
    const ctx = m.controller.ownerContext()!;
    const newer = withProfile(old, {
      displayName: 'Newer',
      updatedAt: '2099-01-01T00:00:00.000Z',
    });
    expect(await applyRead(m, newer, ctx)).toBe('applied');
    expect(snap(m).user!.displayName).toBe('Newer');
  });

  it('an unordered external write raises profileStale — reconcile cannot order it (E4.31)', async () => {
    const m = mkStack();
    await signInA(m);
    const applied = m.controller.activeEntry!.user;
    // External write observed with a LOWER timestamp + different content.
    const foreign = withProfile(applied, {
      displayName: 'External',
      updatedAt: '2020-01-01T00:00:00.000Z',
    });
    // The bounded reconcile sees the same ambiguous document — order stays unknown.
    m.api.on('getMe', () => Promise.resolve(foreign));
    const ctx = m.controller.ownerContext()!;
    expect(await applyRead(m, foreign, ctx)).toBe('dropped');
    await waitFor(() => snap(m).profileStale === true);
    expect(m.api.count('getMe')).toBe(1); // exactly ONE bounded reconcile — no loop
    expect(snap(m).user!.displayName).not.toBe('External'); // applied profile preserved
  });

  it('profileStale clears on an ORDERABLE read — unresolvedWrites is unaffected', async () => {
    const m = mkStack();
    await signInA(m);
    const applied = m.controller.activeEntry!.user;
    const foreign = withProfile(applied, {
      displayName: 'External',
      updatedAt: '2020-01-01T00:00:00.000Z',
    });
    m.api.on('getMe', () => Promise.resolve(foreign));
    const ctx1 = m.controller.ownerContext()!;
    await applyRead(m, foreign, ctx1);
    await waitFor(() => snap(m).profileStale === true);

    const orderable = withProfile(applied, {
      displayName: 'Resolved',
      updatedAt: '2099-01-01T00:00:00.000Z',
    });
    const ctx2 = m.controller.ownerContext()!;
    expect(await applyRead(m, orderable, ctx2)).toBe('applied');
    expect(snap(m).profileStale).toBe(false);
    expect(snap(m).user!.displayName).toBe('Resolved');
  });

  it('owner binding: a read minted by a superseded owner is dropped (E4.8)', async () => {
    const m = mkStack();
    standardAccounts(m.api);
    await m.controller.signIn('a@x.test', 'pw');
    const ctx = m.controller.ownerContext()!;
    await m.controller.signOut();
    await m.controller.signIn('b@x.test', 'pw'); // same device, NEW owner
    const r = await applyRead(m, user('uA'), ctx);
    expect(r).toBe('dropped');
  });
});

describe('updateRemoteProfile — serialized mutation lane (E4.23–E4.27)', () => {
  it('two concurrent edits: the second never dispatches while the first is in flight (E4.23/24)', async () => {
    const m = mkStack();
    await signInA(m);
    let calls = 0;
    m.api.on('updateMe', () => {
      calls += 1;
      return calls === 1 ? flight1.promise : flight2.promise;
    });
    const flight1 = deferred<PublicUser>();
    const flight2 = deferred<PublicUser>();
    const base = m.controller.activeEntry!.user;

    const s1 = m.controller.updateRemoteProfile({ displayName: 'One' });
    const s2 = m.controller.updateRemoteProfile({ displayName: 'Two' });
    await waitFor(() => m.api.count('updateMe') === 1);
    await waitFor(() => snap(m).status === 'authenticated'); // settle microtasks
    expect(m.api.count('updateMe')).toBe(1); // lane holds #2 — server commits are ordered

    flight1.resolve(withProfile(base, { displayName: 'One' }));
    await waitFor(() => m.api.count('updateMe') === 2);
    flight2.resolve(withProfile(base, { displayName: 'Two' }));
    expect((await s1).kind).toBe('saved');
    expect((await s2).kind).toBe('saved');
    expect(snap(m).user!.displayName).toBe('Two');
  });

  it('timeout → bounded reconcile → unconfirmed + unresolvedWrites; next edit is blocked (E4.25)', async () => {
    const m = mkStack();
    await signInA(m);
    const old = m.controller.activeEntry!.user;
    m.api.on('updateMe', () => Promise.reject(new ApiTimeoutError(30_000)));
    m.api.on('getMe', () => Promise.resolve(old)); // reconcile reads the OLD value

    const r = await m.controller.updateRemoteProfile({ displayName: 'Maybe' });
    expect(r.kind).toBe('unconfirmed');
    expect(snap(m).unresolvedWrites).toBe(true);
    expect(m.api.count('getMe')).toBe(1);

    const blocked = await m.controller.updateRemoteProfile({ displayName: 'Next' });
    expect(blocked.kind).toBe('blocked');
    expect(m.api.count('updateMe')).toBe(1); // never dispatched
  });

  it('a matching reconcile value reports qualified saved — the flag still blocks (E4.29)', async () => {
    const m = mkStack();
    await signInA(m);
    const old = m.controller.activeEntry!.user;
    m.api.on('updateMe', () => Promise.reject(new ApiTimeoutError(30_000)));
    // An EXTERNAL writer set the same value — the match cannot prove OUR patch landed.
    m.api.on('getMe', () =>
      Promise.resolve(withProfile(old, { displayName: 'Maybe', updatedAt: old.updatedAt })),
    );
    const r = await m.controller.updateRemoteProfile({ displayName: 'Maybe' });
    expect(r.kind).toBe('saved');
    expect(r.kind === 'saved' && r.qualified).toBe(true);
    expect(snap(m).unresolvedWrites).toBe(true); // reads never clear it
    const blocked = await m.controller.updateRemoteProfile({ displayName: 'Next' });
    expect(blocked.kind).toBe('blocked');
  });

  it('force dispatches past the block and reports saved+qualified (E4.28)', async () => {
    const m = mkStack();
    await signInA(m);
    const base = m.controller.activeEntry!.user;
    m.api.on('updateMe', () => Promise.reject(new ApiTimeoutError(30_000)));
    m.api.on('getMe', () => Promise.resolve(base));
    await m.controller.updateRemoteProfile({ displayName: 'A' });
    expect(snap(m).unresolvedWrites).toBe(true);

    m.api.on('updateMe', () =>
      Promise.resolve(
        withProfile(base, { displayName: 'B', updatedAt: '2099-01-01T00:00:00.000Z' }),
      ),
    );
    const forced = await m.controller.updateRemoteProfile({ displayName: 'B' }, { force: true });
    expect(forced).toMatchObject({ kind: 'saved', qualified: true });
    expect(m.api.count('updateMe')).toBe(2);
    expect(snap(m).unresolvedWrites).toBe(true); // only an owner change clears it
  });

  it('unresolvedWrites clears ONLY on owner change', async () => {
    const m = mkStack();
    standardAccounts(m.api);
    await m.controller.signIn('a@x.test', 'pw');
    const base = m.controller.activeEntry!.user;
    m.api.on('updateMe', () => Promise.reject(new ApiTimeoutError(30_000)));
    m.api.on('getMe', () => Promise.resolve(base));
    await m.controller.updateRemoteProfile({ displayName: 'A' });
    expect(snap(m).unresolvedWrites).toBe(true);
    await m.controller.signOut();
    await m.controller.signIn('b@x.test', 'pw');
    expect(snap(m).unresolvedWrites).toBe(false);
  });

  it('an owner change while a queued edit is pending drops it — never dispatched (E4.26)', async () => {
    const m = mkStack();
    await signInA(m);
    const flight = deferred<PublicUser>();
    m.api.on('updateMe', () => flight.promise);
    const s1 = m.controller.updateRemoteProfile({ displayName: 'One' });
    const s2 = m.controller.updateRemoteProfile({ displayName: 'Two' }); // queued in the lane
    await waitFor(() => m.api.count('updateMe') === 1);
    await m.controller.signOut(); // owner change mid-flight
    flight.resolve(user('uA')); // the in-flight PATCH resolves late
    expect((await s1).kind).toBe('dropped');
    expect((await s2).kind).toBe('dropped');
    expect(m.api.count('updateMe')).toBe(1); // #2 was never sent under the dead owner
  });

  it('a queued edit never crosses owners: A queues → logout → B logs in → never dispatched (E4.26b)', async () => {
    const m = mkStack();
    standardAccounts(m.api);
    await m.controller.signIn('a@x.test', 'pw');
    const flight = deferred<PublicUser>();
    m.api.on('updateMe', () => flight.promise);
    const s1 = m.controller.updateRemoteProfile({ displayName: 'One' });
    const s2 = m.controller.updateRemoteProfile({ displayName: 'Two' }); // queued under owner A
    await waitFor(() => m.api.count('updateMe') === 1);
    await m.controller.signOut();
    await m.controller.signIn('b@x.test', 'pw'); // a NEW owner is active when #2 reaches dispatch
    flight.resolve(withProfile(user('uA'), { displayName: 'One' }));
    expect((await s1).kind).toBe('dropped');
    expect((await s2).kind).toBe('dropped'); // originating owner captured at enqueue — mismatch at dispatch
    expect(m.api.count('updateMe')).toBe(1); // the queued edit NEVER ran under B
    expect(snap(m).user!.id).toBe('uB'); // B's profile untouched
  });

  it("a late uncertain settle from a dead owner cannot reset the CURRENT owner's ordering state", async () => {
    const m = mkStack();
    standardAccounts(m.api);
    await m.controller.signIn('a@x.test', 'pw');
    const ac = new AbortController();
    const flight = deferred<PublicUser>();
    m.api.on('updateMe', () => flight.promise); // A's PATCH hangs in flight
    const sA = m.controller.updateRemoteProfile({ displayName: 'A-edit' }, { signal: ac.signal });
    await waitFor(() => m.api.count('updateMe') === 1);

    // owner change while A's PATCH is still pending; B mints reads
    await m.controller.signOut();
    await m.controller.signIn('b@x.test', 'pw');
    m.controller.ownerContext();
    m.controller.ownerContext();
    m.controller.ownerContext();
    m.controller.ownerContext();
    const staleRead = m.controller.ownerContext()!; // opSeq=5, minted BEFORE B's save

    // A's waiter settles uncertain LATE under owner B (caller abort — a
    // deadline-fired ApiTimeoutError reaches the very same branch via
    // `bounded`, which bypasses authedCore's generation checks).
    ac.abort();
    expect((await sA).kind).toBe('dropped'); // dead owner's state untouched
    expect(snap(m).user!.id).toBe('uB');

    // B saves — the echo fences everything B minted before the ack…
    m.api.on('updateMe', () => Promise.resolve(withProfile(user('uB'), { displayName: 'B-new' })));
    const sB = await m.controller.updateRemoteProfile({ displayName: 'B-new' });
    expect(sB.kind).toBe('saved');
    // …including this older read. With the bug, A's late error had REPLACED
    // B's record (opSeq/barriers/flags reset) — the read would slip the fence.
    const applied = await applyRead(
      m,
      withProfile(user('uB'), { displayName: 'sneaky', updatedAt: '2999-01-01T00:00:00Z' }),
      staleRead,
    );
    expect(applied).toBe('dropped'); // still fenced by the preserved barrier
    expect(snap(m).user!.displayName).toBe('B-new');
  });

  it('abort detaches the waiter; a late echo is never delivered to a dead caller (E4.27/A3)', async () => {
    const m = mkStack();
    await signInA(m);
    const base = m.controller.activeEntry!.user;
    const flight = deferred<PublicUser>();
    m.api.on('updateMe', () => flight.promise);
    m.api.on('getMe', () => Promise.resolve(base)); // reconcile → old value → stays unknown
    const ac = new AbortController();
    const s = m.controller.updateRemoteProfile({ displayName: 'One' }, { signal: ac.signal });
    await waitFor(() => m.api.count('updateMe') === 1);
    ac.abort();
    expect((await s).kind).toBe('dropped'); // waiter detached, mutation kept running server-side
    expect(snap(m).unresolvedWrites).toBe(true); // outcome uncertain — flag raised
    expect(m.api.count('getMe')).toBe(1); // the bounded reconcile ran
    flight.resolve(withProfile(base, { displayName: 'One' })); // the echo lands AFTER the abort
    await flush();
    expect(snap(m).user!.displayName).not.toBe('One'); // never delivered to an aborted caller
    expect(snap(m).unresolvedWrites).toBe(true); // still unknown — reads never clear it
  });

  it('a definite server rejection surfaces as rejected — no unresolvedWrites', async () => {
    const m = mkStack();
    await signInA(m);
    m.api.on('updateMe', () => {
      throw apiFail(400, 'VALIDATION');
    });
    const r = await m.controller.updateRemoteProfile({ displayName: 'Nope' });
    expect(r).toEqual({ kind: 'rejected', failure: { status: 400, code: 'VALIDATION' } });
    expect(snap(m).unresolvedWrites).toBe(false);
  });
});

describe('commitCredentials merge — bound to the originating {gen,sid,userId} (E5.13/14)', () => {
  it('same {gen,sid,userId}: an applied mutation profile survives the refresh payload', async () => {
    const m = mkStack();
    await signInA(m);
    const base = m.controller.activeEntry!.user;
    const ctx = m.controller.ownerContext()!;
    await m.controller.applyRemoteUser(
      withProfile(base, { displayName: 'Applied', updatedAt: '2099-01-01T00:00:00.000Z' }),
      ctx,
      'mutation',
    );
    const c = await m.controller.commitCredentials(
      { accessToken: 'atN', refreshToken: tok(SID_A, 'secN') },
      base, // the pre-flight captured profile — older document
      { gen: m.controller.currentGeneration, prevRev: m.controller.activeEntry!.rev },
    );
    expect(c.kind).toBe('ok');
    expect(m.controller.activeEntry!.user.displayName).toBe('Applied');
  });

  it('a same-user NEW session does NOT inherit the previous session profile (E5.13)', async () => {
    const m = mkStack();
    await signInA(m);
    const base = m.controller.activeEntry!.user;
    const ctx = m.controller.ownerContext()!;
    await m.controller.applyRemoteUser(
      withProfile(base, { displayName: 'Applied', updatedAt: '2099-01-01T00:00:00.000Z' }),
      ctx,
      'mutation',
    );
    const c = await m.controller.commitCredentials(
      { accessToken: 'atB', refreshToken: tok(SID_B, 'secB') }, // different sid — re-login
      base,
      { gen: m.controller.currentGeneration, prevRev: m.controller.activeEntry!.rev },
    );
    expect(c.kind).toBe('ok');
    expect(m.controller.activeEntry!.user.displayName).toBe(base.displayName); // payload user wins
  });
});
