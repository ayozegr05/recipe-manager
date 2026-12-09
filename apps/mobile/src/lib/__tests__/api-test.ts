import { fetchHealth } from '@/lib/api';

const VALID_HEALTH = {
  status: 'ok',
  service: 'recipe-manager-api',
  version: '0.0.0',
  timestamp: new Date().toISOString(),
};

const ENV_KEY = 'EXPO_PUBLIC_API_BASE_URL';
const originalFetch = globalThis.fetch;
const originalEnv = process.env[ENV_KEY];

function mockFetch(fn: jest.Mock) {
  globalThis.fetch = fn as unknown as typeof fetch;
}

// Restore the global fetch AND the env var — these are process-level
// globals that would otherwise leak into other test files.
afterEach(() => {
  globalThis.fetch = originalFetch;
  if (originalEnv === undefined) {
    delete process.env[ENV_KEY];
  } else {
    process.env[ENV_KEY] = originalEnv;
  }
});

describe('fetchHealth', () => {
  it('returns the validated health payload', async () => {
    process.env[ENV_KEY] = 'http://192.168.1.20:3000/api/v1';
    mockFetch(
      jest.fn(() =>
        Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(VALID_HEALTH) }),
      ),
    );

    await expect(fetchHealth()).resolves.toEqual(VALID_HEALTH);
  });

  it('throws a clear config error when the base URL env var is missing', async () => {
    delete process.env[ENV_KEY];
    await expect(fetchHealth()).rejects.toThrow('EXPO_PUBLIC_API_BASE_URL is not set');
  });

  it('throws a clear config error when the URL is malformed', async () => {
    process.env[ENV_KEY] = 'not a url';
    await expect(fetchHealth()).rejects.toThrow('not a valid URL');
  });

  it('rejects non-http(s) protocols', async () => {
    process.env[ENV_KEY] = 'ftp://example.com/api';
    await expect(fetchHealth()).rejects.toThrow('must use http(s)');
  });

  it('rejects on network failure', async () => {
    process.env[ENV_KEY] = 'http://192.168.1.20:3000/api/v1';
    mockFetch(jest.fn(() => Promise.reject(new Error('Network request failed'))));

    await expect(fetchHealth()).rejects.toThrow('Network request failed');
  });

  it('rejects on non-2xx responses', async () => {
    process.env[ENV_KEY] = 'http://192.168.1.20:3000/api/v1';
    mockFetch(
      jest.fn(() => Promise.resolve({ ok: false, status: 500, json: () => Promise.resolve({}) })),
    );

    await expect(fetchHealth()).rejects.toThrow('status 500');
  });

  it('aborts the request when the timeout fires', async () => {
    process.env[ENV_KEY] = 'http://192.168.1.20:3000/api/v1';
    // fetch that never resolves on its own — only rejects when aborted.
    mockFetch(
      jest.fn((_input: unknown, init?: { signal?: AbortSignal }) =>
        Promise.resolve({
          ok: true,
          status: 200,
          json: () =>
            new Promise((_resolve, reject) => {
              init?.signal?.addEventListener('abort', () =>
                reject(new DOMException('The operation was aborted', 'AbortError')),
              );
            }),
        }),
      ),
    );

    await expect(fetchHealth({ timeoutMs: 10 })).rejects.toThrow('aborted');
  });

  it('aborts when the caller signal fires', async () => {
    process.env[ENV_KEY] = 'http://192.168.1.20:3000/api/v1';
    const caller = new AbortController();
    mockFetch(
      jest.fn(
        (_input: unknown, init?: { signal?: AbortSignal }) =>
          new Promise((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () =>
              reject(new DOMException('The operation was aborted', 'AbortError')),
            );
          }),
      ),
    );

    const pending = fetchHealth({ signal: caller.signal, timeoutMs: 60_000 });
    caller.abort();
    await expect(pending).rejects.toThrow('aborted');
  });

  it('short-circuits when the caller signal is already aborted', async () => {
    // Regression: an already-aborted signal never fires 'abort', so the
    // request must be cancelled before reaching fetch — not left to the
    // timeout.
    process.env[ENV_KEY] = 'http://192.168.1.20:3000/api/v1';
    const caller = new AbortController();
    caller.abort();
    const fetchMock = jest.fn((_input: unknown, init?: { signal?: AbortSignal }) => {
      expect(init?.signal?.aborted).toBe(true);
      return Promise.reject(new DOMException('The operation was aborted', 'AbortError'));
    });
    mockFetch(fetchMock);

    await expect(fetchHealth({ signal: caller.signal, timeoutMs: 60_000 })).rejects.toThrow(
      'aborted',
    );
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
