import { ApiError, ApiTimeoutError } from '@/lib/api-client';
import { deferred, flush, waitFor } from '@/test-utils/mem-store';
import {
  ENTRY_KEY,
  PERMIT_KEY,
  CANARY_PW,
  SID_A,
  SID_B,
  apiFail,
  entryOf,
  loginBody,
  mkStack,
  offline,
  refreshBody,
  signInA,
  snap,
  standardAccounts,
  tok,
  user,
  type Stack,
} from '@/test-utils/auth-harness';
import type { Capture } from '../auth-controller';

const unauthorized = () => apiFail(401, 'TOKEN_EXPIRED');
const rotated = (m: Stack) => m.api.on('refresh', () => refreshBody(SID_A, 'secA2', 'atA2'));

/** Runs `fn` and normalizes the outcome without ever leaking a raw error to assertions. */
interface Settled<T> {
  v?: T;
  e?: string;
  outcome?: string;
}
const settleReq = <T>(p: Promise<T>): Promise<Settled<T>> =>
  p.then(
    (v): Settled<T> => ({ v }),
    (e: { name: string; outcome?: string }): Settled<T> => ({ e: e.name, outcome: e.outcome }),
  );

describe('protected requests — generation-bound delivery (A3)', () => {
  it('a late SUCCESSFUL response after logout is discarded (StaleGenerationError)', async () => {
    const m = mkStack();
    await signInA(m);
    const response = deferred<string>();
    const req = settleReq(m.controller.authedRequest(() => response.promise));
    await m.controller.signOut();
    response.resolve('stale-data');
    expect(await req).toEqual({ e: 'StaleGenerationError', outcome: undefined });
  });

  it('a late transport REJECTION after logout never delivers the obsolete error', async () => {
    const m = mkStack();
    await signInA(m);
    const barrier = deferred<string>();
    const req = settleReq(m.controller.authedRequest(() => barrier.promise));
    await m.controller.signOut();
    barrier.reject(new Error('old network failure'));
    expect((await req).e).toBe('StaleGenerationError');
    expect(snap(m).status).toBe('guest');
  });

  it('the stale RETRY response after 401→refresh→logout is never delivered (explicit barriers)', async () => {
    const m = mkStack();
    await signInA(m);
    rotated(m);
    const gate = deferred<string>();
    let retryDispatched = false;
    const req = settleReq(
      m.controller.authedRequest(async (bearer) => {
        if (bearer === 'atA') throw unauthorized();
        retryDispatched = true; // refresh + commit fully settled
        return gate.promise;
      }),
    );
    await waitFor(() => retryDispatched);
    await m.controller.signOut();
    gate.resolve('ok-late');
    expect((await req).e).toBe('StaleGenerationError'); // strict — never 'ok-late'
  });

  it('waiter superseded before the retry → stale; no foreign-credential retry', async () => {
    const m = mkStack();
    await signInA(m);
    const gate = deferred<void>();
    const bearers: string[] = [];
    const req = settleReq(
      m.controller.authedRequest(async (b) => {
        bearers.push(b);
        await gate.promise;
        throw unauthorized();
      }),
    );
    await waitFor(() => bearers.length === 1);
    await m.controller.signOut();
    gate.resolve();
    expect((await req).e).toBe('StaleGenerationError');
    expect(bearers).toEqual(['atA']);
    expect(m.api.count('refresh')).toBe(0);
  });

  it('delayed 401 after a REAL same-session commit reuses the winner bearer — zero extra rotation', async () => {
    const m = mkStack();
    const a = await signInA(m);
    m.api.on('refresh', () => {
      throw new Error('MUST NOT ROTATE');
    });
    const first = deferred<void>();
    const bearers: string[] = [];
    const req = settleReq(
      m.controller.authedRequest(async (b) => {
        bearers.push(b);
        if (bearers.length === 1) {
          await first.promise;
          throw unauthorized();
        }
        return `ok:${b}`;
      }),
    );
    await waitFor(() => bearers.length === 1);
    const c = await m.controller.commitCredentials(
      { accessToken: 'atNEW', refreshToken: tok(SID_A, 'secA2') },
      user('uA'),
      { gen: m.controller.currentGeneration, prevRev: a.rev },
    );
    expect(c.kind).toBe('ok');
    first.resolve();
    expect(await req).toEqual({ v: 'ok:atNEW' });
    expect(bearers).toEqual(['atA', 'atNEW']);
    expect(m.api.count('refresh')).toBe(0);
  });

  it('authenticating with no session throws NotAuthenticated; the transport is never called', async () => {
    const m = mkStack();
    const run = jest.fn();
    await expect(m.controller.authedRequest(run)).rejects.toMatchObject({
      name: 'NotAuthenticatedError',
    });
    expect(run).not.toHaveBeenCalled();
  });

  it('non-401 failures propagate untouched without any refresh', async () => {
    const m = mkStack();
    await signInA(m);
    const err = apiFail(500, 'INTERNAL_ERROR');
    await expect(m.controller.authedRequest(async () => Promise.reject(err))).rejects.toBe(err);
    expect(m.api.count('refresh')).toBe(0);
  });
});

