import { StyleSheet, View } from 'react-native';
import { Minus, Plus, Users } from 'lucide-react-native';
import { useTheme } from '@/design-system/theme/ThemeProvider';
import { iconSizes, iconStrokeWidth, radii, spacing } from '@/design-system/tokens';
import { AppText, IconButton } from '@/design-system/components';
import { useI18n } from '@/i18n';

export interface ServingSelectorProps {
  servings: number;
  minServings: number;
  maxServings: number;
  onDecrement: () => void;
  onIncrement: () => void;
}

/**
 * Bounded serving adjuster — decrement/increment IconButtons (44 px
 * targets) around the live count. Bounds come from the session hook;
 * hitting a bound disables the corresponding control rather than
 * silently clamping.
 */
export function ServingSelector({
  servings,
  minServings,
  maxServings,
  onDecrement,
  onIncrement,
}: ServingSelectorProps) {
  const { colors } = useTheme();
  const { t } = useI18n();

  return (
    <View
      style={[styles.row, { borderColor: colors.border, backgroundColor: colors.surface }]}
      testID="serving-selector"
    >
      <View style={styles.labelSide}>
        <Users
          size={iconSizes.md}
          strokeWidth={iconStrokeWidth}
          color={colors.textSecondary}
          accessible={false}
        />
        <AppText variant="label" style={styles.labelText}>
          {t('recipeDetail.servings')}
        </AppText>
      </View>
      <View style={styles.controls}>
        <IconButton
          icon={Minus}
          accessibilityLabel={t('recipeDetail.decreaseServing')}
          onPress={onDecrement}
          disabled={servings <= minServings}
          testID="serving-decrement"
        />
        <AppText
          variant="heading"
          style={styles.count}
          accessibilityLiveRegion="polite"
          testID="serving-count"
        >
          {servings}
        </AppText>
        <IconButton
          icon={Plus}
          accessibilityLabel={t('recipeDetail.increaseServing')}
          onPress={onIncrement}
          disabled={servings >= maxServings}
          testID="serving-increment"
        />
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    borderWidth: 1,
    borderRadius: radii.lg,
    paddingLeft: spacing.lg,
    paddingRight: spacing.xs,
    minHeight: 56,
  },
  labelSide: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
    flexShrink: 1,
  },
  // The label may wrap/shrink at large font scales instead of
  // squeezing the decrement/increment controls out of reach.
  labelText: { flexShrink: 1 },
  controls: { flexDirection: 'row', alignItems: 'center' },
  count: { minWidth: 40, textAlign: 'center' },
});
