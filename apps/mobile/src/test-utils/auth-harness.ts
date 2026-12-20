import type {
  AuthResponse,
  PublicUser,
  RefreshResponse,
  SessionInfo,
  UpdateUserRequest,
} from '@recipe-manager/shared';
import { ApiError, ApiNetworkError } from '@/lib/api-client';
import { createVault, ENTRY_KEY, PERMIT_KEY, type StoredEntry } from '@/lib/secure-vault';
import type { AuthApi, CallOptions } from '@/features/auth/api-auth';
import { AuthController } from '@/features/auth/auth-controller';
import { MemStore } from './mem-store';

export { ENTRY_KEY, PERMIT_KEY };

/** 24-hex session ids + ≥16-char secrets satisfy the shared `refreshTokenSchema`. */
export const SID_A = 'a'.repeat(24);
export const SID_B = 'b'.repeat(24);
export const tok = (sid: string, name: string) => `${sid}.${name.padEnd(16, '_')}`;

let userClock = 0;
export const user = (id: string): PublicUser => ({
  id,
  email: `${id}@x.test`,
  displayName: id,
  locale: 'en',
  createdAt: '2027-01-15T08:00:00.000Z',
  updatedAt: `2027-01-15T08:00:${String(++userClock % 60).padStart(2, '0')}.000Z`,
});

export const loginBody = (uid: string, sid: string, secret: string, at: string): AuthResponse => ({
  user: user(uid),
  tokens: { accessToken: at, refreshToken: tok(sid, secret) },
});
export const refreshBody = (sid: string, secret: string, at: string): RefreshResponse => ({
  tokens: { accessToken: at, refreshToken: tok(sid, secret) },
});

export const apiFail = (status: number, code: string) => new ApiError(status, code);
export const offline = () => new ApiNetworkError();

export const entryOf = (
  rev: string,
  prevRev: string | null,
  sid: string,
  secret: string,
  uid = 'uA',
): StoredEntry => ({
  v: 1,
  rev,
  prevRev,
  refreshToken: tok(sid, secret),
  user: user(uid),
  storedAt: '2027-01-15T08:00:00.000Z',
});

type Handler = (...args: any[]) => unknown | Promise<unknown>; // eslint-disable-line @typescript-eslint/no-explicit-any

type FakeFn =
  | 'register'
  | 'login'
  | 'refresh'
  | 'logout'
  | 'getMe'
  | 'updateMe'
  | 'listSessions'
  | 'revokeSession';

export interface FakeApi extends AuthApi {
  calls: { fn: FakeFn; arg: unknown }[];
  on(fn: FakeFn, handler: Handler): void;
  count(fn: FakeFn): number;
  args(fn: FakeFn): unknown[];
  /** AccountApi surface — the account screen consumes these via authedRequest. */
  listSessions(bearer: string, o?: CallOptions): Promise<SessionInfo[]>;
  revokeSession(bearer: string, sid: string, o?: CallOptions): Promise<void>;
}

/** AuthApi double — handlers return data (resolve) or throw/reject (ApiError / network). */
export function mkApi(): FakeApi {
  const handlers: Partial<Record<string, Handler>> = {};
  const calls: FakeApi['calls'] = [];
  const dispatch =
    <T>(fn: FakeFn) =>
    async (...args: unknown[]): Promise<T> => {
      calls.push({ fn, arg: args.length === 1 ? args[0] : args });
      const h = handlers[fn];
      if (!h) throw offline();
      return (await h(...(args as any[]))) as T; // eslint-disable-line @typescript-eslint/no-explicit-any
    };
  return {
    calls,
    on: (fn, h) => {
      handlers[fn] = h;
    },
    count: (fn) => calls.filter((c) => c.fn === fn).length,
    args: (fn) => calls.filter((c) => c.fn === fn).map((c) => c.arg),
    register: dispatch('register'),
    login: dispatch('login'),
    refresh: dispatch('refresh'),
    logout: dispatch('logout'),
    getMe: dispatch('getMe'),
    updateMe: dispatch('updateMe') as (
      bearer: string,
      patch: UpdateUserRequest,
    ) => Promise<PublicUser>,
    listSessions: dispatch('listSessions') as (bearer: string) => Promise<SessionInfo[]>,
    revokeSession: dispatch('revokeSession') as (bearer: string, sid: string) => Promise<void>,
  };
}

