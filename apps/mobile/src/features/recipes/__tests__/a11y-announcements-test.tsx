import { AccessibilityInfo } from 'react-native';
import { act, renderHook, screen } from '@testing-library/react-native';
import { renderWithProviders } from '@/test-utils/renderWithProviders';
import { FONT_LOAD_TIMEOUT_MS, useFontReadiness } from '@/design-system/fonts';
import { IngredientRow } from '../components/IngredientRow';
import { PreparationStep } from '../components/PreparationStep';
import { reorderAccessibility } from '../components/editor/DragHandle';
import type { RecipeIngredient } from '../data/demo-recipes';

jest.spyOn(AccessibilityInfo, 'announceForAccessibility').mockImplementation(() => {});

beforeEach(() => {
  jest.mocked(AccessibilityInfo.announceForAccessibility).mockClear();
});

describe('IngredientRow accessibility', () => {
  const entry: RecipeIngredient = {
    id: 'row-1',
    ingredientId: 'garlic',
    quantity: 2,
    unit: 'unit',
    note: 'minced',
  };

  it('announces name, quantity and note in one coherent label', async () => {
    await renderWithProviders(
      <IngredientRow
        entry={entry}
        servings={4}
        baseServings={4}
        prepared={false}
        onToggle={jest.fn()}
        locale="en-US"
      />,
    );
    const row = screen.getByTestId('ingredient-row-1');
    expect(row.props.accessibilityRole).toBe('checkbox');
    expect(row.props.accessibilityState).toEqual({ checked: false });
    expect(row.props.accessibilityLabel).toBe('Garlic, 2 cloves, minced');
    // The action goes in the hint — the label never repeats the state.
    expect(row.props.accessibilityHint).toBe('Mark prepared');
    expect(row.props.accessibilityLabel).not.toMatch(/prepared/i);
  });

  it('updates the hint when the row is already prepared', async () => {
    await renderWithProviders(
      <IngredientRow
        entry={entry}
        servings={4}
        baseServings={4}
        prepared
        onToggle={jest.fn()}
        locale="en-US"
      />,
    );
    const row = screen.getByTestId('ingredient-row-1');
    expect(row.props.accessibilityState).toEqual({ checked: true });
    expect(row.props.accessibilityHint).toBe('Unmark prepared');
  });

  it('omits quantity and note segments when absent', async () => {
    await renderWithProviders(
      <IngredientRow
        entry={{ id: 'row-2', customName: 'Mystery paste' }}
        servings={4}
        baseServings={4}
        prepared={false}
        onToggle={jest.fn()}
        locale="en-US"
      />,
    );
    expect(screen.getByTestId('ingredient-row-2').props.accessibilityLabel).toBe('Mystery paste');
  });
});

describe('PreparationStep accessibility', () => {
  const step = { id: 'st-1', heading: 'Soffritto', text: 'Chop the onion finely' };

  it('announces number, heading and instruction in one label', async () => {
    await renderWithProviders(
      <PreparationStep step={step} index={1} done={false} onToggle={jest.fn()} />,
    );
    const row = screen.getByTestId('step-st-1');
    expect(row.props.accessibilityRole).toBe('checkbox');
    expect(row.props.accessibilityState).toEqual({ checked: false });
    expect(row.props.accessibilityLabel).toBe('Step 2. Soffritto. Chop the onion finely');
    expect(row.props.accessibilityHint).toBe('Mark step done');
  });

  it('keeps the announcement coherent without a heading', async () => {
    await renderWithProviders(
      <PreparationStep
        step={{ id: 'st-2', text: 'Bring to a boil' }}
        index={0}
        done
        onToggle={jest.fn()}
      />,
    );
    const row = screen.getByTestId('step-st-2');
    expect(row.props.accessibilityLabel).toBe('Step 1. Bring to a boil');
    expect(row.props.accessibilityHint).toBe('Unmark step');
  });
});

describe('reorderAccessibility', () => {
  it('announces the resulting position after a move action', () => {
    const move = jest.fn();
    const props = reorderAccessibility([
      {
        name: 'moveUp',
        label: 'Move up',
        onPerform: move,
        announcement: 'Moved to position 2 of 5',
      },
    ]);
    props.onAccessibilityAction({ nativeEvent: { actionName: 'moveUp' } } as never);
    expect(move).toHaveBeenCalledTimes(1);
    expect(AccessibilityInfo.announceForAccessibility).toHaveBeenCalledWith(
      'Moved to position 2 of 5',
    );
  });

  it('ignores unknown action names safely', () => {
    const move = jest.fn();
    const props = reorderAccessibility([{ name: 'moveUp', label: 'Move up', onPerform: move }]);
    props.onAccessibilityAction({ nativeEvent: { actionName: 'nope' } } as never);
    expect(move).not.toHaveBeenCalled();
    expect(AccessibilityInfo.announceForAccessibility).not.toHaveBeenCalledWith(
      expect.stringContaining('position'),
    );
  });
});

describe('useFontReadiness', () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  it('resolves immediately when the font load already settled', async () => {
    const { result } = await renderHook(() => useFontReadiness(true));
    expect(result.current).toBe(true);
  });

  it('stays pending while the load is unresolved and under the bound', async () => {
    const { result } = await renderHook(() => useFontReadiness(false));
    expect(result.current).toBe(false);
    await act(async () => jest.advanceTimersByTimeAsync(FONT_LOAD_TIMEOUT_MS - 1));
    expect(result.current).toBe(false);
  });

  it('releases the startup gate once the bound elapses (never-resolving load)', async () => {
    const { result } = await renderHook(() => useFontReadiness(false));
    await act(async () => jest.advanceTimersByTimeAsync(FONT_LOAD_TIMEOUT_MS));
    expect(result.current).toBe(true);
  });

  it('accepts a late resolution after the timeout already released', async () => {
    const { result, rerender } = await renderHook(
      ({ resolved }: { resolved: boolean }) => useFontReadiness(resolved),
      { initialProps: { resolved: false } },
    );
    await act(async () => jest.advanceTimersByTimeAsync(FONT_LOAD_TIMEOUT_MS));
    expect(result.current).toBe(true);
    await rerender({ resolved: true });
    expect(result.current).toBe(true);
  });

  it('cleans up its timer on unmount during loading', async () => {
    const clearSpy = jest.spyOn(global, 'clearTimeout');
    const { unmount } = await renderHook(() => useFontReadiness(false));
    await unmount();
    expect(clearSpy).toHaveBeenCalled();
    clearSpy.mockRestore();
  });
});
