import { Pressable, StyleSheet, View } from 'react-native';
import { CheckSquare, Square } from 'lucide-react-native';
import { useTheme } from '@/design-system/theme/ThemeProvider';
import { iconSizes, iconStrokeWidth, radii, spacing, states } from '@/design-system/tokens';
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
 * Ordered instruction card — the whole card toggles (checkbox role).
 * The step NUMBER stays put on the left at all times; completion is
 * communicated by the explicit checkbox on the right plus a moderate
 * surface/border shift, so instructions stay fully readable — they are
 * never struck through. Order is never enforced.
 */
export function PreparationStep({ step, index, done, onToggle }: PreparationStepProps) {
  const { colors } = useTheme();
  const { t } = useI18n();
  const CheckIcon = done ? CheckSquare : Square;

  // One coherent announcement: step number + instruction. The done
  // state comes from accessibilityState.checked; the action is the hint.
  const stepLabel = [t('recipeDetail.stepLabel', { n: index + 1 }), step.heading, step.text]
    .filter(Boolean)
    .join('. ');

  return (
    <Pressable
      accessibilityRole="checkbox"
      accessibilityState={{ checked: done }}
      accessibilityLabel={stepLabel}
      accessibilityHint={done ? t('recipeDetail.stepUncheck') : t('recipeDetail.stepCheck')}
      onPress={() => onToggle(step.id)}
      style={({ pressed }) => [
        styles.row,
        {
          borderColor: done ? colors.primary : colors.border,
          backgroundColor: done ? colors.surfaceSecondary : colors.surface,
          minHeight: states.minTouchTarget,
        },
        pressed && { opacity: states.pressedOpacity },
      ]}
      testID={`step-${step.id}`}
    >
      <View
        style={[
          styles.badge,
          { borderRadius: BADGE / 2, backgroundColor: colors.surfaceSecondary },
          done && { backgroundColor: colors.primary },
        ]}
      >
        <AppText
          variant="label"
          color={done ? 'onPrimary' : 'textSecondary'}
          style={styles.badgeText}
        >
          {index + 1}
        </AppText>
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
      <View style={styles.check} testID={`step-${step.id}-check`} accessible={false}>
        <CheckIcon
          size={iconSizes.lg}
          strokeWidth={iconStrokeWidth}
          color={done ? colors.primary : colors.textSecondary}
        />
      </View>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  row: {
    flexDirection: 'row',
    gap: spacing.md,
    padding: spacing.md,
    alignItems: 'flex-start',
    borderWidth: 1,
    borderRadius: radii.lg,
    marginVertical: spacing.xs,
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
  check: { alignSelf: 'center' },
});
