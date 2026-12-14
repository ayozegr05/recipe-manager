import { AccessibilityInfo } from 'react-native';
import { act, fireEvent, renderHook, screen } from '@testing-library/react-native';
import { renderWithProviders } from '@/test-utils/renderWithProviders';
import { FONT_LOAD_TIMEOUT_MS, useFontReadiness } from '@/design-system/fonts';
import { IngredientRow } from '../components/IngredientRow';
import { PreparationStep } from '../components/PreparationStep';
import { reorderAccessibility } from '../components/editor/DragHandle';
import { reorderById } from '../lib/reorder';
import { StepsEditor } from '../components/editor/StepsEditor';
import type { RecipeIngredient, RecipeStep } from '../data/demo-recipes';

// eslint-disable-next-line @typescript-eslint/no-require-imports
jest.mock('react-native-reanimated', () => require('@/test-utils/reanimated-mock'));
// eslint-disable-next-line @typescript-eslint/no-require-imports
jest.mock('react-native-gesture-handler', () => require('@/test-utils/gesture-handler-mock'));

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
  it('announces the resulting position only after an accepted move', () => {
    const move = jest.fn().mockReturnValue(true);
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

  it('stays silent when the move is rejected — no misleading confirmation', () => {
    const move = jest.fn().mockReturnValue(false);
    const props = reorderAccessibility([
      {
        name: 'moveUp',
        label: 'Move up',
        onPerform: move,
        announcement: 'Moved to position 2 of 5',
      },
    ]);
    props.onAccessibilityAction({ nativeEvent: { actionName: 'moveUp' } } as never);
    // The action ran — only the announcement is withheld.
    expect(move).toHaveBeenCalledTimes(1);
    expect(AccessibilityInfo.announceForAccessibility).not.toHaveBeenCalled();
  });

  it('ignores unknown action names safely', () => {
    const move = jest.fn().mockReturnValue(true);
    const props = reorderAccessibility([{ name: 'moveUp', label: 'Move up', onPerform: move }]);
    props.onAccessibilityAction({ nativeEvent: { actionName: 'nope' } } as never);
    expect(move).not.toHaveBeenCalled();
    expect(AccessibilityInfo.announceForAccessibility).not.toHaveBeenCalledWith(
      expect.stringContaining('position'),
    );
  });
});

describe('reorderById', () => {
  const list = [
    { id: 'a', text: 'First' },
    { id: 'b', text: 'Second' },
    { id: 'c', text: 'Third' },
  ];

  it('moves an item one slot and preserves ids', () => {
    expect(reorderById(list, 'a', 1)?.map((i) => i.id)).toEqual(['b', 'a', 'c']);
    expect(reorderById(list, 'c', -1)?.map((i) => i.id)).toEqual(['a', 'c', 'b']);
  });

  it('rejects boundary moves instead of clamping', () => {
    expect(reorderById(list, 'a', -1)).toBeNull();
    expect(reorderById(list, 'c', 1)).toBeNull();
  });

  it('rejects missing or stale item ids', () => {
    expect(reorderById(list, 'ghost', 1)).toBeNull();
    expect(reorderById([], 'a', 1)).toBeNull();
  });
});

describe('StepsEditor reorder announcements', () => {
  const twoSteps: RecipeStep[] = [
    { id: 'a', text: 'Primero' },
    { id: 'b', text: 'Segundo' },
  ];

  it('announces the new position once a move is accepted', async () => {
    const onChange = jest.fn();
    await renderWithProviders(<StepsEditor steps={twoSteps} onChange={onChange} />);
    await fireEvent(screen.getByTestId('steps-editor-grip-0'), 'accessibilityAction', {
      nativeEvent: { actionName: 'moveDown' },
    });
    expect(onChange).toHaveBeenCalledWith([
      { id: 'b', text: 'Segundo' },
      { id: 'a', text: 'Primero' },
    ]);
    expect(AccessibilityInfo.announceForAccessibility).toHaveBeenCalledWith(
      'Moved to position 2 of 2',
    );
  });

  it('stays silent when the editor rejects the move (save in flight)', async () => {
    // onChange returning false mirrors patchDraft refusing during a save.
    await renderWithProviders(<StepsEditor steps={twoSteps} onChange={() => false} />);
    await fireEvent(screen.getByTestId('steps-editor-grip-0'), 'accessibilityAction', {
      nativeEvent: { actionName: 'moveDown' },
    });
    expect(AccessibilityInfo.announceForAccessibility).not.toHaveBeenCalled();
  });

  it('offers no out-of-range action at the boundary — and stays silent if one fires anyway', async () => {
    const onChange = jest.fn();
    await renderWithProviders(<StepsEditor steps={twoSteps} onChange={onChange} />);
    const firstGrip = screen.getByTestId('steps-editor-grip-0');
    expect(firstGrip.props.accessibilityActions.map((a: { name: string }) => a.name)).toEqual([
      'moveDown',
    ]);
    // A stale dispatch against the current fiber resolves nothing.
    await fireEvent(firstGrip, 'accessibilityAction', {
      nativeEvent: { actionName: 'moveUp' },
    });
    expect(onChange).not.toHaveBeenCalled();
    expect(AccessibilityInfo.announceForAccessibility).not.toHaveBeenCalled();
  });

  it('rejects a stale id silently — the guard lives in reorderById', async () => {
    // The same guard both editors call: an id that vanished mid-session
    // yields null, so `move` reports rejection and nothing is announced.
    expect(reorderById(twoSteps, 'deleted-step', 1)).toBeNull();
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
