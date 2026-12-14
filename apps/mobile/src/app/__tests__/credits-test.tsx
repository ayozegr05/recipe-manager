import { act, fireEvent, screen } from '@testing-library/react-native';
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

  it('keeps collapsed entries free of repeated modification notices', async () => {
    await renderWithProviders(<CreditsScreen />);
    // The modification notice lives in the expandable details — collapsed
    // rows show only name, author and the Source · License · Details row.
    expect(screen.queryByText('Cropped and resized')).toBeNull();
    expect(screen.queryByText('Resized')).toBeNull();
    expect(screen.queryByText('Unmodified')).toBeNull();
  });

  it('opens the source page when its link is pressed', async () => {
    const openURL = jest.spyOn(Linking, 'openURL').mockImplementation(() => Promise.resolve());
    await renderWithProviders(<CreditsScreen />);
    await act(async () => {});
    fireEvent.press(screen.getAllByRole('link')[0]);
    expect(openURL).toHaveBeenCalledWith(expect.stringMatching(/^https?:\/\//));
  });

  it('handles link opening failures without crashing', async () => {
    jest
      .spyOn(Linking, 'openURL')
      .mockImplementation(() => Promise.reject(new Error('no handler')));
    await renderWithProviders(<CreditsScreen />);
    await act(async () => {});
    fireEvent.press(screen.getAllByRole('link')[0]);
    // The screen keeps rendering; the rejection is caught.
    expect(screen.getByText('Recipe photos')).toBeTruthy();
  });

  // Keep last: the press triggers a deferred state flush that can disturb
  // subsequent renders in this suite's shared act queue.
  it('reveals the original work title and processing detail on demand', async () => {
    await renderWithProviders(<CreditsScreen />);
    expect(screen.queryByText(/^Original work:/)).toBeNull();
    fireEvent.press(screen.getAllByText('Details')[0]);
    await act(async () => {});
    expect(screen.getByText(/^Original work: File:/)).toBeTruthy();
    expect(screen.getByText('Resized')).toBeTruthy();
    expect(screen.getByText(/^Resized to 960 px width/)).toBeTruthy();
  });
});
