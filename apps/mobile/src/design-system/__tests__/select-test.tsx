import { fireEvent, screen, within } from '@testing-library/react-native';
import { renderWithProviders } from '@/test-utils/renderWithProviders';
import { spacing, states } from '../tokens';
import { computePopoverLayout, Select } from '../components/Select';

const OPTION_HEIGHT = states.minTouchTarget;
const GAP = spacing.xs;
const EDGE = spacing.lg;

const options = [
  { value: 'a', label: 'Alpha' },
  { value: 'b', label: 'Beta' },
];

const anchor = (y: number, height = OPTION_HEIGHT) => ({ x: 0, y, width: 300, height });

describe('computePopoverLayout', () => {
  it('opens below the field when there is room', () => {
    const layout = computePopoverLayout(anchor(100), 800, 0, 4);
    expect(layout.placement).toBe('below');
    expect(layout.top).toBe(100 + OPTION_HEIGHT + GAP);
    expect(layout.bottom).toBeUndefined();
    // All four options visible — no internal scrolling needed.
    expect(layout.maxHeight).toBe(4 * OPTION_HEIGHT);
  });

  it('flips above when below cannot fit the list and above has more room', () => {
    const layout = computePopoverLayout(anchor(700), 800, 0, 5);
    expect(layout.placement).toBe('above');
    expect(layout.bottom).toBe(800 - 700 + GAP);
    expect(layout.top).toBeUndefined();
  });

  it('treats the keyboard as occupied space below', () => {
    const layout = computePopoverLayout(anchor(400), 800, 300, 5);
    expect(layout.placement).toBe('above');
  });

  it('caps the height so the list scrolls internally instead of overflowing', () => {
    const layout = computePopoverLayout(anchor(50), 300, 0, 8);
    expect(layout.placement).toBe('below');
    expect(layout.maxHeight).toBe(300 - (50 + OPTION_HEIGHT) - GAP - EDGE);
    expect(layout.maxHeight).toBeLessThan(8 * OPTION_HEIGHT);
  });

  it('keeps at least two options reachable even in tight space', () => {
    const layout = computePopoverLayout(anchor(100), 200, 0, 5);
    expect(layout.placement).toBe('above');
    expect(layout.maxHeight).toBe(2 * OPTION_HEIGHT);
  });
});

describe('Select — anchored popover', () => {
  it('marks the field expanded and shows the selected option with a check', async () => {
    await renderWithProviders(
      <Select label="Unit" value="a" options={options} onChange={jest.fn()} />,
    );
    expect(screen.getByTestId('select-field').props.accessibilityState.expanded).toBe(false);
    await fireEvent.press(screen.getByTestId('select-field'));
    expect(screen.getByTestId('select-field').props.accessibilityState.expanded).toBe(true);
    // Selected option: soft fill + check glyph — never color alone.
    // (lucide icons render as `icon-<Name>` under the jest mock.)
    const selected = screen.getByTestId('select-option-a');
    expect(selected.props.accessibilityState.selected).toBe(true);
    expect(within(selected).getByTestId('icon-Check')).toBeTruthy();
    expect(within(screen.getByTestId('select-option-b')).queryByTestId('icon-Check')).toBeNull();
  });

  it('selects an option and closes the popover', async () => {
    const onChange = jest.fn();
    await renderWithProviders(<Select label="Unit" options={options} onChange={onChange} />);
    await fireEvent.press(screen.getByTestId('select-field'));
    await fireEvent.press(screen.getByTestId('select-option-b'));
    expect(onChange).toHaveBeenCalledWith('b');
    expect(screen.queryByTestId('select-option-a')).toBeNull();
  });

  it('closes when tapping outside the list', async () => {
    await renderWithProviders(<Select label="Unit" options={options} onChange={jest.fn()} />);
    await fireEvent.press(screen.getByTestId('select-field'));
    expect(screen.getByTestId('select-option-a')).toBeTruthy();
    // The modal list marks itself accessibilityViewIsModal, so the
    // backdrop is intentionally hidden from the a11y tree — query it
    // with hidden elements included.
    await fireEvent.press(screen.getByTestId('select-backdrop', { includeHiddenElements: true }));
    expect(screen.queryByTestId('select-option-a')).toBeNull();
  });
});
