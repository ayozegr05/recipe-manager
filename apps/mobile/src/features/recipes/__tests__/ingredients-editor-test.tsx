import { act, fireEvent, screen } from '@testing-library/react-native';
import { useState } from 'react';
import { renderWithProviders } from '@/test-utils/renderWithProviders';
import { IngredientsEditor } from '../components/editor/IngredientsEditor';
import type { RecipeIngredient } from '../data/demo-recipes';

let mockUuidCounter = 0;
jest.mock('expo-crypto', () => ({ randomUUID: () => `new-${++mockUuidCounter}` }));
// eslint-disable-next-line @typescript-eslint/no-require-imports
jest.mock('react-native-reanimated', () => require('@/test-utils/reanimated-mock'));
// eslint-disable-next-line @typescript-eslint/no-require-imports
jest.mock('react-native-gesture-handler', () => require('@/test-utils/gesture-handler-mock'));

import { __gestureRegistry } from '@/test-utils/gesture-handler-mock';

/** The captured pan-gesture config — drives the RNGH pipeline in tests. */
const pan = () => __gestureRegistry.pan as Record<string, (e: object) => void>;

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

  it('reopens the sheet clean on the catalog after adding an ingredient', async () => {
    await renderWithProviders(<Harness initial={[]} />);
    await fireEvent.press(screen.getByTestId('ingredients-editor-add'));
    await fireEvent.changeText(screen.getByTestId('ingredient-sheet-search'), 'chicken');
    await fireEvent.press(screen.getByTestId('ingredient-sheet-option-chicken'));
    await fireEvent.changeText(screen.getByTestId('ingredient-sheet-quantity'), '200');
    await fireEvent.press(screen.getByTestId('ingredient-sheet-unit-field'));
    await fireEvent.press(screen.getByTestId('ingredient-sheet-unit-option-g'));
    await fireEvent.changeText(screen.getByTestId('ingredient-sheet-note'), 'Diced');
    await fireEvent.press(screen.getByTestId('ingredient-sheet-submit'));
    expect(screen.getByTestId('ingredients-editor-row-0')).toBeTruthy();

    await fireEvent.press(screen.getByTestId('ingredients-editor-add'));
    // Back to state A with nothing carried over.
    expect(screen.getByTestId('ingredient-sheet-state-pick')).toBeTruthy();
    expect(screen.queryByTestId('ingredient-sheet-state-details')).toBeNull();
    expect(screen.getByTestId('ingredient-sheet-search')).toHaveProp('value', '');
    // Going forward again starts from empty fields.
    await fireEvent.press(screen.getByTestId('ingredient-sheet-custom'));
    expect(screen.getByTestId('ingredient-sheet-quantity')).toHaveProp('value', '');
    expect(screen.getByTestId('ingredient-sheet-note')).toHaveProp('value', '');
    expect(screen.getByTestId('ingredient-sheet-unit-value')).toHaveTextContent('Select a unit');
    expect(screen.queryByTestId('ingredient-sheet-error')).toBeNull();
    // The earlier entry stays and nothing was duplicated.
    expect(screen.getByTestId('ingredients-editor-row-0')).toBeTruthy();
    expect(screen.queryByTestId('ingredients-editor-row-1')).toBeNull();
  });

  it('opens an existing ingredient directly on the details state, then adds clean again', async () => {
    await renderWithProviders(<Harness initial={twoItems} />);
    await fireEvent.press(screen.getByTestId('ingredients-editor-edit-0'));
    expect(screen.getByTestId('ingredient-sheet-state-details')).toBeTruthy();
    expect(screen.getByTestId('ingredient-sheet-quantity')).toHaveProp('value', '4');
    await fireEvent.press(screen.getByTestId('ingredient-sheet-close'));
    await fireEvent.press(screen.getByTestId('ingredients-editor-add'));
    expect(screen.getByTestId('ingredient-sheet-state-pick')).toBeTruthy();
    expect(screen.queryByTestId('ingredients-editor-row-2')).toBeNull();
  });

  it('deletes a row', async () => {
    await renderWithProviders(<Harness initial={twoItems} />);
    await fireEvent.press(screen.getByTestId('ingredients-editor-remove-0'));
    expect(screen.queryByTestId('ingredients-editor-row-1')).toBeNull();
  });

  it('has a visible grip instead of arrows', async () => {
    await renderWithProviders(<Harness initial={twoItems} />);
    expect(screen.queryByTestId('ingredients-editor-up-0')).toBeNull();
    expect(screen.queryByTestId('ingredients-editor-down-0')).toBeNull();
    expect(screen.getByTestId('ingredients-editor-grip-0')).toBeTruthy();
  });

  it('reorders via accessibility actions — ids, quantities and notes travel together', async () => {
    const onChange = jest.fn();
    const items: RecipeIngredient[] = [
      { id: 'i1', ingredientId: 'egg', quantity: 4, unit: 'unit', note: 'beaten' },
      { id: 'i2', customName: 'Pimentón', toTaste: true },
    ];
    await renderWithProviders(
      <IngredientsEditor ingredients={items} onChange={onChange} locale="en" />,
    );
    await fireEvent(screen.getByTestId('ingredients-editor-grip-0'), 'accessibilityAction', {
      nativeEvent: { actionName: 'moveDown' },
    });
    expect(onChange).toHaveBeenLastCalledWith([items[1], items[0]]);
    // First/last rows only offer the possible direction.
    expect(
      screen
        .getByTestId('ingredients-editor-grip-1')
        .props.accessibilityActions.map((a: { name: string }) => a.name),
    ).toEqual(['moveUp']);
  });

  it('reorders via the bounded drag without altering entries', async () => {
    const onChange = jest.fn();
    await renderWithProviders(
      <IngredientsEditor ingredients={twoItems} onChange={onChange} locale="en" />,
    );
    // Long-press arms the drag; the container pan activates, tracks the
    // move and the finalize drops the row onto its target slot.
    await fireEvent(screen.getByTestId('ingredients-editor-grip-1'), 'longPress');
    const touch = () => ({ handlerTag: 1, allTouches: [], changedTouches: [] });
    await act(async () => {
      pan().onTouchesMove(touch());
      pan().onActivate(touch());
      pan().onUpdate({ handlerTag: 1, translationY: -100, absoluteY: 200, x: 0, y: 0 });
      pan().onFinalize({ handlerTag: 1, canceled: false });
    });
    // The floating row settles into its slot before the reorder commits.
    await act(async () => new Promise((r) => setTimeout(r, 200)));
    expect(onChange).toHaveBeenCalledWith([twoItems[1], twoItems[0]]);
  });
});

