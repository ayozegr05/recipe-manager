import { fireEvent, screen } from '@testing-library/react-native';
import { Linking } from 'react-native';
import { renderWithProviders } from '@/test-utils/renderWithProviders';
import CreditsScreen from '../credits';

describe('CreditsScreen', () => {
  it('renders both groups with names, authors and license links', async () => {
    await renderWithProviders(<CreditsScreen />);
    expect(screen.getByText('Recipe photos')).toBeTruthy();
    expect(screen.getByText('Ingredient photos')).toBeTruthy();
    // Recipe rows use their demo title; ingredient rows the localized label.
    expect(screen.getByText('Paella valenciana')).toBeTruthy();
    expect(screen.getByText('Tomato')).toBeTruthy();
    // Every entry renders an author line and a license link.
    expect(screen.getAllByText(/^Photo by /).length).toBeGreaterThanOrEqual(50);
    expect(screen.getAllByText(/^CC /).length).toBeGreaterThanOrEqual(40);
  });

  it('opens the source page when its link is pressed', async () => {
    const openURL = jest.spyOn(Linking, 'openURL').mockImplementation(() => Promise.resolve());
    await renderWithProviders(<CreditsScreen />);
    fireEvent.press(screen.getAllByRole('link')[0]);
    expect(openURL).toHaveBeenCalledWith(expect.stringMatching(/^https?:\/\//));
  });
});
