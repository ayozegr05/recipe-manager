import { Pressable, StyleSheet, View } from 'react-native';
import { Check } from 'lucide-react-native';
import { useTheme } from '@/design-system/theme/ThemeProvider';
import { iconSizes, iconStrokeWidth, spacing, states } from '@/design-system/tokens';
import { AppText } from '@/design-system/components';
import { useI18n } from '@/i18n';
import type { RecipeStep } from '../data/demo-recipes';

const BADGE = 28;

export interface PreparationStepProps {
  step: RecipeStep;
  /** 1-based position in the list. */
  index: number;
  done: boolean;
  onToggle: (stepId: string) => void;
}

/**
 * Ordered instruction row with a numbered badge that doubles as the
 * completion indicator — done steps swap the number for a check and dim
 * the text (shape + tone, not color alone). The whole row toggles, so
 * the target is comfortably above 44 px; order is never enforced.
 */
export function PreparationStep({ step, index, done, onToggle }: PreparationStepProps) {
  const { colors } = useTheme();
  const { t } = useI18n();

  return (
    <Pressable
      accessibilityRole="checkbox"
      accessibilityState={{ checked: done }}
      accessibilityLabel={`${done ? t('recipeDetail.stepUncheck') : t('recipeDetail.stepCheck')} ${index + 1}`}
      onPress={() => onToggle(step.id)}
      style={({ pressed }) => [
        styles.row,
        { minHeight: states.minTouchTarget },
        pressed && { opacity: states.pressedOpacity },
      ]}
      testID={`step-${step.id}`}
    >
      <View
        style={[
          styles.badge,
          {
            borderRadius: BADGE / 2,
            backgroundColor: done ? colors.primary : colors.surfaceSecondary,
          },
        ]}
      >
        {done ? (
          <Check size={iconSizes.sm} strokeWidth={iconStrokeWidth} color={colors.onPrimary} />
        ) : (
          <AppText variant="label" color="textSecondary" style={styles.badgeText}>
            {index + 1}
          </AppText>
        )}
      </View>
      <View style={styles.textBlock}>
        {step.heading && (
          <AppText variant="label" color={done ? 'textSecondary' : 'text'}>
            {step.heading}
          </AppText>
        )}
        <AppText variant="body" color={done ? 'textSecondary' : 'text'}>
          {step.text}
        </AppText>
      </View>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  row: {
    flexDirection: 'row',
    gap: spacing.md,
    paddingVertical: spacing.sm,
    alignItems: 'flex-start',
  },
  badge: {
    width: BADGE,
    height: BADGE,
    alignItems: 'center',
    justifyContent: 'center',
    marginTop: 2,
  },
  badgeText: { textAlign: 'center' },
  textBlock: { flex: 1, gap: 2 },
});
