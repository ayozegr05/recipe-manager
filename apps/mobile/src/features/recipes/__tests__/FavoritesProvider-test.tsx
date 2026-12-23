import AsyncStorage from '@react-native-async-storage/async-storage';
import { fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import { Text, View } from 'react-native';
import { FavoritesProvider, useFavorites } from '../lib/FavoritesProvider';

const FAVORITES_KEY = '@recipme/demo-favorites';

function Probe() {
  const { isReady, isFavorite, toggleFavorite } = useFavorites();
  return (
    <View>
      <Text testID="ready">{String(isReady)}</Text>
      <Text testID="a">{String(isFavorite('a'))}</Text>
      <Text testID="b">{String(isFavorite('b'))}</Text>
      <Text testID="toggle" onPress={() => toggleFavorite('a')}>
        toggle
      </Text>
      <Text testID="toggle-b" onPress={() => toggleFavorite('b')}>
        toggle-b
      </Text>
    </View>
  );
}

describe('FavoritesProvider', () => {
  beforeEach(() => AsyncStorage.clear());

  it('starts empty, becomes ready, and persists toggles', async () => {
    await render(
      <FavoritesProvider>
        <Probe />
      </FavoritesProvider>,
    );

    await waitFor(() => expect(screen.getByTestId('ready').props.children).toBe('true'));
    expect(screen.getByTestId('a').props.children).toBe('false');

    await fireEvent.press(screen.getByTestId('toggle'));

    await waitFor(() => expect(screen.getByTestId('a').props.children).toBe('true'));
    const stored = await AsyncStorage.getItem(FAVORITES_KEY);
    expect(JSON.parse(stored!)).toEqual(['a']);
  });

  it('loads previously persisted ids on mount', async () => {
    await AsyncStorage.setItem(FAVORITES_KEY, JSON.stringify(['b']));
    await render(
      <FavoritesProvider>
        <Probe />
      </FavoritesProvider>,
    );
    await waitFor(() => expect(screen.getByTestId('ready').props.children).toBe('true'));
    expect(screen.getByTestId('b').props.children).toBe('true');
    expect(screen.getByTestId('a').props.children).toBe('false');
  });

  it('shares one source of truth between two consumers', async () => {
    await render(
      <FavoritesProvider>
        <Probe />
        <Probe />
      </FavoritesProvider>,
    );
    await waitFor(() => expect(screen.getAllByTestId('ready')[0].props.children).toBe('true'));
    await fireEvent.press(screen.getAllByTestId('toggle')[0]);
    await waitFor(() => {
      for (const node of screen.getAllByTestId('a')) {
        expect(node.props.children).toBe('true');
      }
    });
  });

  it('survives malformed persisted JSON', async () => {
    await AsyncStorage.setItem(FAVORITES_KEY, 'not-json{');
    await render(
      <FavoritesProvider>
        <Probe />
      </FavoritesProvider>,
    );
    await waitFor(() => expect(screen.getByTestId('ready').props.children).toBe('true'));
    expect(screen.getByTestId('a').props.children).toBe('false');
  });

  it('does not overwrite stored favorites before hydration completes', async () => {
    // getItem stays pending — the initial empty state must not be written.
    let resolveGet!: (v: string | null) => void;
    const pending = new Promise<string | null>((res) => {
      resolveGet = res;
    });
    // The AsyncStorage mock is already a jest.fn — mockImplementationOnce
    // reverts automatically (spyOn+mockRestore would strip the impl for
    // later tests).
    (AsyncStorage.getItem as jest.Mock).mockImplementationOnce(() => pending);
    await AsyncStorage.setItem(FAVORITES_KEY, JSON.stringify(['b']));
    (AsyncStorage.setItem as jest.Mock).mockClear();

    await render(
      <FavoritesProvider>
        <Probe />
      </FavoritesProvider>,
    );
    // Hydration still pending: no writes may have happened yet.
    expect(AsyncStorage.setItem).not.toHaveBeenCalled();

    resolveGet(JSON.stringify(['b']));
    await waitFor(() => expect(screen.getByTestId('ready').props.children).toBe('true'));
    expect(screen.getByTestId('b').props.children).toBe('true');
  });

  it('keeps the final state after several consecutive toggles', async () => {
    await render(
      <FavoritesProvider>
        <Probe />
      </FavoritesProvider>,
    );
    await waitFor(() => expect(screen.getByTestId('ready').props.children).toBe('true'));

    await fireEvent.press(screen.getByTestId('toggle')); // a on
    await fireEvent.press(screen.getByTestId('toggle-b')); // b on
    await fireEvent.press(screen.getByTestId('toggle')); // a off

    expect(screen.getByTestId('a').props.children).toBe('false');
    expect(screen.getByTestId('b').props.children).toBe('true');
    await waitFor(async () => {
      const stored = await AsyncStorage.getItem(FAVORITES_KEY);
      expect(JSON.parse(stored!)).toEqual(['b']);
    });
  });

  it('a rapid double toggle of one recipe ends unfavorited and persisted', async () => {
    await render(
      <FavoritesProvider>
        <Probe />
      </FavoritesProvider>,
    );
    await waitFor(() => expect(screen.getByTestId('ready').props.children).toBe('true'));

    await fireEvent.press(screen.getByTestId('toggle'));
    await fireEvent.press(screen.getByTestId('toggle'));

    expect(screen.getByTestId('a').props.children).toBe('false');
    await waitFor(async () => {
      expect(JSON.parse((await AsyncStorage.getItem(FAVORITES_KEY))!)).toEqual([]);
    });
  });

  it('a failed storage write does NOT apply the toggle — state is a view of durable state', async () => {
    await render(
      <FavoritesProvider>
        <Probe />
      </FavoritesProvider>,
    );
    await waitFor(() => expect(screen.getByTestId('ready').props.children).toBe('true'));

    // Reject only this write — auto-reverts for any later call.
    (AsyncStorage.setItem as jest.Mock).mockImplementationOnce(() =>
      Promise.reject(new Error('disk full')),
    );
    await fireEvent.press(screen.getByTestId('toggle'));
    // Fail-closed (4D.4, §7.3): the mutation never became durable, so
    // the in-memory set — a VIEW of durable state, never its writer —
    // must not show it. An optimistic application would be invisible
    // to releaseFavorite's fresh read inside the lock and could be
    // silently lost (P2-01/P2-02).
    await new Promise((r) => setTimeout(r, 50));
    expect(screen.getByTestId('a').props.children).toBe('false');
    expect(await AsyncStorage.getItem(FAVORITES_KEY)).toBeNull();
  });
});