describe('scoped single-flight refresh (F1)', () => {
  it('N concurrent 401s on the same gen+session share ONE refresh; each retries once on the new bearer', async () => {
    const m = mkStack();
    await signInA(m);
    const gate = deferred<ReturnType<typeof refreshBody>>();
    m.api.on('refresh', () => gate.promise);
    const bearers: string[] = [];
    const run = async (b: string) => {
      bearers.push(b);
      if (b === 'atA') throw unauthorized();
      return `ok:${b}`;
    };
    const reqs = [1, 2, 3].map(() => settleReq(m.controller.authedRequest(run)));
    await waitFor(() => bearers.filter((b) => b === 'atA').length === 3);
    await flush();
    expect(m.api.count('refresh')).toBe(1);
    gate.resolve(refreshBody(SID_A, 'secA2', 'atA2'));
    const out = await Promise.all(reqs);
    expect(out).toEqual([{ v: 'ok:atA2' }, { v: 'ok:atA2' }, { v: 'ok:atA2' }]);
    expect(m.api.count('refresh')).toBe(1);
  });

  it('flights are scoped by generation: a new session never joins the old session’s flight', async () => {
    const m = mkStack();
    standardAccounts(m.api);
    await m.controller.signIn('a@x.test', 'pw');
    const gate = deferred<ReturnType<typeof refreshBody>>();
    m.api.on('refresh', () => gate.promise);
    const reqA = settleReq(m.controller.authedRequest(async () => Promise.reject(unauthorized())));
    await waitFor(() => m.api.count('refresh') === 1);
    await m.controller.signOut();
    await m.controller.signIn('b@x.test', 'pw');
    m.api.on('refresh', () => refreshBody(SID_B, 'secB2', 'atB2'));
    const reqB = settleReq(
      m.controller.authedRequest(async (b) => {
        if (b === 'atB') throw unauthorized();
        return `ok:${b}`;
      }),
    );
    expect(await reqB).toEqual({ v: 'ok:atB2' });
    gate.resolve(refreshBody(SID_A, 'secA2', 'atA2'));
    expect((await reqA).e).toBe('StaleGenerationError');
    expect(m.api.count('refresh')).toBe(2);
  });

  it('authenticated WITHOUT a bearer joins the scoped flight — never a bearerless probe (X2)', async () => {
    const m = mkStack();
    await signInA(m);
    rotated(m);
    // drop the memory access token (e.g. after hydration) while the durable pair stays intact
    (m.controller as unknown as { active: { accessToken: string | null } }).active.accessToken =
      null;
    const seen: string[] = [];
    const r = await m.controller.authedRequest(async (b) => {
      seen.push(b);
      return 'ok';
    });
    expect(r).toBe('ok');
    expect(seen).toEqual(['atA2']); // refreshed bearer only — no empty/undefined probe
    expect(m.api.count('refresh')).toBe(1);
  });
});

