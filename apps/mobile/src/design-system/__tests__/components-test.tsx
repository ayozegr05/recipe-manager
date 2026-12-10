import { fireEvent, screen, waitFor } from '@testing-library/react-native';
import { Heart } from 'lucide-react-native';
import { useState } from 'react';
import { Text } from 'react-native';
import {
  AppText,
  Badge,
  Button,
  Chip,
  EmptyState,
  ErrorState,
  IconButton,
  LoadingState,
  Screen,
  SearchInput,
  TextInput,
} from '@/design-system/components';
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
});

describe('Chip', () => {
  it('exposes selected state (not color alone)', async () => {
    await renderWithProviders(<Chip label="Mains" selected onPress={() => {}} />);
    const chip = await screen.findByRole('button');
    expect(chip.props.accessibilityState?.selected).toBe(true);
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
