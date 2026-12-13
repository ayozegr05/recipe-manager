import { act, fireEvent, screen } from '@testing-library/react-native';
import { useState } from 'react';
import { renderWithProviders } from '@/test-utils/renderWithProviders';
import { StepsEditor } from '../components/editor/StepsEditor';
import type { RecipeStep } from '../data/demo-recipes';

let mockUuidCounter = 0;
jest.mock('expo-crypto', () => ({ randomUUID: () => `new-${++mockUuidCounter}` }));
// eslint-disable-next-line @typescript-eslint/no-require-imports
jest.mock('react-native-reanimated', () => require('@/test-utils/reanimated-mock'));
// eslint-disable-next-line @typescript-eslint/no-require-imports
jest.mock('react-native-gesture-handler', () => require('@/test-utils/gesture-handler-mock'));

import { __gestureRegistry } from '@/test-utils/gesture-handler-mock';

function Harness({ initial }: { initial: RecipeStep[] }) {
  const [steps, setSteps] = useState(initial);
  return <StepsEditor steps={steps} onChange={setSteps} />;
}

const twoSteps: RecipeStep[] = [
  { id: 'a', text: 'Primero' },
  { id: 'b', text: 'Segundo' },
];

/** The captured pan-gesture config — drives the RNGH pipeline in tests. */
const pan = () => __gestureRegistry.pan as Record<string, (e: object) => void>;

const touch = () => ({ handlerTag: 1, allTouches: [], changedTouches: [] });
const move = (dy: number, absY: number) => ({
  handlerTag: 1,
  translationY: dy,
  absoluteY: absY,
  x: 0,
  y: 0,
});

/** Arm → activate → move; mirrors a real grip long-press + pan. */
async function driveDragToMove() {
  await act(async () => {
    pan().onTouchesMove(touch());
    pan().onActivate(touch());
    pan().onUpdate(move(120, 200));
  });
}

