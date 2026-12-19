import {
  ApiConfigError,
  ApiError,
  ApiNetworkError,
  ApiTimeoutError,
  assertCredentialBase,
  createApiClient,
  type Transport,
  type TransportInit,
} from '../api-client';
import { createAuthApi } from '@/features/auth/api-auth';
import { loginBody, refreshBody, user } from '@/test-utils/auth-harness';

const HTTPS = 'https://api.recipme.example/v1';

const reply = (status: number, body: unknown, headers: Record<string, string> = {}) => ({
  status,
  headers: { get: (n: string) => headers[n.toLowerCase()] ?? null },
  text: async () => (typeof body === 'string' ? body : JSON.stringify(body)),
});

const mk = (transport: Transport, over: { baseUrl?: string; dev?: boolean } = {}) =>
  createApiClient({ baseUrl: over.baseUrl ?? HTTPS, dev: over.dev ?? false, transport });

const identity = { safeParse: (v: unknown) => ({ success: true as const, data: v }) };

describe('transport policy', () => {
  it('requires HTTPS outside dev builds — no flag relaxes a release', () => {
    expect(assertCredentialBase(HTTPS, { dev: false }).ok).toBe(true);
    expect(assertCredentialBase('http://api.recipme.example/v1', { dev: false }).ok).toBe(false);
    expect(assertCredentialBase('http://192.168.1.20:3000/api/v1', { dev: false }).ok).toBe(false);
    expect(assertCredentialBase(undefined, { dev: true }).ok).toBe(false);
    expect(assertCredentialBase('not a url', { dev: true }).ok).toBe(false);
  });

  it('permits HTTP only for dev builds on loopback / private-LAN hosts', () => {
    for (const host of [
      'localhost',
      '127.0.0.1',
      '10.0.2.2',
      '192.168.1.20',
      '172.16.0.4',
      '172.31.9.9',
    ]) {
      expect(assertCredentialBase(`http://${host}:3000/api/v1`, { dev: true }).ok).toBe(true);
    }
    for (const host of ['8.8.8.8', 'api.recipme.example', '172.32.0.1', '11.0.0.1']) {
      expect(assertCredentialBase(`http://${host}:3000/api/v1`, { dev: true }).ok).toBe(false);
    }
  });

  it('refuses to dispatch when the base violates policy (transport never called)', async () => {
    const transport = jest.fn();
    const c = mk(transport as unknown as Transport, { baseUrl: 'http://api.recipme.example/v1' });
    await expect(c.send({ method: 'POST', path: '/auth/login', body: {} })).rejects.toBeInstanceOf(
      ApiConfigError,
    );
    expect(transport).not.toHaveBeenCalled();
  });

  it('rejects scheme-relative / foreign-origin paths before dispatch', async () => {
    const transport = jest.fn();
    const c = mk(transport as unknown as Transport);
    await expect(c.send({ method: 'GET', path: '//evil.example/x' })).rejects.toBeInstanceOf(
      ApiConfigError,
    );
    await expect(c.send({ method: 'GET', path: 'no-slash' })).rejects.toBeInstanceOf(
      ApiConfigError,
    );
    expect(transport).not.toHaveBeenCalled();
  });

  it('every credential request passes redirect:"error" and exact-origin URLs', async () => {
    const seen: { url: string; init: TransportInit }[] = [];
    const c = mk(async (url, init) => {
      seen.push({ url, init });
      return reply(200, {});
    });
    await c.send({ method: 'POST', path: '/auth/login', body: { a: 1 }, schema: identity });
    expect(seen[0]!.url).toBe(`${HTTPS}/auth/login`);
    expect(seen[0]!.init.redirect).toBe('error');
    expect(seen[0]!.init.headers.Authorization).toBeUndefined();
  });

  it('a transport that refuses redirects surfaces as a network failure — nothing retransmitted', async () => {
    let calls = 0;
    const c = mk(async (_u, init) => {
      calls++;
      if (init.redirect === 'error') throw new TypeError('redirect rejected');
      return reply(200, {});
    });
    await expect(c.send({ method: 'POST', path: '/auth/login', body: {} })).rejects.toBeInstanceOf(
      ApiNetworkError,
    );
    expect(calls).toBe(1);
  });
});

