import { act, fireEvent, screen } from '@testing-library/react-native';
import { useState } from 'react';
import { renderWithProviders } from '@/test-utils/renderWithProviders';
import { StepsEditor } from '../components/editor/StepsEditor';
import type { RecipeStep } from '../data/demo-recipes';

let mockUuidCounter = 0;
jest.mock('expo-crypto', () => ({ randomUUID: () => `new-${++mockUuidCounter}` }));

function Harness({ initial }: { initial: RecipeStep[] }) {
  const [steps, setSteps] = useState(initial);
  return <StepsEditor steps={steps} onChange={setSteps} />;
}

const twoSteps: RecipeStep[] = [
  { id: 'a', text: 'Primero' },
  { id: 'b', text: 'Segundo' },
];

/** Realistic touchHistory event for the responder flow (see PanResponder). */
const evt = (y: number, prevY: number, ts: number) =>
  ({
    nativeEvent: { touches: [{ pageX: 0, pageY: y }] },
    touchHistory: {
      mostRecentTimeStamp: ts,
      numberActiveTouches: 1,
      indexOfSingleActiveTouch: 0,
      touchBank: [
        {
          touchActive: true,
          currentPageX: 0,
          currentPageY: y,
          currentTimeStamp: ts,
          previousPageX: 0,
          previousPageY: prevY,
          previousTimeStamp: ts - 10,
        },
      ],
    },
  }) as never;

type ResponderHost = {
  props: Record<string, (e: never) => unknown>;
};

async function driveDragToMove(list: ResponderHost) {
  await act(async () => {
    list.props.onMoveShouldSetResponderCapture(evt(80, 75, 10));
    list.props.onMoveShouldSetResponder(evt(80, 75, 10));
    list.props.onResponderGrant(evt(80, 75, 10));
    list.props.onResponderMove(evt(200, 80, 20));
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
    // Long-press arms the drag; the list responder then tracks the move
    // and the release drops the row onto its target slot. PanResponder
    // maintains its own gestureState from touchHistory, so the simulated
    // move needs a realistic bank entry.
    await fireEvent(screen.getByTestId('steps-editor-grip-0'), 'longPress');
    const list = screen.getByTestId('steps-editor');
    await act(async () => {
      list.props.onMoveShouldSetResponderCapture(evt(80, 75, 10));
      expect(list.props.onMoveShouldSetResponder(evt(80, 75, 10))).toBe(true);
      list.props.onResponderGrant(evt(80, 75, 10));
      list.props.onResponderMove(evt(200, 80, 20)); // dy = 120 → past row 1
      list.props.onResponderRelease(evt(200, 200, 30));
    });
    expect(onChange).toHaveBeenCalledWith([
      { id: 'b', text: 'Segundo' },
      { id: 'a', text: 'Primero' },
    ]);
  });

  it('a terminated gesture cancels the drag — no reorder applied', async () => {
    const onChange = jest.fn();
    await renderWithProviders(<StepsEditor steps={twoSteps} onChange={onChange} />);
    await fireEvent(screen.getByTestId('steps-editor-grip-0'), 'longPress');
    const list = screen.getByTestId('steps-editor');
    await driveDragToMove(list);
    // The system stole the responder mid-drag — this is a cancel, so the
    // list settles back without committing the half-finished move.
    await act(async () => {
      list.props.onResponderTerminate(evt(200, 200, 30));
    });
    expect(onChange).not.toHaveBeenCalled();
    expect(screen.getByTestId('steps-editor-text-0')).toHaveProp('value', 'Primero');
  });

  it('clears the auto-scroll interval on unmount', async () => {
    const setSpy = jest.spyOn(globalThis, 'setInterval');
    const clearSpy = jest.spyOn(globalThis, 'clearInterval');
    try {
      const view = await renderWithProviders(<StepsEditor steps={twoSteps} onChange={jest.fn()} />);
      await fireEvent(screen.getByTestId('steps-editor-grip-0'), 'longPress');
      const list = screen.getByTestId('steps-editor');
      await driveDragToMove(list);
      // The move armed the auto-scroll ticker — unmount must kill it.
      const intervals = setSpy.mock.results.map((r: { value: unknown }) => r.value);
      expect(intervals.length).toBeGreaterThan(0);
      await act(async () => view.unmount());
      expect(clearSpy).toHaveBeenCalledWith(intervals[intervals.length - 1]);
    } finally {
      setSpy.mockRestore();
      clearSpy.mockRestore();
    }
  });

  it('surfaces the validation error', async () => {
    await renderWithProviders(
      <StepsEditor steps={[]} onChange={jest.fn()} error="Steps required" />,
    );
    expect(screen.getByTestId('steps-editor-error')).toHaveTextContent('Steps required');
  });
});