describe('StepsEditor', () => {
  beforeEach(() => {
    mockUuidCounter = 0;
  });

  it('blocks adding a new step while an empty one exists', async () => {
    await renderWithProviders(<Harness initial={[{ id: 'a', text: 'Primero' }]} />);
    await fireEvent.press(screen.getByTestId('steps-editor-add')); // creates row 1 (empty)
    await fireEvent.press(screen.getByTestId('steps-editor-add')); // blocked
    expect(screen.getByTestId('steps-editor-empty-warning')).toBeTruthy();
    expect(screen.queryByTestId('steps-editor-row-2')).toBeNull();
    // Filling the empty step unblocks the add action.
    await fireEvent.changeText(screen.getByTestId('steps-editor-text-1'), 'Segundo');
    await fireEvent.press(screen.getByTestId('steps-editor-add'));
    expect(screen.getByTestId('steps-editor-row-2')).toBeTruthy();
  });

  it('treats whitespace-only steps as empty for the add guard', async () => {
    await renderWithProviders(<Harness initial={[{ id: 'a', text: '   ' }]} />);
    await fireEvent.press(screen.getByTestId('steps-editor-add'));
    expect(screen.getByTestId('steps-editor-empty-warning')).toBeTruthy();
    expect(screen.queryByTestId('steps-editor-row-1')).toBeNull();
  });

  it('renders numbered steps and edits text', async () => {
    await renderWithProviders(<Harness initial={twoSteps} />);
    expect(screen.getByTestId('steps-editor-num-0')).toHaveTextContent('Step 1');
    expect(screen.getByTestId('steps-editor-num-1')).toHaveTextContent('Step 2');
    await fireEvent.changeText(screen.getByTestId('steps-editor-text-0'), 'Picar');
    expect(screen.getByTestId('steps-editor-text-0')).toHaveProp('value', 'Picar');
  });

  it('adds a step with a fresh stable id and autofocuses its field', async () => {
    await renderWithProviders(<Harness initial={twoSteps} />);
    await fireEvent.press(screen.getByTestId('steps-editor-add'));
    expect(screen.getByTestId('steps-editor-num-2')).toHaveTextContent('Step 3');
    const input = screen.getByTestId('steps-editor-text-2');
    // autoFocus opens/keeps the keyboard and reveal() scrolls the new
    // card into view — no manual scroll needed after tapping add.
    expect(input).toHaveProp('autoFocus', true);
    await fireEvent(input, 'focus');
    // Focusing consumed the flag — other rows never take it.
    expect(screen.getByTestId('steps-editor-text-0')).toHaveProp('autoFocus', false);
    expect(screen.getByTestId('steps-editor-text-2')).toHaveProp('autoFocus', false);
  });

  it('removes a step and renumbers', async () => {
    await renderWithProviders(<Harness initial={twoSteps} />);
    await fireEvent.press(screen.getByTestId('steps-editor-remove-0'));
    expect(screen.queryByTestId('steps-editor-text-1')).toBeNull();
    expect(screen.getByTestId('steps-editor-num-0')).toHaveTextContent('Step 1');
  });

  it('shows no up/down arrows — reordering is by grip + accessibility actions', async () => {
    await renderWithProviders(<Harness initial={twoSteps} />);
    expect(screen.queryByTestId('steps-editor-up-0')).toBeNull();
    expect(screen.queryByTestId('steps-editor-down-0')).toBeNull();
    expect(screen.getByTestId('steps-editor-grip-0')).toBeTruthy();
    expect(screen.getByTestId('steps-editor-grip-1')).toBeTruthy();
  });

  it('exposes move actions only where a move is possible', async () => {
    await renderWithProviders(<Harness initial={twoSteps} />);
    const names = (id: string) =>
      screen.getByTestId(id).props.accessibilityActions.map((a: { name: string }) => a.name);
    expect(names('steps-editor-grip-0')).toEqual(['moveDown']);
    expect(names('steps-editor-grip-1')).toEqual(['moveUp']);
  });

  it('moves a step via the accessibility action — ids stay with their step', async () => {
    await renderWithProviders(<Harness initial={twoSteps} />);
    await fireEvent(screen.getByTestId('steps-editor-grip-0'), 'accessibilityAction', {
      nativeEvent: { actionName: 'moveDown' },
    });
    expect(screen.getByTestId('steps-editor-text-0')).toHaveProp('value', 'Segundo');
    expect(screen.getByTestId('steps-editor-text-1')).toHaveProp('value', 'Primero');
    // Numbering follows position, content travels with its step.
    expect(screen.getByTestId('steps-editor-num-0')).toHaveTextContent('Step 1');
    await fireEvent(screen.getByTestId('steps-editor-grip-1'), 'accessibilityAction', {
      nativeEvent: { actionName: 'moveUp' },
    });
    expect(screen.getByTestId('steps-editor-text-0')).toHaveProp('value', 'Primero');
  });

  it('reorders via the bounded drag keeping ids and text', async () => {
    const onChange = jest.fn();
    await renderWithProviders(<StepsEditor steps={twoSteps} onChange={onChange} />);
    // Long-press arms the drag; the container pan then activates, tracks
    // the move and the finalize drops the row onto its target slot.
    await fireEvent(screen.getByTestId('steps-editor-grip-0'), 'longPress');
    await act(async () => {
      pan().onTouchesMove(touch());
      pan().onActivate(touch());
      pan().onUpdate(move(120, 200)); // dy = 120 → past row 1
      pan().onFinalize({ handlerTag: 1, canceled: false });
    });
    // The floating row settles into its slot before the reorder commits.
    await act(async () => new Promise((r) => setTimeout(r, 200)));
    expect(onChange).toHaveBeenCalledWith([
      { id: 'b', text: 'Segundo' },
      { id: 'a', text: 'Primero' },
    ]);
  });

  it('a cancelled gesture applies no reorder', async () => {
    const onChange = jest.fn();
    await renderWithProviders(<StepsEditor steps={twoSteps} onChange={onChange} />);
    await fireEvent(screen.getByTestId('steps-editor-grip-0'), 'longPress');
    await driveDragToMove();
    // The gesture was cancelled mid-drag — the list settles back without
    // committing the half-finished move.
    await act(async () => {
      pan().onFinalize({ handlerTag: 1, canceled: true });
    });
    // Wait out the settle — the floating clone unmounts, restoring the
    // single text-0 in the tree.
    await act(async () => new Promise((r) => setTimeout(r, 200)));
    expect(onChange).not.toHaveBeenCalled();
    expect(screen.getByTestId('steps-editor-text-0')).toHaveProp('value', 'Primero');
  });

  it('keeps the gesture dormant without an armed drag', async () => {
    const onChange = jest.fn();
    await renderWithProviders(<StepsEditor steps={twoSteps} onChange={onChange} />);
    // No long-press — a stray touch move must not activate the pan.
    await act(async () => {
      pan().onTouchesMove(touch());
      pan().onUpdate(move(120, 200));
      pan().onFinalize({ handlerTag: 1, canceled: false });
    });
    expect(onChange).not.toHaveBeenCalled();
  });

  it('surfaces the validation error', async () => {
    await renderWithProviders(
      <StepsEditor steps={[]} onChange={jest.fn()} error="Steps required" />,
    );
    expect(screen.getByTestId('steps-editor-error')).toHaveTextContent('Steps required');
  });
});
