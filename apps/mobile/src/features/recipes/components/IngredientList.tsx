import { StyleSheet, View } from 'react-native';
import { RotateCcw } from 'lucide-react-native';
import { useTheme } from '@/design-system/theme/ThemeProvider';
import { spacing } from '@/design-system/tokens';
import { AppText, IconButton, ProgressBar } from '@/design-system/components';
import { useI18n } from '@/i18n';
import type { RecipeIngredient } from '../data/demo-recipes';
import { IngredientRow } from './IngredientRow';

export interface IngredientListProps {
  ingredients: readonly RecipeIngredient[];
  servings: number;
  baseServings: number;
  preparedIds: ReadonlySet<string>;
  onToggle: (entryId: string) => void;
  onReset: () => void;
  locale: string;
}

/**
 * Ingredient section of the cooking view — section header with a live
 * prepared/total count and a reset action, then one row per entry.
 * Row identity stays on the stable entry id so toggles track entries,
 * not positions.
 */
export function IngredientList({
  ingredients,
  servings,
  baseServings,
  preparedIds,
  onToggle,
  onReset,
  locale,
}: IngredientListProps) {
  const { colors } = useTheme();
  const { t } = useI18n();
  const done = ingredients.filter((entry) => preparedIds.has(entry.id)).length;

  return (
    <View style={styles.section} testID="ingredient-list">
      <View style={styles.header}>
        <AppText variant="heading" style={styles.title} accessibilityRole="header">
          {t('recipeDetail.ingredients')}
        </AppText>
        <View style={styles.headerRight}>
          <AppText variant="caption" color="textSecondary" testID="ingredients-progress">
            {t('recipeDetail.progress', { done, total: ingredients.length })}
          </AppText>
          <IconButton
            icon={RotateCcw}
            accessibilityLabel={`${t('recipeDetail.reset')} — ${t('recipeDetail.ingredients')}`}
            tone="textSecondary"
            onPress={onReset}
            disabled={done === 0}
            testID="ingredients-reset"
          />
        </View>
      </View>
      <ProgressBar value={done} total={ingredients.length} testID="ingredients-progressbar" />
      <View style={[styles.list, { borderTopColor: colors.border }]}>
        {ingredients.map((entry) => (
          <IngredientRow
            key={entry.id}
            entry={entry}
            servings={servings}
            baseServings={baseServings}
            prepared={preparedIds.has(entry.id)}
            onToggle={onToggle}
            locale={locale}
          />
        ))}
      </View>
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
});