describe('refresh classification', () => {
  const failRefresh = (m: Stack, e: Error) =>
    m.api.on('refresh', () => {
      throw e;
    });
  const req = (m: Stack) =>
    settleReq(m.controller.authedRequest(async () => Promise.reject(unauthorized())));

  it('401 + INVALID_CREDENTIALS is definitive expiry', async () => {
    const m = mkStack();
    await signInA(m);
    failRefresh(m, apiFail(401, 'INVALID_CREDENTIALS'));
    expect((await req(m)).outcome).toBe('expired');
    expect(snap(m)).toMatchObject({ status: 'guest' });
  });

  it('a truncated / non-authoritative 401 is transient — session kept, nothing destroyed (H1)', async () => {
    const m = mkStack();
    await signInA(m);
    failRefresh(m, apiFail(401, 'UNPARSEABLE_ERROR'));
    const sec0 = m.sec.mutations;
    expect((await req(m)).outcome).toBe('transient');
    expect(m.sec.mutations).toBe(sec0);
    expect(m.controller.activeEntry).not.toBeNull();
    expect(snap(m).status).toBe('degraded');
    expect((await m.restart()).kind).toBe('valid');
  });

  it.each([
    ['429', apiFail(429, 'RATE_LIMITED')],
    ['503', apiFail(503, 'AUTH_UNAVAILABLE')],
    ['network', offline()],
    ['timeout', new ApiTimeoutError(100)],
    ['malformed 2xx', new ApiError(200, 'INVALID_RESPONSE')],
  ])('%s → transient (degraded, session kept)', async (_n, err) => {
    const m = mkStack();
    await signInA(m);
    failRefresh(m, err);
    expect((await req(m)).outcome).toBe('transient');
    expect(snap(m).status).toBe('degraded');
    expect((await m.restart()).kind).toBe('valid');
  });

  it('vault write failure after a refresh 200 → expired via the FULL transition (nothing persisted, memory cleared)', async () => {
    const m = mkStack();
    await signInA(m);
    rotated(m);
    m.sec.failNext('set'); // rotation entry write rejects
    expect((await req(m)).outcome).toBe('expired');
    expect(m.controller.activeEntry).toBeNull();
    expect(snap(m).notice!.kind).toBe('SESSION_EXPIRED');
    expect((await m.restart()).kind).not.toBe('valid');
  });

  it('refresh commit supersession (logout mid-commit) is stale — never expires a newer state', async () => {
    const m = mkStack();
    await signInA(m);
    rotated(m);
    const gate = deferred<void>();
    m.as.hold('set', PERMIT_KEY, gate.promise);
    const r = req(m);
    await waitFor(() => m.as.ops.includes(`set:${PERMIT_KEY}`));
    const out = m.controller.signOut();
    gate.resolve();
    await out;
    expect((await r).e).toBe('StaleGenerationError');
    expect(snap(m).notice!.kind).not.toBe('SESSION_EXPIRED');
    expect((await m.restart()).kind).not.toBe('valid');
  });

  it('an obsolete flight rejection is normalized at the request boundary (never a raw internal error)', async () => {
    const m = mkStack();
    await signInA(m);
    const gate = deferred<never>();
    m.api.on('refresh', () => gate.promise);
    const r = req(m);
    await waitFor(() => m.api.count('refresh') === 1);
    await m.controller.signOut();
    gate.reject(new TypeError('Cannot read properties of null'));
    expect((await r).e).toBe('StaleGenerationError');
  });
});

