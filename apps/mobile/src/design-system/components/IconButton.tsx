import {
  Pressable,
  StyleSheet,
  type PressableProps,
  type StyleProp,
  type ViewStyle,
} from 'react-native';
import { useTheme } from '@/design-system/theme/ThemeProvider';
import { iconSizes, iconStrokeWidth, radii, states } from '@/design-system/tokens';
import type { ComponentType } from 'react';
import type { SvgProps } from 'react-native-svg';

export interface IconButtonProps extends Omit<PressableProps, 'style' | 'children'> {
  /** Lucide icon component (or any SvgProps-compatible component). */
  icon: ComponentType<SvgProps & { size?: number; strokeWidth?: number }>;
  /** Required: icon-only buttons must announce their purpose. */
  accessibilityLabel: string;
  size?: keyof typeof iconSizes;
  /** Semantic color for the icon. Default: 'primary'. */
  tone?: 'primary' | 'text' | 'textSecondary' | 'error';
  /** Explicit icon stroke color — overrides `tone` when set. */
  iconColor?: string;
  /** Explicit icon fill (e.g. a filled star); icons default to none. */
  iconFill?: string;
  /** Extra style while pressed (e.g. a highlight behind the icon). */
  pressedStyle?: StyleProp<ViewStyle>;
  style?: StyleProp<ViewStyle>;
}

/**
 * Icon-only action button with a guaranteed ≥44 px touch target.
 * `accessibilityLabel` is mandatory — icon-only controls have no text.
 */
export function IconButton({
  icon: Icon,
  accessibilityLabel,
  size = 'lg',
  tone = 'primary',
  iconColor,
  iconFill,
  disabled,
  accessibilityState,
  pressedStyle,
  style,
  ...rest
}: IconButtonProps) {
  const { colors } = useTheme();
  return (
    <Pressable
      {...rest}
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel}
      accessibilityState={{ disabled, ...accessibilityState }}
      disabled={disabled}
      style={({ pressed }) => [
        styles.base,
        pressed && !disabled && [{ opacity: states.pressedOpacity }, pressedStyle],
        disabled && { opacity: states.disabledOpacity },
        style,
      ]}
    >
      <Icon
        size={iconSizes[size]}
        strokeWidth={iconStrokeWidth}
        color={iconColor ?? colors[tone]}
        {...(iconFill != null ? { fill: iconFill } : {})}
      />
    </Pressable>
  );
}

const styles = StyleSheet.create({
  base: {
    width: states.minTouchTarget,
    height: states.minTouchTarget,
    borderRadius: radii.pill,
    alignItems: 'center',
    justifyContent: 'center',
  },
});
