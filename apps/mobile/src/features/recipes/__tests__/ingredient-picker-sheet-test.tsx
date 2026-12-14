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

// State A → state B: search first (FlatList virtualization keeps later
// catalog rows out of the initial window), then tap the row to move to
// the details state.
async function pickCatalog(id: string, query = id) {
  await fireEvent.changeText(screen.getByTestId('ingredient-sheet-search'), query);
  await fireEvent.press(screen.getByTestId(`ingredient-sheet-option-${id}`));
  return screen.getByTestId('ingredient-sheet-state-details');
}

async function setUnit(unit: string) {
  await fireEvent.press(screen.getByTestId('ingredient-sheet-unit-field'));
  await fireEvent.press(screen.getByTestId(`ingredient-sheet-unit-option-${unit}`));
}

describe('IngredientPickerSheet — catalog state', () => {
  beforeEach(() => {
    mockUuidCounter = 0;
  });

  it('opens on the pick state for a new ingredient', async () => {
    await renderSheet();
    expect(screen.getByTestId('ingredient-sheet-state-pick')).toBeTruthy();
    expect(screen.queryByTestId('ingredient-sheet-state-details')).toBeNull();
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

describe('IngredientPickerSheet — two-state navigation', () => {
  beforeEach(() => {
    mockUuidCounter = 0;
  });

  it('moves to the details state after picking a catalog row', async () => {
    await renderSheet();
    await fireEvent.changeText(screen.getByTestId('ingredient-sheet-search'), 'egg');
    await pickCatalog('egg');
    expect(screen.queryByTestId('ingredient-sheet-search')).toBeNull();
  });

  it('moves to details in custom mode via the custom-ingredient option', async () => {
    await renderSheet();
    await fireEvent.press(screen.getByTestId('ingredient-sheet-custom'));
    expect(screen.getByTestId('ingredient-sheet-state-details')).toBeTruthy();
    expect(screen.getByTestId('ingredient-sheet-custom-name')).toBeTruthy();
  });

  it('returns to the catalog from the details state', async () => {
    await renderSheet();
    await pickCatalog('egg');
    await fireEvent.press(screen.getByTestId('ingredient-sheet-back'));
    expect(screen.getByTestId('ingredient-sheet-state-pick')).toBeTruthy();
    expect(screen.getByTestId('ingredient-sheet-search')).toBeTruthy();
  });

  it('opens directly on the details state when editing', async () => {
    await renderSheet({
      initial: { id: 'keep-me', ingredientId: 'egg', quantity: 2, unit: 'unit' },
    });
    expect(screen.getByTestId('ingredient-sheet-state-details')).toBeTruthy();
    expect(screen.queryByTestId('ingredient-sheet-state-pick')).toBeNull();
    expect(screen.getByTestId('ingredient-sheet-quantity')).toHaveProp('value', '2');
  });
});

describe('IngredientPickerSheet — submission', () => {
  beforeEach(() => {
    mockUuidCounter = 0;
  });

  it('submits a catalog entry with parsed quantity and unit', async () => {
    const onSubmit = await renderSheet();
    await fireEvent.changeText(screen.getByTestId('ingredient-sheet-search'), 'egg');
    await pickCatalog('egg');
    await fireEvent.changeText(screen.getByTestId('ingredient-sheet-quantity'), '1½');
    await setUnit('unit');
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
    await setUnit('tsp');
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
    await pickCatalog('salt');
    await fireEvent.press(screen.getByTestId('ingredient-sheet-toTaste'));
    await fireEvent.press(screen.getByTestId('ingredient-sheet-submit'));
    const entry = (onSubmit as jest.Mock).mock.calls[0][0] as RecipeIngredient;
    expect(entry.toTaste).toBe(true);
    expect(entry.quantity).toBeUndefined();
    expect(entry.unit).toBeUndefined();
  });

  it('rejects invalid quantities and does not submit', async () => {
    const onSubmit = await renderSheet();
    await pickCatalog('egg');
    await fireEvent.changeText(screen.getByTestId('ingredient-sheet-quantity'), '0');
    await setUnit('unit');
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

describe('IngredientPickerSheet — quantity entry', () => {
  it('has no quick-fraction row — fractions are typed into the field', async () => {
    await renderSheet();
    await pickCatalog('salt');
    expect(screen.queryByTestId('ingredient-sheet-fractions')).toBeNull();
  });

  it('parses a typed ASCII fraction into the stored quantity', async () => {
    const onSubmit = await renderSheet();
    await pickCatalog('salt');
    await fireEvent.changeText(screen.getByTestId('ingredient-sheet-quantity'), '1/2');
    await setUnit('tsp');
    await fireEvent.press(screen.getByTestId('ingredient-sheet-submit'));
    expect(onSubmit).toHaveBeenCalledWith(expect.objectContaining({ quantity: 0.5 }));
  });

  it('shows the friendly quantity placeholder', async () => {
    await renderSheet();
    await pickCatalog('salt');
    expect(screen.getByTestId('ingredient-sheet-quantity')).toHaveProp(
      'placeholder',
      'Enter a quantity',
    );
  });
});

describe('IngredientPickerSheet — piece-noun units', () => {
  it('labels the unit option with the catalog piece noun (garlic → cloves)', async () => {
    await renderSheet();
    await fireEvent.changeText(screen.getByTestId('ingredient-sheet-search'), 'ajo');
    await pickCatalog('garlic');
    await fireEvent.press(screen.getByTestId('ingredient-sheet-unit-field'));
    const option = screen.getByTestId('ingredient-sheet-unit-option-unit');
    expect(option).toHaveTextContent('Cloves');
  });

  it('keeps the generic unit label for ingredients without a piece noun', async () => {
    await renderSheet();
    await fireEvent.changeText(screen.getByTestId('ingredient-sheet-search'), 'rice');
    await pickCatalog('rice');
    await fireEvent.press(screen.getByTestId('ingredient-sheet-unit-field'));
    const option = screen.getByTestId('ingredient-sheet-unit-option-unit');
    expect(option).toHaveTextContent('Units');
  });
});

describe('IngredientPickerSheet — unit field text', () => {
  it('prompts to select a unit until one is chosen, then mirrors the option label', async () => {
    await renderSheet();
    await pickCatalog('salt');
    // No unit yet — the field must prompt, not show a unit name.
    expect(screen.getByTestId('ingredient-sheet-unit-value')).toHaveTextContent('Select a unit');
    await setUnit('unit');
    // The field text equals the active option's label ("Units").
    expect(screen.getByTestId('ingredient-sheet-unit-value')).toHaveTextContent('Units');
  });
});

describe('IngredientPickerSheet — "To taste" checkbox', () => {
  beforeEach(() => {
    mockUuidCounter = 0;
  });

  it('lives outside the unit dropdown — the options hold only units', async () => {
    await renderSheet();
    await pickCatalog('salt');
    expect(screen.getByTestId('ingredient-sheet-toTaste')).toBeTruthy();
    await fireEvent.press(screen.getByTestId('ingredient-sheet-unit-field'));
    const options = screen
      .getAllByTestId(/^ingredient-sheet-unit-option-/)
      .map((n) => n.props.testID as string);
    expect(options).not.toContain('ingredient-sheet-unit-option-toTaste');
  });

  it('disables quantity and unit, and shows a hint when checked', async () => {
    await renderSheet();
    await pickCatalog('salt');
    await fireEvent.press(screen.getByTestId('ingredient-sheet-toTaste'));
    expect(screen.getByTestId('ingredient-sheet-toTaste')).toHaveProp('accessibilityState', {
      checked: true,
    });
    expect(screen.getByTestId('ingredient-sheet-quantity')).toHaveProp('editable', false);
    expect(screen.getByTestId('ingredient-sheet-unit-field')).toHaveProp(
      'accessibilityState',
      expect.objectContaining({ disabled: true }),
    );
    expect(screen.getByTestId('ingredient-sheet-toTaste-hint')).toBeTruthy();
    // Note stays available.
    expect(screen.getByTestId('ingredient-sheet-note')).toBeTruthy();
  });

  it('stores toTaste: true with no quantity/unit, keeping the note', async () => {
    const onSubmit = await renderSheet();
    await pickCatalog('salt');
    await fireEvent.changeText(screen.getByTestId('ingredient-sheet-quantity'), '3');
    await fireEvent.press(screen.getByTestId('ingredient-sheet-toTaste'));
    await fireEvent.changeText(screen.getByTestId('ingredient-sheet-note'), 'Flaky');
    await fireEvent.press(screen.getByTestId('ingredient-sheet-submit'));
    const entry = (onSubmit as jest.Mock).mock.calls[0][0] as RecipeIngredient;
    expect(entry).toEqual(
      expect.objectContaining({ ingredientId: 'salt', toTaste: true, note: 'Flaky' }),
    );
    expect(entry.quantity).toBeUndefined();
    expect(entry.unit).toBeUndefined();
  });

  it('unchecking re-enables quantity, which then must be valid to submit', async () => {
    const onSubmit = await renderSheet();
    await pickCatalog('salt');
    await fireEvent.press(screen.getByTestId('ingredient-sheet-toTaste'));
    await fireEvent.press(screen.getByTestId('ingredient-sheet-toTaste'));
    expect(screen.getByTestId('ingredient-sheet-quantity')).toHaveProp('editable', true);
    expect(screen.queryByTestId('ingredient-sheet-toTaste-hint')).toBeNull();
    // Empty quantity cannot be submitted once toTaste is off.
    expect(screen.getByTestId('ingredient-sheet-submit')).toBeDisabled();
    await fireEvent.changeText(screen.getByTestId('ingredient-sheet-quantity'), '0');
    await setUnit('g');
    await fireEvent.press(screen.getByTestId('ingredient-sheet-submit'));
    expect(onSubmit).not.toHaveBeenCalled();
    await fireEvent.changeText(screen.getByTestId('ingredient-sheet-quantity'), '5');
    await fireEvent.press(screen.getByTestId('ingredient-sheet-submit'));
    const entry = (onSubmit as jest.Mock).mock.calls[0][0] as RecipeIngredient;
    expect(entry.toTaste).toBeUndefined();
    expect(entry).toEqual(expect.objectContaining({ quantity: 5, unit: 'g' }));
  });

  it('checking "To taste" drops quantity and unit even if both were set', async () => {
    const onSubmit = await renderSheet();
    await pickCatalog('salt');
    await fireEvent.changeText(screen.getByTestId('ingredient-sheet-quantity'), '5');
    await setUnit('g');
    await fireEvent.press(screen.getByTestId('ingredient-sheet-toTaste'));
    await fireEvent.press(screen.getByTestId('ingredient-sheet-submit'));
    const entry = (onSubmit as jest.Mock).mock.calls[0][0] as RecipeIngredient;
    expect(entry.toTaste).toBe(true);
    expect(entry.quantity).toBeUndefined();
    expect(entry.unit).toBeUndefined();
  });

  it('opens an existing to-taste entry checked with quantity disabled', async () => {
    await renderSheet({ initial: { id: 'x', ingredientId: 'salt', toTaste: true } });
    expect(screen.getByTestId('ingredient-sheet-toTaste')).toHaveProp('accessibilityState', {
      checked: true,
    });
    expect(screen.getByTestId('ingredient-sheet-quantity')).toHaveProp('editable', false);
  });
});
