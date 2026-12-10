import { Check } from 'lucide-react-native';
import {
  Pressable,
  StyleSheet,
  type PressableProps,
  type StyleProp,
  type ViewStyle,
} from 'react-native';
import { useTheme } from '@/design-system/theme/ThemeProvider';
import { iconSizes, iconStrokeWidth, radii, spacing, states } from '@/design-system/tokens';
import { AppText } from './AppText';

export interface ChipProps extends Omit<PressableProps, 'style' | 'children'> {
  label: string;
  selected?: boolean;
  style?: StyleProp<ViewStyle>;
}

/**
 * Pill-shaped filter/select chip meeting the 44 px minimum touch
 * target. Selected state uses a visible check indicator AND a checkable
 * accessibility state — selection is never communicated by color alone.
 */
export function Chip({ label, selected = false, disabled, style, ...rest }: ChipProps) {
  const { colors } = useTheme();
  return (
    <Pressable
      {...rest}
      accessibilityRole="button"
      accessibilityState={{ selected, disabled }}
      disabled={disabled}
      style={({ pressed }) => [
        styles.base,
        {
          backgroundColor: selected ? colors.surfaceSecondary : colors.surface,
          borderColor: selected ? colors.primary : colors.borderStrong,
        },
        pressed && !disabled && { opacity: states.pressedOpacity },
        disabled && { opacity: states.disabledOpacity },
        style,
      ]}
    >
      {selected ? (
        <Check
          size={iconSizes.sm}
          strokeWidth={iconStrokeWidth}
          color={colors.primary}
          style={styles.check}
        />
      ) : null}
      <AppText variant="label" color={selected ? 'primary' : 'text'}>
        {label}
      </AppText>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  base: {
    minHeight: states.minTouchTarget,
    borderRadius: radii.pill,
    borderWidth: 1,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: spacing.xs,
    paddingHorizontal: spacing.lg,
    paddingVertical: spacing.xs,
    alignSelf: 'flex-start',
  },
  check: { marginRight: -spacing.xxs },
});
