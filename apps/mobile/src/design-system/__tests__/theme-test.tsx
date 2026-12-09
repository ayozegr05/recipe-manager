import AsyncStorage from '@react-native-async-storage/async-storage';
import { render, screen, waitFor, act } from '@testing-library/react-native';
import { Text } from 'react-native';
import { ThemeProvider, useTheme } from '@/design-system/theme/ThemeProvider';

const KEY = '@recipme/appearance-preference';

function Probe() {
  const { preference, mode, isReady } = useTheme();
  return <Text testID="probe">{isReady ? `${preference}/${mode}` : 'loading'}</Text>;
}

beforeEach(async () => {
  await AsyncStorage.clear();
});

describe('ThemeProvider', () => {
  it('defaults to the system appearance when nothing is stored', async () => {
    render(
      <ThemeProvider>
        <Probe />
      </ThemeProvider>,
    );
    await waitFor(() => expect(screen.getByTestId('probe')).toHaveTextContent('system/light'));
  });

  it('restores a persisted preference', async () => {
    await AsyncStorage.setItem(KEY, 'dark');
    render(
      <ThemeProvider>
        <Probe />
      </ThemeProvider>,
    );
    await waitFor(() => expect(screen.getByTestId('probe')).toHaveTextContent('dark/dark'));
  });

  it('falls back to system on a corrupt stored value', async () => {
    await AsyncStorage.setItem(KEY, 'neon-cyberpunk');
    render(
      <ThemeProvider>
        <Probe />
      </ThemeProvider>,
    );
    await waitFor(() => expect(screen.getByTestId('probe')).toHaveTextContent('system/light'));
  });

  it('persists setPreference changes', async () => {
    function Setter() {
      const { setPreference } = useTheme();
      return <Text testID="set" onPress={() => setPreference('light')} />;
    }
    render(
      <ThemeProvider>
        <Probe />
        <Setter />
      </ThemeProvider>,
    );
    await waitFor(() => expect(screen.getByTestId('probe')).toHaveTextContent('system/light'));
    await act(async () => screen.getByTestId('set').props.onPress());
    await waitFor(() => expect(screen.getByTestId('probe')).toHaveTextContent('light/light'));
    expect(await AsyncStorage.getItem(KEY)).toBe('light');
  });

  it('recovers when storage rejects (resilient startup)', async () => {
    const spy = jest.spyOn(AsyncStorage, 'getItem').mockRejectedValueOnce(new Error('disk gone'));
    render(
      <ThemeProvider>
        <Probe />
      </ThemeProvider>,
    );
    await waitFor(() => expect(screen.getByTestId('probe')).toHaveTextContent('system/light'));
    spy.mockRestore();
  });
});
