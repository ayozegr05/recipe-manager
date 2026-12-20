import type { SessionInfo } from '@recipe-manager/shared';
import type { ApiClient, SendRequest } from '@/lib/api-client';
import { createAccountApi } from '../api-account';
import { user } from '@/test-utils/auth-harness';

/**
 * AccountApi wrappers — method/path/bearer wiring plus response-schema
 * validation (a malformed 2xx body must fail, never silently pass through).
 */

type Recorded = SendRequest<unknown>;

const mkClient = (payload: unknown, capture?: Recorded[]): ApiClient => ({
  send: jest.fn(async (req: SendRequest<unknown>) => {
    capture?.push(req);
    const parsed = req.schema?.safeParse(payload) as
      { success: boolean; data?: unknown } | undefined;
    if (parsed && !parsed.success) throw new Error('INVALID_RESPONSE');
    return (parsed?.data ?? payload) as never;
  }),
});

const SESSION: SessionInfo = {
  id: 'f'.repeat(24),
  deviceInfo: 'Pixel 8',
  createdAt: '2027-01-01T00:00:00.000Z',
  rotatedAt: '2027-01-02T00:00:00.000Z',
  expiresAt: '2027-02-01T00:00:00.000Z',
  current: true,
};

describe('createAccountApi', () => {
  it('getMe → GET /users/me with bearer, returns the validated user', async () => {
    const calls: Recorded[] = [];
    const api = createAccountApi(mkClient({ user: user('uA') }, calls));
    const u = await api.getMe('bearer-token');
    expect(u.id).toBe('uA');
    expect(calls[0]).toMatchObject({ method: 'GET', path: '/users/me', bearer: 'bearer-token' });
  });

  it('updateMe → PATCH /users/me with the patch body', async () => {
    const calls: Recorded[] = [];
    const api = createAccountApi(mkClient({ user: user('uA') }, calls));
    await api.updateMe('bt', { displayName: 'New Name' });
    expect(calls[0]).toMatchObject({
      method: 'PATCH',
      path: '/users/me',
      body: { displayName: 'New Name' },
      bearer: 'bt',
    });
  });

  it('listSessions → GET /auth/sessions, returns the validated list', async () => {
    const api = createAccountApi(mkClient({ sessions: [SESSION] }));
    const list = await api.listSessions('bt');
    expect(list).toEqual([SESSION]);
  });

  it('revokeSession → DELETE /auth/sessions/:sid — path-embedded sid, no body', async () => {
    const calls: Recorded[] = [];
    const api = createAccountApi(mkClient({ status: 'revoked' }, calls));
    await api.revokeSession('bt', SESSION.id);
    expect(calls[0]).toMatchObject({
      method: 'DELETE',
      path: `/auth/sessions/${SESSION.id}`,
      bearer: 'bt',
    });
    expect(calls[0]!.body).toBeUndefined();
  });

  it('a malformed getMe body fails schema validation — never passes silently', async () => {
    const api = createAccountApi(mkClient({ user: { id: 42 } }));
    await expect(api.getMe('bt')).rejects.toThrow('INVALID_RESPONSE');
  });

  it('a malformed sessions list fails schema validation', async () => {
    const api = createAccountApi(mkClient({ sessions: [{ id: 'not-hex' }] }));
    await expect(api.listSessions('bt')).rejects.toThrow('INVALID_RESPONSE');
  });

  it('caller options (signal) are forwarded to the transport', async () => {
    const calls: Recorded[] = [];
    const api = createAccountApi(mkClient({ user: user('uA') }, calls));
    const ac = new AbortController();
    await api.getMe('bt', { signal: ac.signal });
    expect(calls[0]!.signal).toBe(ac.signal);
  });
});
