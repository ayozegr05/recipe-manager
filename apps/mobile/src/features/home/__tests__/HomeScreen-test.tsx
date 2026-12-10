import { screen } from '@testing-library/react-native';
import { HomeScreen } from '@/features/home/HomeScreen';
import { FetchTimeoutError } from '@/lib/api';
import { renderWithProviders } from '@/test-utils/renderWithProviders';

const VALID_HEALTH = {
  status: 'ok',
  service: 'recipe-manager-api',
  version: '0.0.0',
  timestamp: new Date().toISOString(),
};

const ENV_KEY = 'EXPO_PUBLIC_API_BASE_URL';
const originalFetch = globalThis.fetch;
const originalEnv = process.env[ENV_KEY];

function mockFetch(payload: unknown, ok = true) {
  globalThis.fetch = jest.fn(() =>
    Promise.resolve({ ok, status: ok ? 200 : 500, json: () => Promise.resolve(payload) }),
  ) as unknown as typeof fetch;
}

// fetchHealth needs a valid EXPO_PUBLIC_API_BASE_URL and restores globals.
beforeEach(() => {
  process.env[ENV_KEY] = 'http://192.168.1.20:3000/api/v1';
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  if (originalEnv === undefined) {
    delete process.env[ENV_KEY];
  } else {
    process.env[ENV_KEY] = originalEnv;
  }
});

describe('HomeScreen', () => {
  it('shows connected when the API returns a valid health payload', async () => {
    mockFetch(VALID_HEALTH);
    await renderWithProviders(<HomeScreen />);
    expect(await screen.findByText('API: connected')).toBeTruthy();
  });

  it('shows unreachable when the API fails', async () => {
    mockFetch({}, false);
    await renderWithProviders(<HomeScreen />);
    expect(await screen.findByText('API: unreachable')).toBeTruthy();
  });

  it('shows unreachable when the payload violates the shared contract', async () => {
    mockFetch({ unexpected: 'shape' });
    await renderWithProviders(<HomeScreen />);
    expect(await screen.findByText('API: unreachable')).toBeTruthy();
  });

  it('shows unreachable on request timeout — not stuck loading', async () => {
    // Regression: a timeout surfaces as FetchTimeoutError (not AbortError),
    // and the screen must treat it as a real failure — only lifecycle
    // aborts (unmount) are silently ignored.
    globalThis.fetch = jest.fn(() =>
      Promise.reject(new FetchTimeoutError(10_000)),
    ) as unknown as typeof fetch;
    await renderWithProviders(<HomeScreen />);
    expect(await screen.findByText('API: unreachable')).toBeTruthy();
    expect(screen.queryByText('API: connecting')).toBeNull();
  });

  it('aborts the in-flight health request on unmount', async () => {
    let capturedSignal: AbortSignal | undefined;
    globalThis.fetch = jest.fn((_input: unknown, init?: { signal?: AbortSignal }) => {
      capturedSignal = init?.signal;
      // Pending until aborted — then rejects so fetchHealth cleans its timer.
      return new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () =>
          reject(new DOMException('The operation was aborted', 'AbortError')),
        );
      });
    }) as unknown as typeof fetch;

    const { unmount } = await renderWithProviders(<HomeScreen />);
    expect(capturedSignal?.aborted).toBe(false);
    await unmount();
    expect(capturedSignal?.aborted).toBe(true);
  });
});
