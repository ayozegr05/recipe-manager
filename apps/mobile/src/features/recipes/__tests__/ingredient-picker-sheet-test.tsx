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
    await setUnit('toTaste');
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

describe('IngredientPickerSheet — quick fraction buttons', () => {
  it('writes a bare glyph on an empty field and submits the parsed value', async () => {
    const onSubmit = await renderSheet();
    await pickCatalog('salt');
    await fireEvent.press(screen.getByTestId('ingredient-sheet-fraction-½'));
    expect(screen.getByTestId('ingredient-sheet-quantity')).toHaveProp('value', '½');
    await setUnit('tsp');
    await fireEvent.press(screen.getByTestId('ingredient-sheet-submit'));
    expect(onSubmit).toHaveBeenCalledWith(expect.objectContaining({ quantity: 0.5 }));
  });

  it('keeps a typed whole number to build mixed quantities', async () => {
    const onSubmit = await renderSheet();
    await pickCatalog('salt');
    await fireEvent.changeText(screen.getByTestId('ingredient-sheet-quantity'), '1');
    await fireEvent.press(screen.getByTestId('ingredient-sheet-fraction-¾'));
    expect(screen.getByTestId('ingredient-sheet-quantity')).toHaveProp('value', '1¾');
    // Pressing another fraction replaces the glyph, keeping the integer.
    await fireEvent.press(screen.getByTestId('ingredient-sheet-fraction-¼'));
    expect(screen.getByTestId('ingredient-sheet-quantity')).toHaveProp('value', '1¼');
    await setUnit('cup');
    await fireEvent.press(screen.getByTestId('ingredient-sheet-submit'));
    expect(onSubmit).toHaveBeenCalledWith(expect.objectContaining({ quantity: 1.25 }));
  });
});

describe('IngredientPickerSheet — piece-noun units', () => {
  it('labels the unit option with the catalog piece noun (garlic → cloves)', async () => {
    await renderSheet();
    await fireEvent.changeText(screen.getByTestId('ingredient-sheet-search'), 'ajo');
    await pickCatalog('garlic');
    await fireEvent.press(screen.getByTestId('ingredient-sheet-unit-field'));
    const option = screen.getByTestId('ingredient-sheet-unit-option-unit');
    expect(option).toHaveTextContent('cloves');
  });

  it('keeps the generic unit label for ingredients without a piece noun', async () => {
    await renderSheet();
    await fireEvent.changeText(screen.getByTestId('ingredient-sheet-search'), 'rice');
    await pickCatalog('rice');
    await fireEvent.press(screen.getByTestId('ingredient-sheet-unit-field'));
    const option = screen.getByTestId('ingredient-sheet-unit-option-unit');
    expect(option).toHaveTextContent('units');
  });
});

describe('IngredientPickerSheet — "To taste" as a unit option', () => {
  beforeEach(() => {
    mockUuidCounter = 0;
  });

  it('lists "To taste" last in the unit dropdown and has no standalone chip', async () => {
    await renderSheet();
    await pickCatalog('salt');
    expect(screen.queryByTestId('ingredient-sheet-toTaste')).toBeNull();
    await fireEvent.press(screen.getByTestId('ingredient-sheet-unit-field'));
    const options = screen
      .getAllByTestId(/^ingredient-sheet-unit-option-/)
      .map((n) => n.props.testID as string);
    expect(options[options.length - 1]).toBe('ingredient-sheet-unit-option-toTaste');
    // 'toTaste' is a UI option only — the model enum is untouched.
    expect(options.slice(0, -1)).not.toContain('ingredient-sheet-unit-option-toTaste');
  });

  it('disables the quantity and shows a hint when "To taste" is chosen', async () => {
    await renderSheet();
    await pickCatalog('salt');
    await setUnit('toTaste');
    expect(screen.getByTestId('ingredient-sheet-quantity')).toHaveProp('editable', false);
    expect(screen.getByTestId('ingredient-sheet-toTaste-hint')).toBeTruthy();
    // Note stays available.
    expect(screen.getByTestId('ingredient-sheet-note')).toBeTruthy();
  });

  it('stores toTaste: true with no quantity/unit, keeping the note', async () => {
    const onSubmit = await renderSheet();
    await pickCatalog('salt');
    await fireEvent.changeText(screen.getByTestId('ingredient-sheet-quantity'), '3');
    await setUnit('toTaste');
    await fireEvent.changeText(screen.getByTestId('ingredient-sheet-note'), 'Flaky');
    await fireEvent.press(screen.getByTestId('ingredient-sheet-submit'));
    const entry = (onSubmit as jest.Mock).mock.calls[0][0] as RecipeIngredient;
    expect(entry).toEqual(
      expect.objectContaining({ ingredientId: 'salt', toTaste: true, note: 'Flaky' }),
    );
    expect(entry.quantity).toBeUndefined();
    expect(entry.unit).toBeUndefined();
  });

  it('switches from "To taste" back to a numeric unit and requires a valid quantity', async () => {
    const onSubmit = await renderSheet();
    await pickCatalog('salt');
    await setUnit('toTaste');
    await setUnit('g');
    expect(screen.getByTestId('ingredient-sheet-quantity')).toHaveProp('editable', true);
    expect(screen.queryByTestId('ingredient-sheet-toTaste-hint')).toBeNull();
    // Empty quantity with a numeric unit cannot be submitted.
    expect(screen.getByTestId('ingredient-sheet-submit')).toBeDisabled();
    await fireEvent.changeText(screen.getByTestId('ingredient-sheet-quantity'), '0');
    await fireEvent.press(screen.getByTestId('ingredient-sheet-submit'));
    expect(onSubmit).not.toHaveBeenCalled();
    await fireEvent.changeText(screen.getByTestId('ingredient-sheet-quantity'), '5');
    await fireEvent.press(screen.getByTestId('ingredient-sheet-submit'));
    const entry = (onSubmit as jest.Mock).mock.calls[0][0] as RecipeIngredient;
    expect(entry.toTaste).toBeUndefined();
    expect(entry).toEqual(expect.objectContaining({ quantity: 5, unit: 'g' }));
  });

  it('switches from a numeric unit to "To taste" dropping quantity and unit', async () => {
    const onSubmit = await renderSheet();
    await pickCatalog('salt');
    await fireEvent.changeText(screen.getByTestId('ingredient-sheet-quantity'), '5');
    await setUnit('g');
    await setUnit('toTaste');
    await fireEvent.press(screen.getByTestId('ingredient-sheet-submit'));
    const entry = (onSubmit as jest.Mock).mock.calls[0][0] as RecipeIngredient;
    expect(entry.toTaste).toBe(true);
    expect(entry.quantity).toBeUndefined();
    expect(entry.unit).toBeUndefined();
  });

  it('opens an existing to-taste entry with the option selected and quantity disabled', async () => {
    await renderSheet({ initial: { id: 'x', ingredientId: 'salt', toTaste: true } });
    expect(screen.getByTestId('ingredient-sheet-unit-value')).toHaveTextContent('To taste');
    expect(screen.getByTestId('ingredient-sheet-quantity')).toHaveProp('editable', false);
  });

  it('keeps the garlic piece noun alongside the to-taste option', async () => {
    await renderSheet();
    await pickCatalog('garlic', 'ajo');
    await fireEvent.press(screen.getByTestId('ingredient-sheet-unit-field'));
    expect(screen.getByTestId('ingredient-sheet-unit-option-unit')).toHaveTextContent('cloves');
    expect(screen.getByTestId('ingredient-sheet-unit-option-toTaste')).toBeTruthy();
  });
});
