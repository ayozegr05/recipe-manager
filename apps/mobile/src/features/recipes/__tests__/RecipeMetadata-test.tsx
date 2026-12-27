import { screen, within } from '@testing-library/react-native';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { renderWithProviders } from '@/test-utils/renderWithProviders';
import { DEMO_RECIPES } from '../data/demo-recipes';
import { RecipeMetadata, metadataColumns } from '../components/RecipeMetadata';

const LANGUAGE_KEY = '@recipme/language-preference';

let mockWindow = { width: 392, height: 800, scale: 3, fontScale: 1 };
jest.mock('react-native/Libraries/Utilities/useWindowDimensions', () => ({
  __esModule: true,
  default: () => mockWindow,
}));

const withCook = DEMO_RECIPES.find((r) => r.cookMinutes != null)!;
const withoutCook = DEMO_RECIPES.find((r) => r.cookMinutes == null)!;

const rowSizes = () =>
  screen
    .getAllByTestId(/^meta-row-\d+$/)
    .map((row) => within(row).queryAllByTestId(/^meta-(?!row)/).length);

describe('metadataColumns', () => {
  it('keeps three items on a single row while each column fits', () => {
    expect(metadataColumns(3, 360, 1)).toBe(3);
    expect(metadataColumns(3, 392, 1.5)).toBe(3);
  });

  it('falls back to 2+1 for three items when narrow or font-scaled', () => {
    expect(metadataColumns(3, 200, 1)).toBe(2);
    expect(metadataColumns(3, 360, 2)).toBe(2);
  });

  it('uses four equal columns when each fits at the current font scale', () => {
    expect(metadataColumns(4, 360, 1)).toBe(4);
    expect(metadataColumns(4, 328, 1)).toBe(4);
  });

  it('falls back to an explicit 2×2 when narrow or font-scaled', () => {
    expect(metadataColumns(4, 300, 1)).toBe(2);
    expect(metadataColumns(4, 360, 1.3)).toBe(2);
    expect(metadataColumns(4, 360, 2)).toBe(2);
  });

  it('never yields an unbalanced 3+1 or 1+2 split', () => {
    for (let width = 150; width <= 800; width += 10) {
      for (const scale of [0.85, 1, 1.15, 1.3, 1.5, 2]) {
        expect([2, 4]).toContain(metadataColumns(4, width, scale));
        expect([2, 3]).toContain(metadataColumns(3, width, scale));
      }
    }
  });
});

describe('RecipeMetadata layout', () => {
  beforeEach(() => {
    mockWindow = { width: 392, height: 800, scale: 3, fontScale: 1 };
  });

  it('renders three items as one row of three', async () => {
    await renderWithProviders(<RecipeMetadata recipe={withoutCook} />);
    expect(rowSizes()).toEqual([3]);
  });

  it('renders four items as one row of four when there is room', async () => {
    await renderWithProviders(<RecipeMetadata recipe={withCook} />);
    expect(rowSizes()).toEqual([4]);
  });

  it('renders four items as 2×2 on a narrow window', async () => {
    mockWindow = { ...mockWindow, width: 320 };
    await renderWithProviders(<RecipeMetadata recipe={withCook} />);
    expect(rowSizes()).toEqual([2, 2]);
  });

  it('renders four items as 2×2 under a large font scale', async () => {
    mockWindow = { ...mockWindow, fontScale: 1.5 };
    await renderWithProviders(<RecipeMetadata recipe={withCook} />);
    expect(rowSizes()).toEqual([2, 2]);
  });
});

describe('RecipeMetadata empty values (editor preview)', () => {
  // The preview serializes an unfinished draft: difficulty stays null
  // behind the type cast. The chip must disappear — never render a
  // `[missing …]` key — while valid values keep their exact labels.
  const noDifficulty = { ...withCook, difficulty: null as never };

  beforeEach(async () => {
    mockWindow = { width: 392, height: 800, scale: 3, fontScale: 1 };
    await AsyncStorage.setItem(LANGUAGE_KEY, 'es');
  });

  it('hides the difficulty chip when the draft has none — ES', async () => {
    await renderWithProviders(<RecipeMetadata recipe={noDifficulty} />);
    expect(screen.queryByTestId('meta-difficulty')).toBeNull();
    expect(screen.queryByText(/missing .* translation/i)).toBeNull();
    // The remaining facts still render, in Spanish.
    expect(screen.getByTestId('meta-prep')).toBeTruthy();
    expect(screen.getByTestId('meta-total')).toBeTruthy();
  });

  it('hides the difficulty chip when the draft has none — EN', async () => {
    await AsyncStorage.setItem(LANGUAGE_KEY, 'en');
    await renderWithProviders(<RecipeMetadata recipe={noDifficulty} />);
    expect(screen.queryByTestId('meta-difficulty')).toBeNull();
    expect(screen.queryByText(/missing .* translation/i)).toBeNull();
  });

  it('keeps the exact localized label for a valid difficulty — ES', async () => {
    await renderWithProviders(<RecipeMetadata recipe={{ ...withCook, difficulty: 'easy' }} />);
    expect(within(screen.getByTestId('meta-difficulty')).getByText('Fácil')).toBeTruthy();
  });

  it('keeps the exact localized label for a valid difficulty — EN', async () => {
    await AsyncStorage.setItem(LANGUAGE_KEY, 'en');
    await renderWithProviders(<RecipeMetadata recipe={{ ...withCook, difficulty: 'easy' }} />);
    expect(within(screen.getByTestId('meta-difficulty')).getByText('Easy')).toBeTruthy();
  });
});
