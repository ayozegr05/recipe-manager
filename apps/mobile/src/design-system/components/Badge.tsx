import { StyleSheet, View, type StyleProp, type ViewStyle } from 'react-native';
import { useTheme } from '@/design-system/theme/ThemeProvider';
import { radii, spacing } from '@/design-system/tokens';
import { AppText } from './AppText';

export interface BadgeProps {
  label: string;
  /** 'accent' = decorative pill; 'error' = destructive/status. */
  variant?: 'accent' | 'error' | 'neutral';
  style?: StyleProp<ViewStyle>;
}

/**
 * Non-interactive status pill. `accent` uses the approved AA pair
 * (accent bg + onAccent text ≥4.5:1 in both themes).
 */
export function Badge({ label, variant = 'neutral', style }: BadgeProps) {
  const { colors } = useTheme();
  const palette = {
    accent: { bg: colors.accent, fg: colors.onAccent },
    error: { bg: colors.error, fg: colors.onError },
    neutral: { bg: colors.surfaceSecondary, fg: colors.text },
  }[variant];

  return (
    <View style={[styles.base, { backgroundColor: palette.bg }, style]}>
      <AppText variant="caption" style={{ color: palette.fg }}>
        {label}
      </AppText>
    </View>
  );
}

const styles = StyleSheet.create({
  base: {
    borderRadius: radii.pill,
    paddingHorizontal: spacing.sm,
    paddingVertical: spacing.xxs,
    alignSelf: 'flex-start',
  },
});