describe('bounded 409 recovery with lineage proof (A4) — real recover409', () => {
  const ctx = (m: Stack, over: Partial<Capture> = {}): Capture => ({
    gen: m.controller.currentGeneration,
    rev: 'rev0',
    sid: SID_A,
    userId: 'uA',
    secret: 'secA-old'.padEnd(16, '_'),
    token: tok(SID_A, 'secA-old'),
    user: user('uA'),
    ...over,
  });
  const seed = (m: Stack, entry: ReturnType<typeof entryOf>, permit: string | null = entry.rev) => {
    m.secM.set(ENTRY_KEY, JSON.stringify(entry));
    if (permit) m.asM.set(PERMIT_KEY, JSON.stringify({ v: 1, rev: permit }));
  };
  const lost = async (m: Stack) => (await m.controller.recover409(ctx(m))).kind;

  it('absent / unchanged / denied / foreign sid / foreign user / OLDER same-family → lost (older NEVER presented)', async () => {
    const absent = mkStack();
    expect(await lost(absent)).toBe('lost');

    const unchanged = mkStack();
    seed(unchanged, entryOf('rev0', null, SID_A, 'secA-old'.padEnd(16, '_')));
    expect(await lost(unchanged)).toBe('lost');

    const denied = mkStack();
    seed(denied, entryOf('revW', 'rev0', SID_A, 'secNew'), null);
    expect(await lost(denied)).toBe('lost');

    const foreignSid = mkStack();
    seed(foreignSid, entryOf('revF', 'rev0', SID_B, 'secB'));
    expect(await lost(foreignSid)).toBe('lost');

    const foreignUser = mkStack();
    seed(foreignUser, entryOf('revF', 'rev0', SID_A, 'secNew', 'uX'));
    expect(await lost(foreignUser)).toBe('lost');

    const older = mkStack();
    seed(older, entryOf('revOLDER', 'revX', SID_A, 'secOLDER'));
    older.api.on('refresh', () => {
      throw new Error('MUST NOT BE CALLED');
    });
    expect(await lost(older)).toBe('lost');
    expect(older.api.count('refresh')).toBe(0);
  });

  it('a vault read error is transient (storage failure ≠ evidence)', async () => {
    const m = mkStack();
    seed(m, entryOf('r', 'x', SID_A, 'x'));
    m.sec.failNext('get');
    expect(await lost(m)).toBe('transient');
  });

  it('direct successor WITHOUT a memory bearer → ONE bounded exchange, committed (entry+permit+prevRev) before its bearer', async () => {
    const m = mkStack();
    seed(m, entryOf('revW', 'rev0', SID_A, 'secNew'));
    m.api.on('refresh', () => refreshBody(SID_A, 'secNewer', 'atX'));
    const r = await m.controller.recover409(ctx(m));
    expect(r).toMatchObject({ kind: 'rotated-elsewhere', bearer: 'atX' });
    expect(m.api.count('refresh')).toBe(1);
    expect(m.api.args('refresh')).toEqual([tok(SID_A, 'secNew')]); // the PROVEN successor only
    expect(r.kind === 'rotated-elsewhere' && r.bearer).toBe(m.controller.activeEntry!.accessToken);
    const rd = await m.restart();
    expect(rd.kind === 'valid' && rd.entry.prevRev).toBe('revW');
    expect(rd.kind === 'valid' && rd.entry.refreshToken).toBe(tok(SID_A, 'secNewer'));
  });

  it('the exchange hitting a second 409 → lost (no recursion); authoritative loss codes only', async () => {
    const rotatedAgain = mkStack();
    seed(rotatedAgain, entryOf('revW', 'rev0', SID_A, 'secNew'));
    rotatedAgain.api.on('refresh', () => {
      throw apiFail(409, 'TOKEN_ROTATED');
    });
    expect(await lost(rotatedAgain)).toBe('lost');
    expect(rotatedAgain.api.count('refresh')).toBe(1);

    const unrelated = mkStack();
    seed(unrelated, entryOf('revW', 'rev0', SID_A, 'secNew'));
    unrelated.api.on('refresh', () => {
      throw apiFail(401, 'UNPARSEABLE_ERROR');
    });
    expect(await lost(unrelated)).toBe('transient');
  });

  it('matching successor revision WITH a usable bearer → winner bearer, ZERO remote calls (R4 control)', async () => {
    const m = mkStack();
    const a = await signInA(m);
    const w = await m.controller.commitCredentials(
      { accessToken: 'atW', refreshToken: tok(SID_A, 'secW') },
      user('uA'),
      { gen: m.controller.currentGeneration, prevRev: a.rev },
    );
    expect(w.kind).toBe('ok');
    const n0 = m.api.calls.length;
    const r = await m.controller.recover409(ctx(m, { rev: a.rev, secret: 'secA'.padEnd(16, '_') }));
    expect(r).toMatchObject({ kind: 'rotated-elsewhere', bearer: 'atW' });
    expect(m.api.calls.length).toBe(n0);
  });

  it('matching successor revision WITHOUT a usable bearer → the bounded exchange (R4)', async () => {
    const m = mkStack();
    const a = await signInA(m);
    await m.controller.commitCredentials(
      { accessToken: 'atW', refreshToken: tok(SID_A, 'secW') },
      user('uA'),
      { gen: m.controller.currentGeneration, prevRev: a.rev },
    );
    const revW = m.controller.activeEntry!.rev;
    (m.controller as unknown as { active: { accessToken: string | null } }).active.accessToken =
      null;
    m.api.on('refresh', () => refreshBody(SID_A, 'secX', 'atX'));
    const n0 = m.api.calls.length;
    const r = await m.controller.recover409(ctx(m, { rev: a.rev, secret: 'secA'.padEnd(16, '_') }));
    expect(r).toMatchObject({ kind: 'rotated-elsewhere', bearer: 'atX' });
    const refreshes = m.api.calls.slice(n0).filter((c) => c.fn === 'refresh');
    expect(refreshes).toHaveLength(1);
    expect(refreshes[0]!.arg).toBe(tok(SID_A, 'secW'));
    const rd = await m.restart();
    expect(rd.kind === 'valid' && rd.entry.prevRev).toBe(revW);
  });

  it('409 reread HELD past logout → stale; ZERO successor refresh calls (E5)', async () => {
    const m = mkStack();
    standardAccounts(m.api);
    seed(m, entryOf('revW', 'rev0', SID_A, 'secNew'));
    const gate = deferred<void>();
    m.sec.hold('get', ENTRY_KEY, gate.promise);
    const g = m.controller.currentGeneration;
    const rec = m.controller.recover409(ctx(m, { gen: g }));
    await waitFor(() => m.sec.ops.includes(`get:${ENTRY_KEY}`));
    await m.controller.signOut();
    gate.resolve();
    expect((await rec).kind).toBe('stale');
    expect(m.api.count('refresh')).toBe(0);
  });
});

