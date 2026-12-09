import {
  Pressable,
  StyleSheet,
  type PressableProps,
  type StyleProp,
  type ViewStyle,
} from 'react-native';
import { useTheme } from '@/design-system/theme/ThemeProvider';
import { radii, spacing, states } from '@/design-system/tokens';
import { AppText } from './AppText';

export interface ChipProps extends Omit<PressableProps, 'style' | 'children'> {
  label: string;
  selected?: boolean;
  style?: StyleProp<ViewStyle>;
}

/**
 * Pill-shaped filter/select chip. Selected state uses surface +
 * primary border AND a checkable accessibility state — selection is
 * never communicated by color alone.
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
      <AppText variant="label" color={selected ? 'primary' : 'text'}>
        {label}
      </AppText>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  base: {
    minHeight: 36,
    borderRadius: radii.pill,
    borderWidth: 1,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: spacing.lg,
    paddingVertical: spacing.xs,
    alignSelf: 'flex-start',
  },
});
