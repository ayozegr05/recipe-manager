import { fireEvent, screen } from '@testing-library/react-native';
import { renderWithProviders } from '@/test-utils/renderWithProviders';
import { IngredientPickerSheet } from '../components/editor/IngredientPickerSheet';
import type { RecipeIngredient } from '../data/demo-recipes';

let mockUuidCounter = 0;
jest.mock('expo-crypto', () => ({ randomUUID: () => `new-${++mockUuidCounter}` }));

async function renderSheet(props?: {
  initial?: RecipeIngredient;
  onSubmit?: (e: RecipeIngredient) => void;
}) {
  const onSubmit = props?.onSubmit ?? jest.fn();
  await renderWithProviders(
    <IngredientPickerSheet
      visible
      initial={props?.initial}
      onSubmit={onSubmit}
      onClose={jest.fn()}
    />,
  );
  return onSubmit;
}

describe('IngredientPickerSheet — search', () => {
  beforeEach(() => {
    mockUuidCounter = 0;
  });

  it('matches catalog names case- and accent-insensitively', async () => {
    await renderSheet();
    await fireEvent.changeText(screen.getByTestId('ingredient-sheet-search'), 'CHICKEN');
    expect(screen.getByTestId('ingredient-sheet-option-chicken')).toBeTruthy();
  });

  it('matches aliases in Spanish (pollo → chicken)', async () => {
    await renderSheet();
    await fireEvent.changeText(screen.getByTestId('ingredient-sheet-search'), 'pollo');
    expect(screen.getByTestId('ingredient-sheet-option-chicken')).toBeTruthy();
  });

  it('matches accented Spanish names without typing the accent', async () => {
    await renderSheet();
    await fireEvent.changeText(screen.getByTestId('ingredient-sheet-search'), 'limon');
    expect(screen.getByTestId('ingredient-sheet-option-lemon')).toBeTruthy();
  });

  it('shows an explicit empty state for unknown terms', async () => {
    await renderSheet();
    await fireEvent.changeText(screen.getByTestId('ingredient-sheet-search'), 'zzzqqq');
    expect(screen.queryByTestId('ingredient-sheet-option-chicken')).toBeNull();
  });
});

describe('IngredientPickerSheet — submission', () => {
  beforeEach(() => {
    mockUuidCounter = 0;
  });

  it('submits a catalog entry with parsed quantity and unit', async () => {
    const onSubmit = await renderSheet();
    await fireEvent.changeText(screen.getByTestId('ingredient-sheet-search'), 'egg');
    await fireEvent.press(screen.getByTestId('ingredient-sheet-option-egg'));
    await fireEvent.changeText(screen.getByTestId('ingredient-sheet-quantity'), '1½');
    await fireEvent.press(screen.getByTestId('ingredient-sheet-unit-unit'));
    await fireEvent.press(screen.getByTestId('ingredient-sheet-submit'));
    expect(onSubmit).toHaveBeenCalledWith(
      expect.objectContaining({ ingredientId: 'egg', quantity: 1.5, unit: 'unit' }),
    );
  });

  it('submits a custom entry — never a catalog ref', async () => {
    const onSubmit = await renderSheet();
    await fireEvent.press(screen.getByTestId('ingredient-sheet-custom'));
    await fireEvent.changeText(screen.getByTestId('ingredient-sheet-custom-name'), 'Cardamomo');
    await fireEvent.changeText(screen.getByTestId('ingredient-sheet-quantity'), '0,25');
    await fireEvent.press(screen.getByTestId('ingredient-sheet-unit-tsp'));
    await fireEvent.press(screen.getByTestId('ingredient-sheet-submit'));
    expect(onSubmit).toHaveBeenCalledWith(
      expect.objectContaining({ customName: 'Cardamomo', quantity: 0.25, unit: 'tsp' }),
    );
    const entry = (onSubmit as jest.Mock).mock.calls[0][0] as RecipeIngredient;
    expect(entry.ingredientId).toBeUndefined();
  });

  it('submits a to-taste entry with no quantity or unit', async () => {
    const onSubmit = await renderSheet();
    await fireEvent.changeText(screen.getByTestId('ingredient-sheet-search'), 'salt');
    await fireEvent.press(screen.getByTestId('ingredient-sheet-option-salt'));
    await fireEvent.press(screen.getByTestId('ingredient-sheet-toTaste'));
    await fireEvent.press(screen.getByTestId('ingredient-sheet-submit'));
    const entry = (onSubmit as jest.Mock).mock.calls[0][0] as RecipeIngredient;
    expect(entry.toTaste).toBe(true);
    expect(entry.quantity).toBeUndefined();
    expect(entry.unit).toBeUndefined();
  });

  it('rejects invalid quantities and does not submit', async () => {
    const onSubmit = await renderSheet();
    await fireEvent.changeText(screen.getByTestId('ingredient-sheet-search'), 'egg');
    await fireEvent.press(screen.getByTestId('ingredient-sheet-option-egg'));
    await fireEvent.changeText(screen.getByTestId('ingredient-sheet-quantity'), '0');
    await fireEvent.press(screen.getByTestId('ingredient-sheet-unit-unit'));
    await fireEvent.press(screen.getByTestId('ingredient-sheet-submit'));
    expect(onSubmit).not.toHaveBeenCalled();
    expect(screen.getByTestId('ingredient-sheet-error')).toBeTruthy();
  });

  it('keeps the entry id when editing an existing ingredient', async () => {
    const onSubmit = await renderSheet({
      initial: { id: 'keep-me', customName: 'Yuzu', quantity: 1, unit: 'unit' },
    });
    await fireEvent.press(screen.getByTestId('ingredient-sheet-submit'));
    const entry = (onSubmit as jest.Mock).mock.calls[0][0] as RecipeIngredient;
    expect(entry.id).toBe('keep-me');
  });
});