describe('D34-02 — logout between credential publication and the 409 continuation', () => {
  it('yields a stale-generation outcome — no TypeError, no extra protected request, no delivery', async () => {
    const m = mkStack();
    const a = await signInA(m);
    // the vault holds the winner's direct successor; memory still has no usable bearer for it
    m.secM.set(ENTRY_KEY, JSON.stringify(entryOf('revW', a.rev, SID_A, 'secW')));
    m.asM.set(PERMIT_KEY, JSON.stringify({ v: 1, rev: 'revW' }));
    let refreshes = 0;
    m.api.on('refresh', () => {
      refreshes++;
      if (refreshes === 1) throw apiFail(409, 'TOKEN_ROTATED');
      return refreshBody(SID_A, 'secX', 'atX');
    });

    // Logout lands EXACTLY at publication (the commit's synchronous apply), before recover409 continues.
    let fired = false;
    const unsubscribe = m.controller.subscribe(() => {
      const cur = m.controller.activeEntry;
      if (!fired && cur && cur.accessToken === 'atX') {
        fired = true;
        void m.controller.signOut();
      }
    });

    const protectedCalls: string[] = [];
    const result = await settleReq(
      m.controller.authedRequest(async (bearer) => {
        protectedCalls.push(bearer);
        throw unauthorized();
      }),
    );
    unsubscribe();

    expect(fired).toBe(true);
    expect(result).toEqual({ e: 'StaleGenerationError', outcome: undefined }); // exact stale outcome
    expect(protectedCalls).toEqual(['atA']); // NO additional protected request after logout
    expect(refreshes).toBe(2); // the bounded exchange was not repeated
    expect(m.controller.activeEntry).toBeNull();
    expect(snap(m).status).toBe('guest');
    expect((await m.restart()).kind).not.toBe('valid'); // the queued logout denied the pair
  });
});

