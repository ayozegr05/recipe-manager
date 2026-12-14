import { StyleSheet, View } from 'react-native';
import { PartyPopper, RotateCcw } from 'lucide-react-native';
import { useTheme } from '@/design-system/theme/ThemeProvider';
import { iconSizes, iconStrokeWidth, radii, spacing } from '@/design-system/tokens';
import { AppText, IconButton, ProgressBar } from '@/design-system/components';
import { useI18n } from '@/i18n';
import type { RecipeStep } from '../data/demo-recipes';
import { PreparationStep } from './PreparationStep';

export interface PreparationListProps {
  steps: readonly RecipeStep[];
  doneStepIds: ReadonlySet<string>;
  onToggle: (stepId: string) => void;
  onReset: () => void;
}

/**
 * Ordered steps section — header with done/total count + reset, numbered
 * rows, and a localized celebration message once every step is checked.
 */
export function PreparationList({ steps, doneStepIds, onToggle, onReset }: PreparationListProps) {
  const { colors } = useTheme();
  const { t } = useI18n();
  const done = steps.filter((step) => doneStepIds.has(step.id)).length;
  const allDone = steps.length > 0 && done === steps.length;

  return (
    <View style={styles.section} testID="preparation-list">
      <View style={styles.header}>
        <AppText variant="heading" style={styles.title} accessibilityRole="header">
          {t('recipeDetail.steps')}
        </AppText>
        <View style={styles.headerRight}>
          <AppText variant="caption" color="textSecondary" testID="steps-progress">
            {t('recipeDetail.progress', { done, total: steps.length })}
          </AppText>
          <IconButton
            icon={RotateCcw}
            accessibilityLabel={`${t('recipeDetail.reset')} — ${t('recipeDetail.steps')}`}
            tone="textSecondary"
            onPress={onReset}
            disabled={done === 0}
            testID="steps-reset"
          />
        </View>
      </View>
      <AppText variant="caption" color="textSecondary" testID="steps-hint">
        {t('recipeDetail.stepsHint')}
      </AppText>
      <ProgressBar value={done} total={steps.length} testID="steps-progressbar" />
      <View style={[styles.list, { borderTopColor: colors.border }]}>
        {steps.map((step, index) => (
          <PreparationStep
            key={step.id}
            step={step}
            index={index}
            done={doneStepIds.has(step.id)}
            onToggle={onToggle}
          />
        ))}
      </View>
      {allDone && (
        <View
          style={[
            styles.allDone,
            { backgroundColor: colors.surfaceSecondary, borderRadius: radii.md },
          ]}
          testID="steps-all-done"
        >
          <PartyPopper size={iconSizes.md} strokeWidth={iconStrokeWidth} color={colors.primary} />
          <AppText variant="label" style={styles.allDoneText}>
            {t('recipeDetail.allDone')}
          </AppText>
        </View>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  section: { gap: spacing.xs },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  title: { flexShrink: 1 },
  headerRight: { flexDirection: 'row', alignItems: 'center', gap: spacing.xs },
  list: { borderTopWidth: StyleSheet.hairlineWidth },
  allDone: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
    padding: spacing.md,
    marginTop: spacing.sm,
  },
  allDoneText: { flex: 1 },
});
