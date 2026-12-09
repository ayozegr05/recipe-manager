import { render, screen } from '@testing-library/react-native';
import { HomeScreen } from '@/features/home/HomeScreen';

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
    await render(<HomeScreen />);
    expect(await screen.findByText('API: connected')).toBeTruthy();
  });

  it('shows unreachable when the API fails', async () => {
    mockFetch({}, false);
    await render(<HomeScreen />);
    expect(await screen.findByText('API: unreachable')).toBeTruthy();
  });

  it('shows unreachable when the payload violates the shared contract', async () => {
    mockFetch({ unexpected: 'shape' });
    await render(<HomeScreen />);
    expect(await screen.findByText('API: unreachable')).toBeTruthy();
  });
});
