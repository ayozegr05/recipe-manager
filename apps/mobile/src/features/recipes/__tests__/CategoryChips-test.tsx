import { act, fireEvent, screen } from '@testing-library/react-native';
import { ScrollView, StyleSheet } from 'react-native';
import { renderWithProviders } from '@/test-utils/renderWithProviders';
import { spacing } from '@/design-system/tokens';
import { CategoryChips } from '../components/CategoryChips';

function viewWidth(width: number) {
  return fireEvent(screen.getByTestId('category-chips'), 'layout', {
    nativeEvent: { layout: { width } },
  });
}

function chipLayout(id: string, x: number, width: number) {
  return fireEvent(screen.getByTestId(`category-chip-${id}`), 'layout', {
    nativeEvent: { layout: { x, width } },
  });
}

function userScroll(x: number) {
  return fireEvent.scroll(screen.getByTestId('category-chips'), {
    nativeEvent: { contentOffset: { x } },
  });
}

describe('CategoryChips', () => {
  it('pins the row out of the flex distribution (clip/gap regression)', async () => {
    await renderWithProviders(<CategoryChips selected={undefined} onSelect={jest.fn()} />);
    const style = StyleSheet.flatten(screen.getByTestId('category-chips').props.style);
    expect(style.flexGrow).toBe(0);
    expect(style.flexShrink).toBe(0);
  });

  it('scrolls a selected chip cut off on the right into view', async () => {
    const spy = jest.spyOn(ScrollView.prototype, 'scrollTo');
    await renderWithProviders(<CategoryChips selected="desserts" onSelect={jest.fn()} />);
    await act(async () => {
      await viewWidth(348);
      await chipLayout('desserts', 420, 90); // right edge at 510 > 348
    });
    expect(spy).toHaveBeenCalledWith({
      x: 510 - 348 + spacing.lg,
      animated: true,
    });
    spy.mockRestore();
  });

  it('does NOT scroll when the selected chip is already fully visible', async () => {
    const spy = jest.spyOn(ScrollView.prototype, 'scrollTo');
    await renderWithProviders(<CategoryChips selected="mains" onSelect={jest.fn()} />);
    await act(async () => {
      await viewWidth(348);
      await chipLayout('mains', 40, 80); // fully inside [0, 348]
    });
    expect(spy).not.toHaveBeenCalled();
    spy.mockRestore();
  });

  it('scrolls a selected chip cut off on the left back into view', async () => {
    const spy = jest.spyOn(ScrollView.prototype, 'scrollTo');
    await renderWithProviders(<CategoryChips selected="mains" onSelect={jest.fn()} />);
    await act(async () => {
      await viewWidth(348);
      await userScroll(200); // user had scrolled the row right
      await chipLayout('mains', 40, 80); // left edge 40 < 200 → off-screen
    });
    expect(spy).toHaveBeenCalledWith({ x: 40 - spacing.lg, animated: true });
    spy.mockRestore();
  });

  it('scrolls back to the start when the filter clears to All', async () => {
    const spy = jest.spyOn(ScrollView.prototype, 'scrollTo');
    const { rerender } = await renderWithProviders(
      <CategoryChips selected="mains" onSelect={jest.fn()} />,
    );
    await act(async () => {
      await userScroll(120);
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
