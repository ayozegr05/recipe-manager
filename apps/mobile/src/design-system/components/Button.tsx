import {
  ActivityIndicator,
  Pressable,
  StyleSheet,
  type PressableProps,
  type StyleProp,
  type ViewStyle,
} from 'react-native';
import { useTheme } from '@/design-system/theme/ThemeProvider';
import { iconSizes, iconStrokeWidth, radii, spacing, states } from '@/design-system/tokens';
import { AppText } from './AppText';
import type { ComponentType } from 'react';
import type { SvgProps } from 'react-native-svg';

export type ButtonVariant = 'primary' | 'secondary' | 'ghost' | 'danger';
export type ButtonSize = 'md' | 'lg';

export interface ButtonProps extends Omit<PressableProps, 'style' | 'children'> {
  title: string;
  variant?: ButtonVariant;
  size?: ButtonSize;
  /** Optional leading icon, tinted with the variant's text color. */
  icon?: ComponentType<SvgProps & { size?: number; strokeWidth?: number }>;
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
  icon: Icon,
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
        <>
          {Icon ? (
            <Icon
              size={iconSizes.sm}
              strokeWidth={iconStrokeWidth}
              color={palette.fg}
              style={styles.icon}
            />
          ) : null}
          <AppText variant="label" style={{ color: palette.fg }}>
            {title}
          </AppText>
        </>
      )}
    </Pressable>
  );
}

const styles = StyleSheet.create({
  base: {
    minHeight: states.minTouchTarget,
    borderRadius: radii.md,
    borderWidth: 1,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: spacing.lg,
    paddingVertical: spacing.sm,
  },
  icon: { marginRight: spacing.xs },
  lg: { minHeight: 52, paddingHorizontal: spacing.xl },
});