describe('IngredientsEditor — duplicates', () => {
  const withEgg: RecipeIngredient[] = [
    { id: 'i1', ingredientId: 'egg', quantity: 4, unit: 'unit' },
    { id: 'i2', customName: 'Pimentón', quantity: 1, unit: 'tsp' },
  ];

  /** Adds a second "egg, 4 unit" — a full collision with i1. */
  async function addCollidingEgg() {
    await fireEvent.press(screen.getByTestId('ingredients-editor-add'));
    await fireEvent.changeText(screen.getByTestId('ingredient-sheet-search'), 'egg');
    await fireEvent.press(screen.getByTestId('ingredient-sheet-option-egg'));
    await fireEvent.changeText(screen.getByTestId('ingredient-sheet-quantity'), '4');
    await fireEvent.press(screen.getByTestId('ingredient-sheet-unit-field'));
    await fireEvent.press(screen.getByTestId('ingredient-sheet-unit-option-unit'));
    await fireEvent.press(screen.getByTestId('ingredient-sheet-submit'));
  }

  it('sums quantities into the existing row — id and position kept', async () => {
    const onChange = jest.fn();
    await renderWithProviders(
      <IngredientsEditor ingredients={withEgg} onChange={onChange} locale="en" />,
    );
    await addCollidingEgg();
    // The merge dialog offers sum / separate / cancel — nothing applied yet.
    expect(screen.getByTestId('ingredients-editor-duplicate')).toBeTruthy();
    expect(onChange).not.toHaveBeenCalled();
    await fireEvent.press(screen.getByTestId('ingredients-editor-duplicate-sum'));
    expect(onChange).toHaveBeenCalledWith([
      { ...withEgg[0], quantity: 8 }, // same id, same slot
      withEgg[1],
    ]);
  });

  it('adds separately when the user chooses to keep both entries', async () => {
    const onChange = jest.fn();
    await renderWithProviders(
      <IngredientsEditor ingredients={withEgg} onChange={onChange} locale="en" />,
    );
    await addCollidingEgg();
    await fireEvent.press(screen.getByTestId('ingredients-editor-duplicate-separate'));
    const next = onChange.mock.calls.at(-1)![0] as RecipeIngredient[];
    expect(next).toHaveLength(3);
    expect(next[0]).toEqual(withEgg[0]); // untouched existing row
    expect(next[2].ingredientId).toBe('egg');
    expect(next[2].id).not.toBe('i1');
  });

  it('cancel writes nothing and lands back on the list (no sheet)', async () => {
    const onChange = jest.fn();
    await renderWithProviders(
      <IngredientsEditor ingredients={withEgg} onChange={onChange} locale="en" />,
    );
    await addCollidingEgg();
    await fireEvent.press(screen.getByTestId('ingredients-editor-duplicate-cancel'));
    expect(onChange).not.toHaveBeenCalled();
    // The pending entry is dropped — the user is back on the list, not
    // on a half-remembered sheet.
    expect(screen.queryByTestId('ingredient-sheet-search')).toBeNull();
    expect(screen.getByTestId('ingredients-editor-row-0')).toBeTruthy();
  });

  it('refuses an identical to-taste entry with a notice', async () => {
    const onChange = jest.fn();
    await renderWithProviders(
      <IngredientsEditor ingredients={twoItems} onChange={onChange} locale="en" />,
    );
    await fireEvent.press(screen.getByTestId('ingredients-editor-add'));
    await fireEvent.press(screen.getByTestId('ingredient-sheet-custom'));
    await fireEvent.changeText(screen.getByTestId('ingredient-sheet-custom-name'), '  PIMENTÓN ');
    await fireEvent.press(screen.getByTestId('ingredient-sheet-toTaste'));
    await fireEvent.press(screen.getByTestId('ingredient-sheet-submit'));
    // Notice variant — acknowledges, nothing is written, name normalized.
    expect(screen.getByTestId('ingredients-editor-duplicate-ok')).toBeTruthy();
    expect(onChange).not.toHaveBeenCalled();
    await fireEvent.press(screen.getByTestId('ingredients-editor-duplicate-ok'));
    expect(onChange).not.toHaveBeenCalled();
    // Acknowledge → back on the list, the sheet stays closed.
    expect(screen.queryByTestId('ingredient-sheet-search')).toBeNull();
  });

  it('allows the same ingredient with a different preparation note', async () => {
    const onChange = jest.fn();
    await renderWithProviders(
      <IngredientsEditor ingredients={withEgg} onChange={onChange} locale="en" />,
    );
    await fireEvent.press(screen.getByTestId('ingredients-editor-add'));
    await fireEvent.changeText(screen.getByTestId('ingredient-sheet-search'), 'egg');
    await fireEvent.press(screen.getByTestId('ingredient-sheet-option-egg'));
    await fireEvent.changeText(screen.getByTestId('ingredient-sheet-quantity'), '2');
    await fireEvent.press(screen.getByTestId('ingredient-sheet-unit-field'));
    await fireEvent.press(screen.getByTestId('ingredient-sheet-unit-option-unit'));
    await fireEvent.changeText(screen.getByTestId('ingredient-sheet-note'), 'for the dough');
    await fireEvent.press(screen.getByTestId('ingredient-sheet-submit'));
    expect(screen.queryByTestId('ingredients-editor-duplicate')).toBeNull();
    expect(onChange).toHaveBeenCalledWith([
      ...withEgg,
      expect.objectContaining({ ingredientId: 'egg', note: 'for the dough' }),
    ]);
  });

  it('sums a different but convertible unit into the existing row (kg + g)', async () => {
    const onChange = jest.fn();
    const items: RecipeIngredient[] = [
      { id: 'i1', ingredientId: 'chicken', quantity: 2, unit: 'kg' },
    ];
    await renderWithProviders(
      <IngredientsEditor ingredients={items} onChange={onChange} locale="en" />,
    );
    await fireEvent.press(screen.getByTestId('ingredients-editor-add'));
    await fireEvent.changeText(screen.getByTestId('ingredient-sheet-search'), 'chicken');
    await fireEvent.press(screen.getByTestId('ingredient-sheet-option-chicken'));
    await fireEvent.changeText(screen.getByTestId('ingredient-sheet-quantity'), '300');
    await fireEvent.press(screen.getByTestId('ingredient-sheet-unit-field'));
    await fireEvent.press(screen.getByTestId('ingredient-sheet-unit-option-g'));
    await fireEvent.press(screen.getByTestId('ingredient-sheet-submit'));
    // Different unit still warns — merging converts into the stored unit.
    await fireEvent.press(screen.getByTestId('ingredients-editor-duplicate-sum'));
    expect(onChange).toHaveBeenCalledWith([{ ...items[0], quantity: 2.3 }]);
  });

  it('warns for an unconvertible unit — add separately or cancel only', async () => {
    const onChange = jest.fn();
    await renderWithProviders(
      <IngredientsEditor ingredients={withEgg} onChange={onChange} locale="en" />,
    );
    await fireEvent.press(screen.getByTestId('ingredients-editor-add'));
    await fireEvent.changeText(screen.getByTestId('ingredient-sheet-search'), 'egg');
    await fireEvent.press(screen.getByTestId('ingredient-sheet-option-egg'));
    await fireEvent.changeText(screen.getByTestId('ingredient-sheet-quantity'), '60');
    await fireEvent.press(screen.getByTestId('ingredient-sheet-unit-field'));
    await fireEvent.press(screen.getByTestId('ingredient-sheet-unit-option-g'));
    await fireEvent.press(screen.getByTestId('ingredient-sheet-submit'));
    // Same ingredient, unconvertible unit — the prompt offers only
    // "add separately" / cancel; no sum button exists.
    expect(screen.getByTestId('ingredients-editor-duplicate')).toBeTruthy();
    expect(screen.queryByTestId('ingredients-editor-duplicate-sum')).toBeNull();
    await fireEvent.press(screen.getByTestId('ingredients-editor-duplicate-separate'));
    expect(onChange).toHaveBeenCalledWith([
      ...withEgg,
      expect.objectContaining({ ingredientId: 'egg', quantity: 60, unit: 'g' }),
    ]);
  });

  it('matches a custom name against the catalog label/alias (old rows)', async () => {
    const onChange = jest.fn();
    // Saved before the catalog pick existed — custom "Tomate" must
    // still collide with the catalog tomato entry.
    const items: RecipeIngredient[] = [
      { id: 'i1', customName: 'Tomate', quantity: 3, unit: 'unit' },
    ];
    await renderWithProviders(
      <IngredientsEditor ingredients={items} onChange={onChange} locale="en" />,
    );
    await fireEvent.press(screen.getByTestId('ingredients-editor-add'));
    await fireEvent.changeText(screen.getByTestId('ingredient-sheet-search'), 'tomato');
    await fireEvent.press(screen.getByTestId('ingredient-sheet-option-tomato'));
    await fireEvent.changeText(screen.getByTestId('ingredient-sheet-quantity'), '4');
    await fireEvent.press(screen.getByTestId('ingredient-sheet-unit-field'));
    await fireEvent.press(screen.getByTestId('ingredient-sheet-unit-option-unit'));
    await fireEvent.press(screen.getByTestId('ingredient-sheet-submit'));
    await fireEvent.press(screen.getByTestId('ingredients-editor-duplicate-sum'));
    expect(onChange).toHaveBeenCalledWith([{ ...items[0], quantity: 7 }]);
  });

  it('warns when a custom name meets its catalog twin in another unit', async () => {
    const onChange = jest.fn();
    const items: RecipeIngredient[] = [
      { id: 'i1', customName: 'Tomate', quantity: 3, unit: 'unit' },
    ];
    await renderWithProviders(
      <IngredientsEditor ingredients={items} onChange={onChange} locale="en" />,
    );
    await fireEvent.press(screen.getByTestId('ingredients-editor-add'));
    await fireEvent.changeText(screen.getByTestId('ingredient-sheet-search'), 'tomato');
    await fireEvent.press(screen.getByTestId('ingredient-sheet-option-tomato'));
    await fireEvent.changeText(screen.getByTestId('ingredient-sheet-quantity'), '4');
    await fireEvent.press(screen.getByTestId('ingredient-sheet-unit-field'));
    await fireEvent.press(screen.getByTestId('ingredient-sheet-unit-option-g'));
    await fireEvent.press(screen.getByTestId('ingredient-sheet-submit'));
    // unit vs g — unconvertible, only separate/cancel offered.
    expect(screen.getByTestId('ingredients-editor-duplicate')).toBeTruthy();
    expect(screen.queryByTestId('ingredients-editor-duplicate-sum')).toBeNull();
    await fireEvent.press(screen.getByTestId('ingredients-editor-duplicate-separate'));
    expect(onChange).toHaveBeenCalledWith([
      ...items,
      expect.objectContaining({ ingredientId: 'tomato', quantity: 4, unit: 'g' }),
    ]);
  });

  it('treats plural and singular prep notes as the same note', async () => {
    const onChange = jest.fn();
    const items: RecipeIngredient[] = [
      { id: 'i1', ingredientId: 'tomato', quantity: 3, unit: 'unit', note: 'secos' },
    ];
    await renderWithProviders(
      <IngredientsEditor ingredients={items} onChange={onChange} locale="en" />,
    );
    await fireEvent.press(screen.getByTestId('ingredients-editor-add'));
    await fireEvent.changeText(screen.getByTestId('ingredient-sheet-search'), 'tomato');
    await fireEvent.press(screen.getByTestId('ingredient-sheet-option-tomato'));
    await fireEvent.changeText(screen.getByTestId('ingredient-sheet-quantity'), '4');
    await fireEvent.press(screen.getByTestId('ingredient-sheet-unit-field'));
    await fireEvent.press(screen.getByTestId('ingredient-sheet-unit-option-unit'));
    await fireEvent.changeText(screen.getByTestId('ingredient-sheet-note'), 'Seco');
    await fireEvent.press(screen.getByTestId('ingredient-sheet-submit'));
    // "secos" ≡ "seco" — same normalized note → collision prompt.
    expect(screen.getByTestId('ingredients-editor-duplicate')).toBeTruthy();
    await fireEvent.press(screen.getByTestId('ingredients-editor-duplicate-sum'));
    expect(onChange).toHaveBeenCalledWith([{ ...items[0], quantity: 7 }]);
  });

  it('matches plural custom names against catalog labels', async () => {
    const onChange = jest.fn();
    const items: RecipeIngredient[] = [
      { id: 'i1', ingredientId: 'tomato', quantity: 3, unit: 'unit' },
    ];
    await renderWithProviders(
      <IngredientsEditor ingredients={items} onChange={onChange} locale="en" />,
    );
    await fireEvent.press(screen.getByTestId('ingredients-editor-add'));
    await fireEvent.press(screen.getByTestId('ingredient-sheet-custom'));
    await fireEvent.changeText(screen.getByTestId('ingredient-sheet-custom-name'), 'Tomates');
    await fireEvent.changeText(screen.getByTestId('ingredient-sheet-quantity'), '4');
    await fireEvent.press(screen.getByTestId('ingredient-sheet-unit-field'));
    await fireEvent.press(screen.getByTestId('ingredient-sheet-unit-option-unit'));
    await fireEvent.press(screen.getByTestId('ingredient-sheet-submit'));
    await fireEvent.press(screen.getByTestId('ingredients-editor-duplicate-sum'));
    expect(onChange).toHaveBeenCalledWith([{ ...items[0], quantity: 7 }]);
  });

  it('keeps distinct products separate — tomate frito vs tomate', async () => {
    const onChange = jest.fn();
    const items: RecipeIngredient[] = [
      { id: 'i1', ingredientId: 'tomato', quantity: 3, unit: 'unit' },
    ];
    await renderWithProviders(
      <IngredientsEditor ingredients={items} onChange={onChange} locale="en" />,
    );
    await fireEvent.press(screen.getByTestId('ingredients-editor-add'));
    await fireEvent.changeText(screen.getByTestId('ingredient-sheet-search'), 'tomate frito');
    await fireEvent.press(screen.getByTestId('ingredient-sheet-option-tomate-frito'));
    await fireEvent.changeText(screen.getByTestId('ingredient-sheet-quantity'), '200');
    await fireEvent.press(screen.getByTestId('ingredient-sheet-unit-field'));
    await fireEvent.press(screen.getByTestId('ingredient-sheet-unit-option-g'));
    await fireEvent.press(screen.getByTestId('ingredient-sheet-submit'));
    // Different product — no collision at all.
    expect(screen.queryByTestId('ingredients-editor-duplicate')).toBeNull();
    expect(onChange).toHaveBeenCalledWith([
      ...items,
      expect.objectContaining({ ingredientId: 'tomate-frito' }),
    ]);
  });

  it('merges an edited row into its twin and drops the edited id', async () => {
    const onChange = jest.fn();
    const items: RecipeIngredient[] = [
      { id: 'i1', ingredientId: 'egg', quantity: 4, unit: 'unit' },
      { id: 'i2', customName: 'Pimentón', quantity: 1, unit: 'tsp' },
    ];
    await renderWithProviders(
      <IngredientsEditor ingredients={items} onChange={onChange} locale="en" />,
    );
    // Edit Pimentón → re-pick egg with the same unit → collides with i1.
    await fireEvent.press(screen.getByTestId('ingredients-editor-edit-1'));
    await fireEvent.press(screen.getByTestId('ingredient-sheet-back'));
    await fireEvent.changeText(screen.getByTestId('ingredient-sheet-search'), 'egg');
    await fireEvent.press(screen.getByTestId('ingredient-sheet-option-egg'));
    await fireEvent.changeText(screen.getByTestId('ingredient-sheet-quantity'), '1');
    await fireEvent.press(screen.getByTestId('ingredient-sheet-unit-field'));
    await fireEvent.press(screen.getByTestId('ingredient-sheet-unit-option-unit'));
    await fireEvent.press(screen.getByTestId('ingredient-sheet-submit'));
    expect(screen.getByTestId('ingredients-editor-duplicate')).toBeTruthy();
    await fireEvent.press(screen.getByTestId('ingredients-editor-duplicate-sum'));
    expect(onChange).toHaveBeenCalledWith([{ ...items[0], quantity: 5 }]);
  });

  it('editing a row without changes never triggers the dialog (self excluded)', async () => {
    const onChange = jest.fn();
    await renderWithProviders(
      <IngredientsEditor ingredients={withEgg} onChange={onChange} locale="en" />,
    );
    await fireEvent.press(screen.getByTestId('ingredients-editor-edit-0'));
    await fireEvent.press(screen.getByTestId('ingredient-sheet-submit'));
    expect(screen.queryByTestId('ingredients-editor-duplicate')).toBeNull();
    expect(onChange).toHaveBeenCalledWith(withEgg);
  });
});
