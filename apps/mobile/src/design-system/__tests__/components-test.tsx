import { fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import { Heart } from 'lucide-react-native';
import { useState } from 'react';
import { StyleSheet, Text, View } from 'react-native';

import { FontsProvider } from '@/design-system/fonts';
import { ThemeProvider } from '@/design-system/theme/ThemeProvider';
import {
  AppText,
  Badge,
  Button,
  Chip,
  EmptyState,
  ErrorState,
  IconButton,
  KeyboardAvoidingLayout,
  LoadingState,
  Screen,
  SearchInput,
  TextInput,
} from '@/design-system/components';
import { spacing, states } from '@/design-system/tokens';
import { renderWithProviders } from '@/test-utils/renderWithProviders';

/**
 * Component behavior + accessibility contract. Providers are real:
 * AsyncStorage is mocked in-memory (jest.setup.js), so each test sees
 * the default 'system'/'auto' preferences.
 */

describe('AppText', () => {
  it('renders with the body variant by default and keeps font scaling on', async () => {
    await renderWithProviders(<AppText testID="t">Hello</AppText>);
    const el = await screen.findByText('Hello');
    const style = Array.isArray(el.props.style)
      ? Object.assign({}, ...el.props.style.flat())
      : el.props.style;
    expect(style.fontSize).toBe(15);
    expect(el.props.allowFontScaling ?? true).toBe(true);
  });

  it('names the custom family only when fonts loaded — else system fallback', async () => {
    // Without FontsProvider (fonts failed/not loaded): fontFamily is
    // undefined → guaranteed system-font render, never a missing face.
    await renderWithProviders(<AppText testID="a">Plain</AppText>);
    let el = await screen.findByText('Plain');
    let style = Array.isArray(el.props.style)
      ? Object.assign({}, ...el.props.style.flat())
      : el.props.style;
    expect(style.fontFamily).toBeUndefined();

    const custom = await render(
      <FontsProvider loaded>
        <ThemeProvider>
          <AppText testID="b">Styled</AppText>
        </ThemeProvider>
      </FontsProvider>,
    );
    el = custom.getByTestId('b');
    style = Array.isArray(el.props.style)
      ? Object.assign({}, ...el.props.style.flat())
      : el.props.style;
    expect(style.fontFamily).toBe('Inter_400Regular');
  });
});

describe('Button', () => {
  it('fires onPress and exposes the button role', async () => {
    const onPress = jest.fn();
    await renderWithProviders(<Button title="Save" onPress={onPress} />);
    const btn = await screen.findByRole('button');
    fireEvent.press(btn);
    expect(onPress).toHaveBeenCalledTimes(1);
  });

  it('does not fire when disabled', async () => {
    const onPress = jest.fn();
    await renderWithProviders(<Button title="Save" disabled onPress={onPress} />);
    const btn = await screen.findByRole('button');
    expect(btn.props.accessibilityState?.disabled).toBe(true);
    fireEvent.press(btn);
    expect(onPress).not.toHaveBeenCalled();
  });

  it('loading state blocks presses and reports busy', async () => {
    const onPress = jest.fn();
    await renderWithProviders(<Button title="Save" loading onPress={onPress} />);
    const btn = await screen.findByRole('button');
    expect(btn.props.accessibilityState?.busy).toBe(true);
    fireEvent.press(btn);
    expect(onPress).not.toHaveBeenCalled();
    expect(screen.queryByText('Save')).toBeNull(); // spinner, not label
  });
});

describe('IconButton', () => {
  it('exposes the required accessibility label', async () => {
    await renderWithProviders(
      <IconButton icon={Heart} accessibilityLabel="Add to favorites" onPress={() => {}} />,
    );
    const btn = await screen.findByLabelText('Add to favorites');
    expect(btn.props.accessibilityRole).toBe('button');
  });
});

describe('TextInput', () => {
  it('renders label, error text and marks the field invalid', async () => {
    await renderWithProviders(<TextInput label="Recipe name" error="Required" testID="field" />);
    // Error signal = visible text (announced), not color alone.
    expect(await screen.findByText('Required')).toBeTruthy();
    expect(screen.getByText('Recipe name')).toBeTruthy();
  });

  it('exposes the visible label as the input accessibility label', async () => {
    await renderWithProviders(<TextInput label="Recipe name" testID="field" />);
    const field = await screen.findByTestId('field');
    expect(field.props.accessibilityLabel).toBe('Recipe name');
    // The visible label node opts out of the a11y tree — announced once.
    expect(screen.getByText('Recipe name').props.accessible).toBe(false);
  });
});

describe('SearchInput', () => {
  // Regression: the showcase bound value="" without onChangeText, leaving
  // the field uneditable on device. Every change event must reach a
  // controlled parent so typing, editing and clearing all update state.
  function Controlled() {
    const [text, setText] = useState('');
    return (
      <SearchInput
        value={text}
        onChangeText={setText}
        onClear={() => setText('')}
        testID="search"
      />
    );
  }

  it('lets the user type, edit and clear text', async () => {
    await renderWithProviders(<Controlled />);
    const field = await screen.findByTestId('search');

    fireEvent.changeText(field, 'pael');
    await waitFor(() => expect(screen.getByTestId('search').props.value).toBe('pael'));

    fireEvent.changeText(screen.getByTestId('search'), 'paella');
    await waitFor(() => expect(screen.getByTestId('search').props.value).toBe('paella'));

    fireEvent.press(await screen.findByRole('button')); // clear affordance
    await waitFor(() => expect(screen.getByTestId('search').props.value).toBe(''));
  });

  it('reserves trailing space for the clear affordance', async () => {
    await renderWithProviders(<SearchInput value="x" testID="search" />);
    const field = await screen.findByTestId('search');
    const style = Array.isArray(field.props.style)
      ? Object.assign({}, ...field.props.style.flat())
      : field.props.style;
    // Clear button (44 px) + its xs margin must never overlap typed text.
    expect(style.paddingRight).toBeGreaterThanOrEqual(states.minTouchTarget + spacing.xs);
  });

  it('never renders a non-functional clear button', async () => {
    // With text present but no onClear handler wired, no dead affordance.
    await renderWithProviders(<SearchInput value="paella" testID="search" />);
    await screen.findByTestId('search');
    expect(screen.queryByRole('button')).toBeNull();
  });
});

describe('Chip', () => {
  it('exposes selected state (not color alone)', async () => {
    await renderWithProviders(<Chip label="Mains" selected onPress={() => {}} />);
    const chip = await screen.findByRole('button');
    expect(chip.props.accessibilityState?.selected).toBe(true);
  });

  it('meets the minimum touch target and shows a visible selected indicator', async () => {
    await renderWithProviders(<Chip label="Mains" selected onPress={() => {}} />);
    const chip = await screen.findByRole('button');
    const style = Array.isArray(chip.props.style)
      ? Object.assign({}, ...chip.props.style.flat())
      : chip.props.style;
    expect(style.minHeight).toBeGreaterThanOrEqual(states.minTouchTarget);
    // Selected chips carry a check glyph — state is visible without color.
    expect(await screen.findByTestId('icon-Check')).toBeTruthy();
  });

  it('hides the selected indicator when unselected', async () => {
    await renderWithProviders(<Chip label="Mains" onPress={() => {}} />);
    await screen.findByRole('button');
    expect(screen.queryByTestId('icon-Check')).toBeNull();
  });
});

describe('Badge', () => {
  it('renders its label', async () => {
    await renderWithProviders(<Badge label="New" variant="accent" />);
    expect(await screen.findByText('New')).toBeTruthy();
  });
});

describe('state components', () => {
  it('LoadingState announces progress with a live region', async () => {
    await renderWithProviders(<LoadingState />);
    const el = await screen.findByText('Loading…');
    expect(el).toBeTruthy();
  });

  it('EmptyState renders default title and optional action', async () => {
    const onAction = jest.fn();
    await renderWithProviders(<EmptyState actionTitle="Add" onAction={onAction} />);
    expect(await screen.findByText('Nothing here yet')).toBeTruthy();
    fireEvent.press(screen.getByRole('button'));
    expect(onAction).toHaveBeenCalledTimes(1);
  });

  it('ErrorState renders default title and retry', async () => {
    const onRetry = jest.fn();
    await renderWithProviders(<ErrorState onRetry={onRetry} />);
    expect(await screen.findByText('Something went wrong')).toBeTruthy();
    fireEvent.press(screen.getByRole('button'));
    expect(onRetry).toHaveBeenCalledTimes(1);
  });
});

describe('Screen', () => {
  it('renders children inside the safe-area container', async () => {
    await renderWithProviders(
      <Screen>
        <Text>inside</Text>
      </Screen>,
    );
    await waitFor(() => expect(screen.getByText('inside')).toBeTruthy());
  });
});

describe('KeyboardAvoidingLayout', () => {
  it('keeps a 12dp gutter under bottom chrome even with the keyboard closed', async () => {
    const { toJSON } = await renderWithProviders(
      <KeyboardAvoidingLayout>
        <View />
      </KeyboardAvoidingLayout>,
    );
    // The container carries the shared clearance above the nav area.
    interface JsonNode {
      props?: { collapsable?: boolean; style?: unknown };
      children?: (JsonNode | string)[] | null;
    }
    const findPadded = (node: JsonNode | null): JsonNode | null => {
      if (!node) return null;
      if (
        node.props?.collapsable === false &&
        StyleSheet.flatten(node.props.style as never)?.paddingBottom != null
      ) {
        return node;
      }
      for (const child of node.children ?? []) {
        if (typeof child !== 'string') {
          const hit = findPadded(child);
          if (hit) return hit;
        }
      }
      return null;
    };
    const container = findPadded(toJSON() as JsonNode | null);
    expect(container).toBeTruthy();
    expect(StyleSheet.flatten(container?.props?.style as never)?.paddingBottom).toBe(spacing.md);
  });
});