describe('waiter cancellation and deadlines', () => {
  it('abort detaches only the waiter; the shared flight still settles', async () => {
    const m = mkStack();
    await signInA(m);
    const gate = deferred<ReturnType<typeof refreshBody>>();
    m.api.on('refresh', () => gate.promise);
    const ac = new AbortController();
    const waiter = settleReq(
      m.controller.authedRequest(async () => Promise.reject(unauthorized()), { signal: ac.signal }),
    );
    await waitFor(() => m.api.count('refresh') === 1);
    ac.abort();
    expect((await waiter).e).toBe('AbortError');
    gate.resolve(refreshBody(SID_A, 'secA2', 'atA2'));
    await waitFor(() => m.controller.activeEntry?.accessToken === 'atA2'); // flight completed independently
    expect(snap(m).status).toBe('authenticated');
  });

  it('absolute deadline rejects the waiter with a timeout and cleans timers + listeners', async () => {
    jest.useFakeTimers();
    try {
      const m = mkStack();
      await signInA(m);
      const ac = new AbortController();
      const removeSpy = jest.spyOn(ac.signal, 'removeEventListener');
      const p = settleReq(
        m.controller.authedRequest(() => new Promise<string>(() => {}), {
          signal: ac.signal,
          deadlineMs: 250,
        }),
      );
      await jest.advanceTimersByTimeAsync(251);
      expect((await p).e).toBe('ApiTimeoutError');
      expect(removeSpy).toHaveBeenCalled();
      expect(jest.getTimerCount()).toBe(0);
    } finally {
      jest.useRealTimers();
    }
  });

  it('a pre-aborted signal rejects before any protected call', async () => {
    const m = mkStack();
    await signInA(m);
    const ac = new AbortController();
    ac.abort();
    const run = jest.fn();
    expect((await settleReq(m.controller.authedRequest(run, { signal: ac.signal }))).e).toBe(
      'AbortError',
    );
    expect(run).not.toHaveBeenCalled();
  });
});

describe('hydration + reconnect (guest-first startup)', () => {
  const seedValid = (m: Stack) => {
    m.secM.set(ENTRY_KEY, JSON.stringify(entryOf('r0', null, SID_A, 'secA')));
    m.asM.set(PERMIT_KEY, JSON.stringify({ v: 1, rev: 'r0' }));
  };

  it('empty vault → guest, no network', async () => {
    const m = mkStack();
    await m.controller.hydrate();
    expect(snap(m).status).toBe('guest');
    expect(m.api.calls).toHaveLength(0);
  });

  it('valid pair + refresh success → authenticated; the rotated pair is committed with lineage', async () => {
    const m = mkStack();
    seedValid(m);
    rotated(m);
    await m.controller.hydrate();
    expect(snap(m)).toMatchObject({ status: 'authenticated', user: { id: 'uA' } });
    const rd = await m.restart();
    expect(rd.kind === 'valid' && rd.entry.prevRev).toBe('r0');
    expect(m.controller.activeEntry!.accessToken).toBe('atA2'); // access token is memory-only
    expect(JSON.stringify([...m.secM.values(), ...m.asM.values()])).not.toContain('atA2');
  });

  it('valid pair + network failure → degraded (profile kept, nothing cleared)', async () => {
    const m = mkStack();
    seedValid(m);
    await m.controller.hydrate(); // refresh handler absent → offline
    expect(snap(m)).toMatchObject({ status: 'degraded', user: { id: 'uA' } });
    expect((await m.restart()).kind).toBe('valid');
  });

  it('degraded → foreground reconnect → authenticated', async () => {
    const m = mkStack();
    seedValid(m);
    await m.controller.hydrate();
    expect(snap(m).status).toBe('degraded');
    rotated(m);
    await m.controller.reconnect();
    expect(snap(m).status).toBe('authenticated');
  });

  it('valid pair + definitive 401 → guest with an expired notice; vault denied', async () => {
    const m = mkStack();
    seedValid(m);
    m.api.on('refresh', () => {
      throw apiFail(401, 'INVALID_CREDENTIALS');
    });
    await m.controller.hydrate();
    expect(snap(m)).toMatchObject({ status: 'guest', user: null });
    expect(snap(m).notice!.kind).toBe('SESSION_EXPIRED');
    expect((await m.restart()).kind).not.toBe('valid');
  });

  it('vault read error → guest WITHOUT clearing anything', async () => {
    const m = mkStack();
    seedValid(m);
    m.sec.failNext('get');
    await m.controller.hydrate();
    expect(snap(m).status).toBe('guest');
    expect(m.sec.mutations + m.as.mutations).toBe(0);
    expect((await m.restart()).kind).toBe('valid');
  });

  it('a hung hydration is superseded by a user transition (transition’s generation wins)', async () => {
    const m = mkStack();
    seedValid(m);
    const gate = deferred<void>();
    m.sec.hold('get', ENTRY_KEY, gate.promise);
    const h = m.controller.hydrate();
    await waitFor(() => m.sec.ops.includes(`get:${ENTRY_KEY}`));
    standardAccounts(m.api);
    await m.controller.signIn('b@x.test', 'pw');
    gate.resolve();
    await h;
    expect(snap(m)).toMatchObject({ status: 'authenticated', user: { id: 'uB' } });
    expect(m.api.count('refresh')).toBe(0); // the stale restore never dispatched
  });
});

