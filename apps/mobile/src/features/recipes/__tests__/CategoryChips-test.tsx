import { act, fireEvent, screen } from '@testing-library/react-native';
import { ScrollView, StyleSheet } from 'react-native';
import { renderWithProviders } from '@/test-utils/renderWithProviders';
import { spacing } from '@/design-system/tokens';
import { CategoryChips } from '../components/CategoryChips';

function layOutChip(id: string, x: number) {
  return fireEvent(screen.getByTestId(`category-chip-${id}`), 'layout', {
    nativeEvent: { layout: { x } },
  });
}

describe('CategoryChips', () => {
  it('pins the row out of the flex distribution (clip/gap regression)', async () => {
    await renderWithProviders(<CategoryChips selected={undefined} onSelect={jest.fn()} />);
    const style = StyleSheet.flatten(screen.getByTestId('category-chips').props.style);
    expect(style.flexGrow).toBe(0);
    expect(style.flexShrink).toBe(0);
  });

  it('scrolls the selected chip into view — deep-link filter case', async () => {
    const spy = jest.spyOn(ScrollView.prototype, 'scrollTo');
    await renderWithProviders(<CategoryChips selected="desserts" onSelect={jest.fn()} />);
    await act(async () => {
      await layOutChip('desserts', 420);
    });
    expect(spy).toHaveBeenCalledWith({ x: 420 - spacing.lg, animated: true });
    spy.mockRestore();
  });

  it('scrolls back to the start when the filter clears to All', async () => {
    const spy = jest.spyOn(ScrollView.prototype, 'scrollTo');
    const { rerender } = await renderWithProviders(
      <CategoryChips selected="mains" onSelect={jest.fn()} />,
    );
    await act(async () => {
      rerender(<CategoryChips selected={undefined} onSelect={jest.fn()} />);
    });
    expect(spy).toHaveBeenCalledWith({ x: 0, animated: true });
    spy.mockRestore();
  });

  it('reports selections by stable id, not label', async () => {
    const onSelect = jest.fn();
    await renderWithProviders(<CategoryChips selected={undefined} onSelect={onSelect} />);
    await fireEvent.press(screen.getByText('Soups & salads'));
    expect(onSelect).toHaveBeenCalledWith('soups-salads');
  });
});
