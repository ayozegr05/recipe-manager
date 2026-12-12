import { StyleSheet, View } from 'react-native';
import { useTheme } from '@/design-system/theme/ThemeProvider';
import { radii, spacing } from '@/design-system/tokens';
import { AppText } from '@/design-system/components';
import { useI18n } from '@/i18n';
import type { MessageKey } from '@/i18n/locales/en';

export interface StepIndicatorProps {
  /** Zero-based current step. */
  current: number;
  stepKeys: readonly MessageKey[];
  testID?: string;
}

/**
 * Progress indicator for the three-step editor: connected segments with
 * the current step filled, plus a localized "Step n of N · label"
 * announcement (the dots alone are decorative).
 */
export function StepIndicator({
  current,
  stepKeys,
  testID = 'step-indicator',
}: StepIndicatorProps) {
  const { colors } = useTheme();
  const { t } = useI18n();
  return (
    <View testID={testID}>
      <View
        style={styles.track}
        accessibilityRole="progressbar"
        accessibilityValue={{
          min: 0,
          max: stepKeys.length,
          now: current + 1,
          text: t('recipeEditor.stepCount', { current: current + 1, total: stepKeys.length }),
        }}
      >
        {stepKeys.map((_, i) => (
          <View
            key={i}
            style={[
              styles.segment,
              { backgroundColor: i <= current ? colors.primary : colors.surfaceSecondary },
            ]}
          />
        ))}
      </View>
      <AppText variant="caption" color="textSecondary" style={styles.label} accessible={false}>
        {t('recipeEditor.stepCount', { current: current + 1, total: stepKeys.length })} ·{' '}
        {t(stepKeys[current])}
      </AppText>
    </View>
  );
}

const styles = StyleSheet.create({
  track: { flexDirection: 'row', gap: spacing.xs },
  segment: { flex: 1, height: 4, borderRadius: radii.sm },
  label: { marginTop: spacing.xs },
});
