import {
  Pressable,
  StyleSheet,
  View,
  type PressableProps,
  type StyleProp,
  type ViewStyle,
} from 'react-native';
import type { PropsWithChildren } from 'react';
import { useTheme } from '@/design-system/theme/ThemeProvider';
import { elevation, radii, spacing, states } from '@/design-system/tokens';

export interface CardProps extends PropsWithChildren {
  /** When provided, the card behaves as a single pressable region. */
  onPress?: PressableProps['onPress'];
  accessibilityLabel?: string;
  style?: StyleProp<ViewStyle>;
}

/**
 * Content container — surface, 16 px radius, minimal elevation.
 * With `onPress` it exposes button role + pressed feedback.
 */
export function Card({ children, onPress, accessibilityLabel, style }: CardProps) {
  const { colors } = useTheme();
  const base = [
    styles.base,
    elevation.card,
    { backgroundColor: colors.surface, borderColor: colors.border },
    style,
  ];

  if (!onPress) return <View style={base}>{children}</View>;

  return (
    <Pressable
      onPress={onPress}
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel}
      style={({ pressed }) => [base, pressed && { opacity: states.pressedOpacity }]}
    >
      {children}
    </Pressable>
  );
}

const styles = StyleSheet.create({
  base: {
    borderRadius: radii.lg,
    borderWidth: StyleSheet.hairlineWidth,
    padding: spacing.lg,
  },
});
