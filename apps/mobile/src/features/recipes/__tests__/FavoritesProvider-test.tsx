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
});
