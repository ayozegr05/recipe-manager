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
 * Time + difficulty facts under the hero — equal-width centered columns
 * (icon, label, value stacked). Four items fill the row as quarters on
 * wide layouts and wrap to a 2×2 grid when narrow or font-scaled;
 * three items (no cook time) split the width in thirds. Times are never
 * scaled by the serving multiplier.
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
          <AppText variant="caption" color="textSecondary" style={styles.itemLabel}>
            {item.label}
          </AppText>
          <AppText variant="label" style={styles.itemValue}>
            {item.value}
          </AppText>
        </View>
      ))}
    </View>
  );
}

const styles = StyleSheet.create({
  row: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    rowGap: spacing.lg,
  },
  item: {
    flexGrow: 1,
    // minWidth forces a 2×2 grid for four items on phone widths while
    // equal basis+grow keep every column the same size.
    flexBasis: 90,
    minWidth: 90,
    alignItems: 'center',
    gap: spacing.xxs,
  },
  itemLabel: { textAlign: 'center' },
  itemValue: { textAlign: 'center' },
});