describe('credential leakage prevention', () => {
  it('no log call across the whole lifecycle ever contains a token, password or access token', async () => {
    const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((k) =>
      jest.spyOn(console, k).mockImplementation(() => {}),
    );
    try {
      const m = mkStack();
      standardAccounts(m.api);
      rotated(m);
      m.api.on('login', () => loginBody('uA', SID_A, 'secA', 'atA'));
      await m.controller.signIn('a@x.test', CANARY_PW);
      await m.controller.authedRequest(async (b) => {
        if (b === 'atA') throw unauthorized();
        return 'ok';
      });
      bothFailOnce(m);
      await m.controller.signOut();
      await m.controller.retrySignOutCleanup();
      const logged = JSON.stringify(spies.flatMap((s) => s.mock.calls));
      for (const canary of [CANARY_PW, 'secA', 'secA2', 'atA', 'atA2']) {
        expect(logged).not.toContain(canary);
      }
    } finally {
      spies.forEach((s) => s.mockRestore());
    }
  });

  it('the persisted dump holds refresh+user+nonces only — the access token is never persisted', async () => {
    const m = mkStack();
    await signInA(m);
    const dump = JSON.stringify([...m.secM.entries(), ...m.asM.entries()]);
    expect(dump).not.toContain('atA');
    expect(dump).toContain(tok(SID_A, 'secA'));
    expect(m.asM.get(PERMIT_KEY)).toMatch(/^\{"v":1,"rev":"rev_[0-9a-f]+"\}$/); // permit: nonce only
  });
});

function bothFailOnce(m: Stack) {
  m.as.failNext('del');
  m.sec.failNext('del');
}