/** Controller + persistent backing maps (a "restart" re-reads them through fresh stores). */
export function mkStack(opts?: { readTimeoutMs?: number }) {
  const secM = new Map<string, string>();
  const asM = new Map<string, string>();
  const sec = new MemStore(secM, { keyCheck: true });
  const as = new MemStore(asM);
  const vault = createVault(sec, as, opts);
  const api = mkApi();
  const controller = new AuthController({ vault, api });
  return {
    secM,
    asM,
    sec,
    as,
    vault,
    api,
    controller,
    /** Fresh-process restoration read over the same persistent state. */
    restart: () => createVault(new MemStore(secM, { keyCheck: true }), new MemStore(asM)).read(),
  };
}
export type Stack = ReturnType<typeof mkStack>;

/** Login handler that maps an email prefix to a fixed account. */
export function standardAccounts(api: FakeApi) {
  api.on('login', (body: { email: string }) =>
    body.email.startsWith('a')
      ? loginBody('uA', SID_A, 'secA', 'atA')
      : loginBody('uB', SID_B, 'secB', 'atB'),
  );
  api.on('logout', () => ({}));
}

/* ----------------------------- shared scenario helpers ----------------------------- */

import { deferred, waitFor } from './mem-store';

export const snap = (m: Stack) => m.controller.getSnapshot();
export const GET_ENTRY = `get:${ENTRY_KEY}`;

export async function signInA(m: Stack) {
  standardAccounts(m.api);
  const r = await m.controller.signIn('a@x.test', TEST_PW);
  expect(r.kind).toBe('ok');
  return m.controller.activeEntry!;
}

/**
 * Commit A (permit lands, then rejects) → reconcile suspended at its entry
 * read → B's sign-in supersedes → release. `afterHold` injects failures
 * AFTER the commit's own mutations so they only hit the compensation.
 */
export async function supersedeDuringReconcile(
  m: Stack,
  opts: { failVerifyRead?: boolean; afterHold?: () => void } = {},
) {
  const gate = deferred();
  const n0 = m.sec.ops.filter((o) => o === GET_ENTRY).length;
  m.as.failNext('set', { committed: true }); // permit lands, then rejects
  m.sec.hold('get', ENTRY_KEY, gate.promise);
  if (opts.failVerifyRead) m.sec.failNext('get'); // the released read FAILS → unverifiable
  const a = m.controller.commitCredentials(
    { accessToken: 'A', refreshToken: tok(SID_A, 's'.repeat(32)) },
    user('uA'),
    { gen: m.controller.currentGeneration, prevRev: null },
  );
  await waitFor(() => m.sec.ops.filter((o) => o === GET_ENTRY).length > n0);
  opts.afterHold?.();
  m.api.on('login', () => {
    throw apiFail(401, 'INVALID_CREDENTIALS');
  });
  await m.controller.signIn('b@x.test', TEST_PW); // supersedes during reconcile
  gate.resolve();
  return a;
}

/** Rotation whose permit lands but reports uncertain → durable NEWER pair, memory keeps the OLD rev. */
export async function rotateUncertain(m: Stack) {
  const a = await signInA(m);
  const revOld = a.rev;
  m.as.failNext('set', { committed: true });
  m.sec.failNext('get');
  const c = await m.controller.commitCredentials(
    { accessToken: 'atN', refreshToken: tok(SID_A, 'secN') },
    user('uA'),
    { gen: m.controller.currentGeneration, prevRev: revOld },
  );
  expect(c.kind).toBe('write-uncertain');
  expect(m.controller.activeEntry!.rev).toBe(revOld);
  return { revOld, revNew: JSON.parse(m.secM.get(ENTRY_KEY)!).rev as string };
}

/** Fails snapshot reads AND both denial mechanisms (sequence consumed by one logout/expiry job). */
export function failEverything(m: Stack) {
  m.sec.failNext('get');
  m.as.failNext('get');
  m.as.failNext('del');
  m.as.failNext('get');
  m.sec.failNext('del');
}

/** Throwaway test inputs assembled at runtime — no credential-shaped string literals in the tree. */
export const TEST_PW = ['pw', 'pw', 'pw', 'pw'].join('-');
export const CANARY_PW = ['CANARY', 'PW', '9999'].join('-');
