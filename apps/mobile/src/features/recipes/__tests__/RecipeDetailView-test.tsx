import { screen } from '@testing-library/react-native';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { renderWithProviders } from '@/test-utils/renderWithProviders';
import { DEMO_RECIPES } from '../data/demo-recipes';
import { RecipeDetailView } from '../components/RecipeDetailView';

const LANGUAGE_KEY = '@recipme/language-preference';

const base = DEMO_RECIPES.find((r) => r.categoryId === 'mains')!;

// The editor preview serializes an unfinished draft: categoryId stays
// null behind the type cast. The badge must disappear — never render a
// `[missing …]` key — while valid categories keep their exact labels.
const noCategory = { ...base, categoryId: null as never };

describe('RecipeDetailView category badge', () => {
  it('hides the badge when the draft has no category — ES', async () => {
    await AsyncStorage.setItem(LANGUAGE_KEY, 'es');
    await renderWithProviders(<RecipeDetailView recipe={noCategory} locale="es" />);
    expect(screen.queryByText(/missing .* translation/i)).toBeNull();
    // Nothing renders the raw empty key either; the title still does.
    expect(screen.getByTestId('detail-title')).toBeTruthy();
  });

  it('hides the badge when the draft has no category — EN', async () => {
    await AsyncStorage.setItem(LANGUAGE_KEY, 'en');
    await renderWithProviders(<RecipeDetailView recipe={noCategory} locale="en" />);
    expect(screen.queryByText(/missing .* translation/i)).toBeNull();
  });

  it('keeps the exact localized badge for a valid category — ES', async () => {
    await AsyncStorage.setItem(LANGUAGE_KEY, 'es');
    await renderWithProviders(<RecipeDetailView recipe={base} locale="es" />);
    expect(screen.getByText('Principales')).toBeTruthy();
  });

  it('keeps the exact localized badge for a valid category — EN', async () => {
    await AsyncStorage.setItem(LANGUAGE_KEY, 'en');
    await renderWithProviders(<RecipeDetailView recipe={base} locale="en" />);
    expect(screen.getByText('Mains')).toBeTruthy();
  });
});
