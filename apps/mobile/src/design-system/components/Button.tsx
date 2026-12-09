import {
  ActivityIndicator,
  Pressable,
  StyleSheet,
  type PressableProps,
  type StyleProp,
  type ViewStyle,
} from 'react-native';
import { useTheme } from '@/design-system/theme/ThemeProvider';
import { radii, spacing, states } from '@/design-system/tokens';
import { AppText } from './AppText';

export type ButtonVariant = 'primary' | 'secondary' | 'ghost' | 'danger';
export type ButtonSize = 'md' | 'lg';

export interface ButtonProps extends Omit<PressableProps, 'style' | 'children'> {
  title: string;
  variant?: ButtonVariant;
  size?: ButtonSize;
  loading?: boolean;
  style?: StyleProp<ViewStyle>;
}

/**
 * Primary action control. States: default / pressed (opacity) /
 * disabled (reduced opacity + no events) / loading (spinner, blocks
 * presses). Always ≥44 px tall (minTouchTarget).
 */
export function Button({
  title,
  variant = 'primary',
  size = 'md',
  loading = false,
  disabled,
  style,
  accessibilityRole = 'button',
  ...rest
}: ButtonProps) {
  const { colors } = useTheme();
  const isDisabled = disabled || loading;

  const palette = {
    primary: { bg: colors.primary, fg: colors.onPrimary, border: colors.primary },
    secondary: {
      bg: colors.surfaceSecondary,
      fg: colors.text,
      border: colors.surfaceSecondary,
    },
    ghost: { bg: 'transparent', fg: colors.primary, border: colors.borderStrong },
    danger: { bg: colors.error, fg: colors.onError, border: colors.error },
  }[variant];

  return (
    <Pressable
      {...rest}
      accessibilityRole={accessibilityRole}
      accessibilityState={{ disabled: isDisabled, busy: loading }}
      disabled={isDisabled}
      style={({ pressed }) => [
        styles.base,
        size === 'lg' && styles.lg,
        {
          backgroundColor: palette.bg,
          borderColor: palette.border,
        },
        pressed && !isDisabled && { opacity: states.pressedOpacity },
        isDisabled && { opacity: states.disabledOpacity },
        style,
      ]}
    >
      {loading ? (
        <ActivityIndicator color={palette.fg} accessibilityLabel={title} />
      ) : (
        <AppText variant="label" style={{ color: palette.fg }}>
          {title}
        </AppText>
      )}
    </Pressable>
  );
}

const styles = StyleSheet.create({
  base: {
    minHeight: states.minTouchTarget,
    borderRadius: radii.md,
    borderWidth: 1,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: spacing.lg,
    paddingVertical: spacing.sm,
  },
  lg: { minHeight: 52, paddingHorizontal: spacing.xl },
});
