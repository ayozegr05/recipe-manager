import { StyleSheet, View } from 'react-native';
import { Clock, Flame, Gauge } from 'lucide-react-native';
import type { ComponentType } from 'react';
import type { SvgProps } from 'react-native-svg';
import { useTheme } from '@/design-system/theme/ThemeProvider';
import { iconSizes, iconStrokeWidth, spacing } from '@/design-system/tokens';
import { AppText } from '@/design-system/components';
import { useI18n } from '@/i18n';
import type { DemoRecipe } from '../data/demo-recipes';

type IconComponent = ComponentType<SvgProps & { size?: number; strokeWidth?: number }>;

/**
 * Time + difficulty facts under the hero — icon-labeled rows, all
 * localized. Cook time only renders when the recipe has one; times are
 * never scaled by the serving multiplier.
 */
export function RecipeMetadata({ recipe }: { recipe: DemoRecipe }) {
  const { colors } = useTheme();
  const { t } = useI18n();

  const items: { icon: IconComponent; label: string; value: string; testID: string }[] = [
    {
      icon: Clock,
      label: t('recipeDetail.prep'),
      value: t('recipes.minutes', { count: recipe.prepMinutes }),
      testID: 'meta-prep',
    },
  ];
  if (recipe.cookMinutes != null) {
    items.push({
      icon: Flame,
      label: t('recipeDetail.cook'),
      value: t('recipes.minutes', { count: recipe.cookMinutes }),
      testID: 'meta-cook',
    });
  }
  items.push(
    {
      icon: Clock,
      label: t('recipeDetail.total'),
      value: t('recipes.minutes', { count: recipe.minutes }),
      testID: 'meta-total',
    },
    {
      icon: Gauge,
      label: t('recipeDetail.difficultyLabel'),
      value: t(`recipeDetail.difficulty.${recipe.difficulty}`),
      testID: 'meta-difficulty',
    },
  );

  return (
    <View style={styles.row} testID="recipe-metadata">
      {items.map((item) => (
        <View key={item.testID} style={styles.item} testID={item.testID}>
          <item.icon size={iconSizes.md} strokeWidth={iconStrokeWidth} color={colors.primary} />
          <View style={styles.itemText}>
            <AppText variant="caption" color="textSecondary">
              {item.label}
            </AppText>
            <AppText variant="label">{item.value}</AppText>
          </View>
        </View>
      ))}
    </View>
  );
}

const styles = StyleSheet.create({
  row: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    columnGap: spacing.xl,
    rowGap: spacing.md,
  },
  item: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm },
  itemText: { gap: 0 },
});
