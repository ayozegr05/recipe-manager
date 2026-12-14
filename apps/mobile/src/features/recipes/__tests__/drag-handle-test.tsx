import { fireEvent, screen } from '@testing-library/react-native';
import { StyleSheet } from 'react-native';
import { renderWithProviders } from '@/test-utils/renderWithProviders';
import { states } from '@/design-system/tokens';
import { DragHandle, DRAG_LONG_PRESS_MS } from '../components/editor/DragHandle';

function renderHandle() {
  const onDragStart = jest.fn();
  const onDragEnd = jest.fn();
  const moveUp = jest.fn();
  const moveDown = jest.fn();
  return renderWithProviders(
    <DragHandle
      label="Reorder step 1"
      onDragStart={onDragStart}
      onDragEnd={onDragEnd}
      actions={[
        { name: 'moveUp', label: 'Move up', onPerform: moveUp },
        { name: 'moveDown', label: 'Move down', onPerform: moveDown },
      ]}
      testID="grip"
    />,
  ).then(() => ({ onDragStart, onDragEnd, moveUp, moveDown }));
}

describe('DragHandle', () => {
  it('starts the drag only after a deliberate hold, and ends it on release', async () => {
    const { onDragStart, onDragEnd } = await renderHandle();
    const grip = screen.getByTestId('grip');
    // A hold is required — taps and scroll swipes never start a drag.
    expect(DRAG_LONG_PRESS_MS).toBeGreaterThanOrEqual(200);
    await fireEvent.press(grip);
    expect(onDragStart).not.toHaveBeenCalled();
    await fireEvent(grip, 'longPress');
    expect(onDragStart).toHaveBeenCalledTimes(1);
    expect(onDragEnd).not.toHaveBeenCalled();
    await fireEvent(grip, 'pressOut');
    expect(onDragEnd).toHaveBeenCalledTimes(1);
  });

  it('reorders via accessibility actions (the TalkBack path)', async () => {
    const { moveUp, moveDown } = await renderHandle();
    const grip = screen.getByTestId('grip');
    expect(grip.props.accessibilityActions.map((a: { name: string }) => a.name)).toEqual([
      'moveUp',
      'moveDown',
    ]);
    await fireEvent(grip, 'accessibilityAction', { nativeEvent: { actionName: 'moveUp' } });
    expect(moveUp).toHaveBeenCalledTimes(1);
    expect(moveDown).not.toHaveBeenCalled();
    await fireEvent(grip, 'accessibilityAction', { nativeEvent: { actionName: 'moveDown' } });
    expect(moveDown).toHaveBeenCalledTimes(1);
  });

  it('is a labelled button meeting the minimum touch target', async () => {
    await renderHandle();
    const grip = screen.getByRole('button', { name: 'Reorder step 1' });
    const style = StyleSheet.flatten(grip.props.style);
    expect(style.width).toBe(states.minTouchTarget);
    expect(style.height).toBe(states.minTouchTarget);
    expect(grip.props.accessibilityHint).toBeTruthy();
  });
});