describe('status-first parsing + strict envelopes', () => {
  it('2xx applies the success schema; failure → INVALID_RESPONSE with status kept', async () => {
    const strict = { safeParse: () => ({ success: false as const }) };
    const c = mk(async () => reply(200, { x: 1 }));
    await expect(c.send({ method: 'GET', path: '/x', schema: strict })).rejects.toMatchObject({
      status: 200,
      code: 'INVALID_RESPONSE',
    });
    const c2 = mk(async () => reply(200, '<html>'));
    await expect(c2.send({ method: 'GET', path: '/x', schema: identity })).rejects.toMatchObject({
      code: 'INVALID_RESPONSE',
    });
  });

  it('non-2xx preserves status and the COMPLETE envelope code; success schema untouched', async () => {
    const schema = { safeParse: jest.fn() };
    const c = mk(async () =>
      reply(401, { error: { code: 'INVALID_CREDENTIALS', message: 'm', details: {} } }),
    );
    await expect(c.send({ method: 'POST', path: '/auth/login', schema })).rejects.toMatchObject({
      status: 401,
      code: 'INVALID_CREDENTIALS',
    });
    expect(schema.safeParse).not.toHaveBeenCalled();
  });

  it('truncated / HTML / non-object envelopes are UNPARSEABLE_ERROR — never a definitive code', async () => {
    for (const body of [
      { error: { code: 'INVALID_CREDENTIALS' } },
      { error: { code: 'INVALID_CREDENTIALS', message: 'm' } },
      { error: { code: 1, message: 'm', details: {} } },
      { error: 'x' },
      '<html>502</html>',
      '',
    ]) {
      const c = mk(async () => reply(401, body));
      await expect(c.send({ method: 'POST', path: '/auth/refresh' })).rejects.toMatchObject({
        status: 401,
        code: 'UNPARSEABLE_ERROR',
      });
    }
  });

  it('parses Retry-After on 429', async () => {
    const c = mk(async () =>
      reply(
        429,
        { error: { code: 'RATE_LIMITED', message: 'm', details: {} } },
        { 'retry-after': '17' },
      ),
    );
    await expect(c.send({ method: 'POST', path: '/auth/login' })).rejects.toMatchObject({
      status: 429,
      retryAfterSec: 17,
    });
  });

  it('error objects never carry response content', async () => {
    const secret = 'SUPER-SECRET-BODY-CANARY';
    const c = mk(async () => reply(500, `<html>${secret}</html>`));
    const err = (await c.send({ method: 'GET', path: '/x' }).catch((e: unknown) => e)) as ApiError;
    expect(String(err.message)).not.toContain(secret);
    expect(JSON.stringify(err)).not.toContain(secret);
  });
});

describe('deadlines, cancellation, cleanup', () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  it('one absolute deadline covers dispatch AND body read; timers cleaned', async () => {
    const c = mk(async () => ({
      ...reply(200, {}),
      text: () => new Promise<string>(() => {}), // body never arrives
    }));
    const p = c.send({ method: 'GET', path: '/x', deadlineMs: 500 });
    const assertion = expect(p).rejects.toBeInstanceOf(ApiTimeoutError);
    await jest.advanceTimersByTimeAsync(501);
    await assertion;
    expect(jest.getTimerCount()).toBe(0);
  });

  it('timeout aborts the underlying request signal', async () => {
    let signal: AbortSignal | undefined;
    const c = mk((_u, init) => {
      signal = init.signal;
      return new Promise(() => {});
    });
    const p = c.send({ method: 'GET', path: '/x', deadlineMs: 100 });
    const assertion = expect(p).rejects.toBeInstanceOf(ApiTimeoutError);
    await jest.advanceTimersByTimeAsync(101);
    await assertion;
    expect(signal!.aborted).toBe(true);
  });

  it('pre-aborted signals reject before the transport is invoked', async () => {
    const transport = jest.fn();
    const c = mk(transport as unknown as Transport);
    const ac = new AbortController();
    ac.abort();
    await expect(c.send({ method: 'GET', path: '/x', signal: ac.signal })).rejects.toMatchObject({
      name: 'AbortError',
    });
    expect(transport).not.toHaveBeenCalled();
  });

  it('caller abort mid-flight → AbortError (not timeout); listener + timer removed', async () => {
    const ac = new AbortController();
    const removeSpy = jest.spyOn(ac.signal, 'removeEventListener');
    const c = mk(
      (_u, init) =>
        new Promise((_res, rej) =>
          init.signal.addEventListener('abort', () => rej(new Error('x'))),
        ),
    );
    const p = c.send({ method: 'GET', path: '/x', signal: ac.signal });
    ac.abort();
    await expect(p).rejects.toMatchObject({ name: 'AbortError' });
    expect(removeSpy).toHaveBeenCalledWith('abort', expect.any(Function));
    expect(jest.getTimerCount()).toBe(0);
  });
});

describe('auth API surface', () => {
  const calls: { url: string; init: TransportInit }[] = [];
  const client = (handler: (url: string) => ReturnType<typeof reply>) =>
    mk(async (url, init) => {
      calls.push({ url, init });
      return handler(url);
    });
  beforeEach(() => (calls.length = 0));

  it('the four auth POSTs carry no bearer; getMe is authenticated and unwraps {user}', async () => {
    const api = createAuthApi(
      client((url) => {
        if (url.endsWith('/auth/login') || url.endsWith('/auth/register'))
          return reply(200, loginBody('uA', 'a'.repeat(24), 'sec', 'at'));
        if (url.endsWith('/auth/refresh'))
          return reply(200, refreshBody('a'.repeat(24), 'sec2', 'at2'));
        if (url.endsWith('/auth/logout')) return reply(200, { status: 'ok' });
        return reply(200, { user: user('uA') });
      }),
    );
    await api.login({ email: 'a@x.test', password: 'p'.repeat(10) });
    await api.register({ email: 'a@x.test', password: 'p'.repeat(10), displayName: 'A' });
    await api.refresh('a'.repeat(24) + '.' + 'x'.repeat(16));
    await api.logout('a'.repeat(24) + '.' + 'x'.repeat(16));
    expect(calls.map((c) => c.init.headers.Authorization)).toEqual([
      undefined,
      undefined,
      undefined,
      undefined,
    ]);
    const me = await api.getMe('bearer-token');
    expect(me.id).toBe('uA');
    expect(calls[4]!.init.headers.Authorization).toBe('Bearer bearer-token');
    expect(calls[4]!.url).toBe(`${HTTPS}/users/me`);
  });

  it('getMe rejects a malformed wrapper as INVALID_RESPONSE', async () => {
    const api = createAuthApi(client(() => reply(200, { id: 'flat-not-wrapped' })));
    await expect(api.getMe('t')).rejects.toMatchObject({ code: 'INVALID_RESPONSE' });
  });
});
