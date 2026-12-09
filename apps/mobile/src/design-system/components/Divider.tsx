import { StyleSheet, View, type StyleProp, type ViewStyle } from 'react-native';
import { useTheme } from '@/design-system/theme/ThemeProvider';
import { spacing } from '@/design-system/tokens';

export interface DividerProps {
  /** Vertical breathing room around the rule. Default: spacing.md. */
  margin?: keyof typeof spacing | number;
  style?: StyleProp<ViewStyle>;
}

/** Decorative hairline separator — uses the subtle border token. */
export function Divider({ margin = 'md', style }: DividerProps) {
  const { colors } = useTheme();
  const m = typeof margin === 'number' ? margin : spacing[margin];
  return (
    <View
      accessibilityElementsHidden
      importantForAccessibility="no"
      style={[styles.rule, { backgroundColor: colors.border, marginVertical: m }, style]}
    />
  );
}

const styles = StyleSheet.create({
  rule: { height: StyleSheet.hairlineWidth },
});
