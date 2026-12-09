import { render, screen } from '@testing-library/react-native';
import { HomeScreen } from '@/features/home/HomeScreen';

const VALID_HEALTH = {
  status: 'ok',
  service: 'recipe-manager-api',
  version: '0.0.0',
  timestamp: new Date().toISOString(),
};

function mockFetch(payload: unknown, ok = true) {
  globalThis.fetch = jest.fn(() =>
    Promise.resolve({ ok, status: ok ? 200 : 500, json: () => Promise.resolve(payload) }),
  ) as unknown as typeof fetch;
}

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
