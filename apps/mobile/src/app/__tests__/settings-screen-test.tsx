import AsyncStorage from '@react-native-async-storage/async-storage';
import { fireEvent, screen, waitFor } from '@testing-library/react-native';
import { renderWithProviders } from '@/test-utils/renderWithProviders';
import SettingsScreen from '../(tabs)/settings';

const APPEARANCE_KEY = '@recipme/appearance-preference';
const LANGUAGE_KEY = '@recipme/language-preference';

jest.mock('expo-router', () => ({
  router: { push: jest.fn(), navigate: jest.fn() },
  useLocalSearchParams: () => ({}),
  Link: () => null,
}));

// fetchHealth fires on mount — stub the api module so the badge settles.
jest.mock('@/lib/api', () => ({
  fetchHealth: jest.fn(() => Promise.resolve({ status: 'ok' })),
  FetchTimeoutError: class FetchTimeoutError extends Error {},
}));

describe('SettingsScreen', () => {
  beforeEach(() => AsyncStorage.clear());

  it('renders appearance, language, about and developer sections', async () => {
    await renderWithProviders(<SettingsScreen />);
    expect(screen.getByText('Settings')).toBeTruthy();
    expect(screen.getByText('Appearance')).toBeTruthy();
    expect(screen.getByText('Language')).toBeTruthy();
    expect(screen.getByText('About')).toBeTruthy();
    expect(screen.getByText('Developer')).toBeTruthy();
  });

  it('marks the persisted appearance preference as selected', async () => {
    await AsyncStorage.setItem(APPEARANCE_KEY, 'dark');
    await renderWithProviders(<SettingsScreen />);
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Dark' }).props.accessibilityState?.selected).toBe(
        true,
      ),
    );
  });

  it('tapping an option persists the preference', async () => {
    await renderWithProviders(<SettingsScreen />);
    await fireEvent.press(screen.getByText('Dark'));
    await waitFor(async () => expect(await AsyncStorage.getItem(APPEARANCE_KEY)).toBe('dark'));
    await fireEvent.press(screen.getByText('Español'));
    await waitFor(async () => expect(await AsyncStorage.getItem(LANGUAGE_KEY)).toBe('es'));
  });

  it('language change applies app-wide (labels re-render in Spanish)', async () => {
    await renderWithProviders(<SettingsScreen />);
    await fireEvent.press(screen.getByText('Español'));
    await waitFor(() => expect(screen.getByText('Ajustes')).toBeTruthy());
    expect(screen.getByText('Apariencia')).toBeTruthy();
  });
});