describe('cancellation propagation inside the request lifecycle (P1-02)', () => {
  it('an already-expired deadline rejects before any dispatch or flight', async () => {
    const m = mkStack();
    await signInA(m);
    const run = jest.fn();
    const r = await settleReq(m.controller.authedRequest(run, { deadlineMs: 0 }));
    expect(r.e).toBe('ApiTimeoutError');
    expect(run).not.toHaveBeenCalled();
    expect(m.api.count('refresh')).toBe(0);
  });

  it('abort during the initial request → AbortError, no refresh, no retry', async () => {
    const m = mkStack();
    await signInA(m);
    rotated(m);
    const ac = new AbortController();
    const gate = deferred<string>();
    let calls = 0;
    const req = settleReq(
      m.controller.authedRequest(
        async () => {
          calls++;
          return gate.promise;
        },
        { signal: ac.signal },
      ),
    );
    await waitFor(() => calls === 1);
    ac.abort();
    gate.resolve('late');
    expect((await req).e).toBe('AbortError');
    expect(calls).toBe(1); // the cancelled caller never dispatches a retry
    expect(m.api.count('refresh')).toBe(0);
  });

  it('abort at the 401 boundary → the refresh flight is never started', async () => {
    const m = mkStack();
    await signInA(m);
    rotated(m);
    const ac = new AbortController();
    let calls = 0;
    const req = settleReq(
      m.controller.authedRequest(
        async () => {
          calls++;
          ac.abort(); // cancelled exactly at the failure boundary, before the retry decision
          throw unauthorized();
        },
        { signal: ac.signal },
      ),
    );
    expect((await req).e).toBe('AbortError');
    expect(calls).toBe(1);
    expect(m.api.count('refresh')).toBe(0);
  });

  it('a caller cancelled while awaiting the shared flight never dispatches — the other waiter still completes', async () => {
    const m = mkStack();
    await signInA(m);
    const gate = deferred<ReturnType<typeof refreshBody>>();
    m.api.on('refresh', () => gate.promise);
    const ac = new AbortController();
    const runA = jest.fn(async (): Promise<string> => Promise.reject(unauthorized()));
    const runB = jest.fn(async (b: string): Promise<string> => {
      if (b === 'atA') throw unauthorized();
      return `ok:${b}`;
    });
    const reqA = settleReq(m.controller.authedRequest(runA, { signal: ac.signal }));
    const reqB = settleReq(m.controller.authedRequest(runB));
    await waitFor(() => m.api.count('refresh') === 1); // ONE shared flight for both callers
    ac.abort();
    expect((await reqA).e).toBe('AbortError');
    gate.resolve(refreshBody(SID_A, 'secA2', 'atA2'));
    expect(await reqB).toEqual({ v: 'ok:atA2' }); // the shared flight was NOT cancelled for B
    await waitFor(() => m.controller.activeEntry?.accessToken === 'atA2');
    expect(runA).toHaveBeenCalledTimes(1); // A: initial call only — no retry after abort
    expect(runB).toHaveBeenCalledTimes(2);
    expect(snap(m).status).toBe('authenticated');
  });

  it('cancelled while waiting for a bearer flight (hydrated, no access token) → never dispatches', async () => {
    const m = mkStack();
    m.secM.set(ENTRY_KEY, JSON.stringify(entryOf('r0', null, SID_A, 'secA')));
    m.asM.set(PERMIT_KEY, JSON.stringify({ v: 1, rev: 'r0' }));
    const gate = deferred<ReturnType<typeof refreshBody>>();
    m.api.on('refresh', () => gate.promise);
    const hyd = m.controller.hydrate(); // restore → connecting → joins the refresh flight
    await waitFor(() => m.api.count('refresh') === 1);
    const ac = new AbortController();
    const run = jest.fn(async (): Promise<string> => 'should-not-run');
    const req = settleReq(m.controller.authedRequest(run, { signal: ac.signal }));
    ac.abort();
    expect((await req).e).toBe('AbortError');
    gate.resolve(refreshBody(SID_A, 'secA2', 'atA2'));
    await hyd;
    expect(run).not.toHaveBeenCalled(); // the dead caller never dispatched a protected call
    expect(snap(m).status).toBe('authenticated'); // the flight itself completed normally
  });

  it('deadline expiry while a refresh is pending stops the caller — the flight still commits', async () => {
    const m = mkStack();
    await signInA(m);
    const gate = deferred<ReturnType<typeof refreshBody>>();
    m.api.on('refresh', () => gate.promise);
    let calls = 0;
    jest.useFakeTimers();
    try {
      const req = settleReq(
        m.controller.authedRequest(
          async (b) => {
            calls++;
            if (b === 'atA') throw unauthorized();
            return `ok:${b}`;
          },
          { deadlineMs: 200 },
        ),
      );
      await jest.advanceTimersByTimeAsync(20); // the 401 lands; the refresh flight starts
      expect(m.api.count('refresh')).toBe(1);
      await jest.advanceTimersByTimeAsync(250); // the deadline passes mid-flight
      expect((await req).e).toBe('ApiTimeoutError');
      gate.resolve(refreshBody(SID_A, 'secA2', 'atA2'));
      await jest.advanceTimersByTimeAsync(20);
      expect(calls).toBe(1); // no protected retry after the deadline
      expect(m.controller.activeEntry?.accessToken).toBe('atA2'); // the flight itself is unaffected
    } finally {
      jest.useRealTimers();
    }
  });
});
