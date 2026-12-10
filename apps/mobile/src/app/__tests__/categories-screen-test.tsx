import { fireEvent, screen } from '@testing-library/react-native';
import { renderWithProviders } from '@/test-utils/renderWithProviders';
import CategoriesScreen from '../(tabs)/categories';

const mockNavigate = jest.fn();
jest.mock('expo-router', () => ({
  router: {
    navigate: (...args: unknown[]) => mockNavigate(...args),
    push: jest.fn(),
  },
  useLocalSearchParams: () => ({}),
}));

describe('CategoriesScreen', () => {
  beforeEach(() => mockNavigate.mockClear());

  it('lists every category with its recipe count', async () => {
    await renderWithProviders(<CategoriesScreen />);
    expect(screen.getByText('Mains')).toBeTruthy();
    expect(screen.getByText('Tapas & dips')).toBeTruthy();
    expect(screen.getByText('Soups & salads')).toBeTruthy();
    expect(screen.getByText('Desserts')).toBeTruthy();
    // Counts reflect the demo dataset (3/3/2/2).
    expect(screen.getAllByText('3 recipes')).toHaveLength(2);
    expect(screen.getAllByText('2 recipes')).toHaveLength(2);
  });

  it('navigates to the collection index URL with the category param', async () => {
    await renderWithProviders(<CategoriesScreen />);
    await fireEvent.press(screen.getByRole('button', { name: 'Desserts' }));
    // "/" is the only URL matching the (tabs) index screen — verified
    // against expo-router's getStateFromPath (group-qualified
    // "/(tabs)/index" resolved to the unmatched "/index").
    expect(mockNavigate).toHaveBeenCalledWith('/?category=desserts');
  });

  it('passes stable category ids, not translated labels', async () => {
    await renderWithProviders(<CategoriesScreen />);
    await fireEvent.press(screen.getByRole('button', { name: 'Soups & salads' }));
    expect(mockNavigate).toHaveBeenCalledWith('/?category=soups-salads');
  });
});
