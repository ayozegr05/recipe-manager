import { act, fireEvent, screen } from '@testing-library/react-native';
import { useState } from 'react';
import { lastDragListProps } from '@/test-utils/draglist';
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

  it('adds a step with a fresh stable id', async () => {
    await renderWithProviders(<Harness initial={twoSteps} />);
    await fireEvent.press(screen.getByTestId('steps-editor-add'));
    expect(screen.getByTestId('steps-editor-num-2')).toHaveTextContent('Step 3');
    expect(screen.getByTestId('steps-editor-text-2')).toBeTruthy();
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

  it('applies the drag-and-drop result (onReordered) keeping ids and text', async () => {
    const onChange = jest.fn();
    await renderWithProviders(<StepsEditor steps={twoSteps} onChange={onChange} />);
    await act(async () => {
      lastDragListProps().onReordered(0, 1);
    });
    expect(onChange).toHaveBeenCalledWith([
      { id: 'b', text: 'Segundo' },
      { id: 'a', text: 'Primero' },
    ]);
  });

  it('surfaces the validation error', async () => {
    await renderWithProviders(
      <StepsEditor steps={[]} onChange={jest.fn()} error="Steps required" />,
    );
    expect(screen.getByTestId('steps-editor-error')).toHaveTextContent('Steps required');
  });
});
