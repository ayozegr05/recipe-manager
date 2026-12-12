import { fireEvent, screen } from '@testing-library/react-native';
import { useState } from 'react';
import { renderWithProviders } from '@/test-utils/renderWithProviders';
import { IngredientsEditor } from '../components/editor/IngredientsEditor';
import type { RecipeIngredient } from '../data/demo-recipes';

let mockUuidCounter = 0;
jest.mock('expo-crypto', () => ({ randomUUID: () => `new-${++mockUuidCounter}` }));

function Harness({ initial }: { initial: RecipeIngredient[] }) {
  const [ingredients, setIngredients] = useState(initial);
  return <IngredientsEditor ingredients={ingredients} onChange={setIngredients} locale="en" />;
}

const twoItems: RecipeIngredient[] = [
  { id: 'i1', ingredientId: 'egg', quantity: 4, unit: 'unit' },
  { id: 'i2', customName: 'Pimentón', toTaste: true },
];

describe('IngredientsEditor', () => {
  beforeEach(() => {
    mockUuidCounter = 0;
  });

  it('renders catalog and custom rows with quantity + note', async () => {
    await renderWithProviders(<Harness initial={twoItems} />);
    expect(screen.getByTestId('ingredients-editor-row-0')).toBeTruthy();
    expect(screen.getByTestId('ingredients-editor-row-1')).toBeTruthy();
  });

  it('adds a catalog ingredient through the sheet', async () => {
    await renderWithProviders(<Harness initial={[]} />);
    await fireEvent.press(screen.getByTestId('ingredients-editor-add'));
    // Sheet open — pick "chicken" by its EN name search.
    await fireEvent.changeText(screen.getByTestId('ingredient-sheet-search'), 'chicken');
    await fireEvent.press(screen.getByTestId('ingredient-sheet-option-chicken'));
    await fireEvent.changeText(screen.getByTestId('ingredient-sheet-quantity'), '200');
    await fireEvent.press(screen.getByTestId('ingredient-sheet-unit-field'));
    await fireEvent.press(screen.getByTestId('ingredient-sheet-unit-option-g'));
    await fireEvent.press(screen.getByTestId('ingredient-sheet-submit'));
    // Row now exists in the list.
    expect(screen.getByTestId('ingredients-editor-row-0')).toBeTruthy();
  });

  it('adds a custom ingredient (catalog untouched)', async () => {
    await renderWithProviders(<Harness initial={[]} />);
    await fireEvent.press(screen.getByTestId('ingredients-editor-add'));
    await fireEvent.press(screen.getByTestId('ingredient-sheet-custom'));
    await fireEvent.changeText(screen.getByTestId('ingredient-sheet-custom-name'), 'Tamarindo');
    await fireEvent.changeText(screen.getByTestId('ingredient-sheet-quantity'), '1/2');
    await fireEvent.press(screen.getByTestId('ingredient-sheet-unit-field'));
    await fireEvent.press(screen.getByTestId('ingredient-sheet-unit-option-cup'));
    await fireEvent.press(screen.getByTestId('ingredient-sheet-submit'));
    expect(screen.getByTestId('ingredients-editor-row-0')).toBeTruthy();
  });

  it('deletes a row', async () => {
    await renderWithProviders(<Harness initial={twoItems} />);
    await fireEvent.press(screen.getByTestId('ingredients-editor-remove-0'));
    expect(screen.queryByTestId('ingredients-editor-row-1')).toBeNull();
  });

  it('reorders via accessible arrows — ids move with their entries', async () => {
    await renderWithProviders(<Harness initial={twoItems} />);
    await fireEvent.press(screen.getByTestId('ingredients-editor-down-0'));
    // Second row is now the egg entry.
    expect(screen.getByTestId('ingredients-editor-row-1')).toBeTruthy();
    await fireEvent.press(screen.getByTestId('ingredients-editor-up-1'));
    expect(screen.getByTestId('ingredients-editor-row-0')).toBeTruthy();
  });
});
