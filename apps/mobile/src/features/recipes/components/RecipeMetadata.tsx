import { useState } from 'react';
import { StyleSheet, useWindowDimensions, View, type LayoutChangeEvent } from 'react-native';
import { Clock, Flame, Gauge } from 'lucide-react-native';
import type { ComponentType } from 'react';
import type { SvgProps } from 'react-native-svg';
import { useTheme } from '@/design-system/theme/ThemeProvider';
import { iconSizes, iconStrokeWidth, spacing } from '@/design-system/tokens';
import { AppText } from '@/design-system/components';
import { useI18n } from '@/i18n';
import type { Recipe } from '../data/local-recipe';

type IconComponent = ComponentType<SvgProps & { size?: number; strokeWidth?: number }>;

/** Minimum comfortable column width (dp) at font scale 1 — grows with the font scale. */
const MIN_COLUMN_WIDTH = 76;
/** Assumed horizontal page gutters until the row is measured. */
const FALLBACK_GUTTER = 32;

/**
 * Column count for the metadata grid. Every item shares one row while
 * each column fits comfortably at the current font scale (the approved
 * layout); otherwise items fall back to pairs — 2×2 for four items,
 * 2+1 for three — so labels never break mid-word at extreme scales.
 * Pure so the rule is directly testable.
 */
export function metadataColumns(count: number, availableWidth: number, fontScale: number): number {
  if (count <= 2) return Math.max(1, count);
  const needed = MIN_COLUMN_WIDTH * Math.max(1, fontScale);
  return availableWidth / count >= needed ? count : Math.ceil(count / 2);
}

/**
 * Time + difficulty facts under the hero — equal-width centered columns
 * (icon, label, value stacked). Rows are built explicitly from the
 * measured width and font scale instead of relying on flexWrap. Times
 * are never scaled by the serving multiplier.
 */
export function RecipeMetadata({ recipe }: { recipe: Recipe }) {
  const { colors } = useTheme();
  const { t } = useI18n();
  const { width: windowWidth, fontScale } = useWindowDimensions();
  const [measured, setMeasured] = useState<number>();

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
  items.push({
    icon: Clock,
    label: t('recipeDetail.total'),
    value: t('recipes.minutes', { count: recipe.minutes }),
    testID: 'meta-total',
  });
  // Hidden while the draft has no difficulty yet (preview) — same rule
  // as the cook column above; there is no honest empty-difficulty label.
  if (recipe.difficulty != null) {
    items.push({
      icon: Gauge,
      label: t('recipeDetail.difficultyLabel'),
      value: t(`recipeDetail.difficulty.${recipe.difficulty}`),
      testID: 'meta-difficulty',
    });
  }

  const columns = metadataColumns(
    items.length,
    measured ?? windowWidth - FALLBACK_GUTTER,
    fontScale,
  );
  const rows: (typeof items)[] = [];
  for (let start = 0; start < items.length; start += columns) {
    rows.push(items.slice(start, start + columns));
  }

  const handleLayout = (event: LayoutChangeEvent) => {
    const next = event.nativeEvent.layout.width;
    if (next > 0 && next !== measured) setMeasured(next);
  };

  return (
    <View style={styles.grid} onLayout={handleLayout} testID="recipe-metadata">
      {rows.map((row, rowIndex) => (
        <View key={rowIndex} style={styles.row} testID={`meta-row-${rowIndex}`}>
          {row.map((item) => (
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
      ))}
    </View>
  );
}

const styles = StyleSheet.create({
  grid: { rowGap: spacing.lg },
  row: { flexDirection: 'row' },
  // Every column in a row shares the width equally (flex 1 / basis 0).
  item: { flex: 1, flexBasis: 0, alignItems: 'center', gap: spacing.xxs },
  itemLabel: { textAlign: 'center' },
  itemValue: { textAlign: 'center' },
});
