import { fireEvent, screen } from '@testing-library/react-native';
import { useState } from 'react';
import { renderWithProviders } from '@/test-utils/renderWithProviders';
import { StepsEditor } from '../components/editor/StepsEditor';
import type { RecipeStep } from '../data/demo-recipes';

// DragList relies on PanResponder internals — render rows statically.
jest.mock('react-native-draglist', () => {
  const { View } = jest.requireActual('react-native');
  return function MockDragList(props: {
    data: { id: string }[];
    renderItem: (info: {
      item: { id: string };
      index: number;
      isActive: boolean;
      onDragStart: () => void;
      onDragEnd: () => void;
    }) => React.ReactNode;
  }) {
    return (
      <View>
        {props.data.map((item, index) =>
          props.renderItem({
            item,
            index,
            isActive: false,
            onDragStart: jest.fn(),
            onDragEnd: jest.fn(),
          }),
        )}
      </View>
    );
  };
});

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

  it('moves a step down via the accessible arrow — ids stay with their step', async () => {
    await renderWithProviders(<Harness initial={twoSteps} />);
    await fireEvent.press(screen.getByTestId('steps-editor-down-0'));
    expect(screen.getByTestId('steps-editor-text-0')).toHaveProp('value', 'Segundo');
    expect(screen.getByTestId('steps-editor-text-1')).toHaveProp('value', 'Primero');
  });

  it('moves a step up via the accessible arrow', async () => {
    await renderWithProviders(<Harness initial={twoSteps} />);
    await fireEvent.press(screen.getByTestId('steps-editor-up-1'));
    expect(screen.getByTestId('steps-editor-text-0')).toHaveProp('value', 'Segundo');
  });

  it('disables the arrow at the list edges', async () => {
    await renderWithProviders(<Harness initial={twoSteps} />);
    await fireEvent.press(screen.getByTestId('steps-editor-up-0'));
    await fireEvent.press(screen.getByTestId('steps-editor-down-1'));
    // Out-of-range moves are no-ops — order unchanged.
    expect(screen.getByTestId('steps-editor-text-0')).toHaveProp('value', 'Primero');
    expect(screen.getByTestId('steps-editor-text-1')).toHaveProp('value', 'Segundo');
  });

  it('surfaces the validation error', async () => {
    await renderWithProviders(
      <StepsEditor steps={[]} onChange={jest.fn()} error="Steps required" />,
    );
    expect(screen.getByTestId('steps-editor-error')).toHaveTextContent('Steps required');
  });
});
