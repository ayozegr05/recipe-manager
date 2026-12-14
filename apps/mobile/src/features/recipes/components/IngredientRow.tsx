import { Image, Pressable, StyleSheet, View } from 'react-native';
import { Carrot, CheckCircle2, Circle } from 'lucide-react-native';
import { useTheme } from '@/design-system/theme/ThemeProvider';
import { iconSizes, iconStrokeWidth, radii, spacing, states } from '@/design-system/tokens';
import { AppText } from '@/design-system/components';
import { StrikeText } from './StrikeText';
import { useI18n } from '@/i18n';
import { getCatalogIngredient } from '../data/ingredients';
import { INGREDIENT_IMAGES } from '../data/ingredient-assets';
import type { RecipeIngredient } from '../data/demo-recipes';
import { formatQuantity, scaleQuantity } from '../lib/quantity';

const THUMB = 44;

/** Abbreviated/plural-aware label key per shared measurement unit. */
export const UNIT_LABEL_KEYS = {
  g: 'units.g',
  kg: 'units.kg',
  ml: 'units.ml',
  l: 'units.l',
  tsp: 'units.tsp',
  tbsp: 'units.tbsp',
  unit: 'units.unit',
  cup: 'units.cup',
  pinch: 'units.pinch',
} as const;

export interface IngredientRowProps {
  entry: RecipeIngredient;
  servings: number;
  baseServings: number;
  prepared: boolean;
  onToggle: (entryId: string) => void;
  /** UI locale for quantity formatting (Intl). */
  locale: string;
}

/**
 * Single checklistable ingredient row — photo or generic fallback,
 * localized/custom name, scaled quantity + unit, prep note. The whole
 * row is the toggle (a real checkbox role, well over 44 px). Prepared
 * state uses TWO cues, never color alone: the check icon shape changes
 * and name and quantity get a drawn strikethrough (see StrikeText) + dim.
 */
export function IngredientRow({
  entry,
  servings,
  baseServings,
  prepared,
  onToggle,
  locale,
}: IngredientRowProps) {
  const { colors } = useTheme();
  const { t } = useI18n();

  const catalog = entry.ingredientId ? getCatalogIngredient(entry.ingredientId) : undefined;
  const name = catalog ? t(catalog.labelKey) : (entry.customName ?? '');
  const image = entry.ingredientId ? INGREDIENT_IMAGES[entry.ingredientId] : undefined;

  let quantityText: string | undefined;
  if (entry.toTaste) {
    quantityText = t('units.toTaste');
  } else if (entry.quantity != null) {
    const scaled = scaleQuantity(entry.quantity, servings, baseServings);
    if (scaled != null) {
      const formatted = formatQuantity(scaled, locale, entry.unit);
      // Singular up to one whole (¼, ½, 1), plural beyond ("1½ unidades").
      const count = scaled <= 1 ? 1 : 2;
      // Countable pieces use the catalog noun when it has one (garlic → cloves).
      const unitKey =
        entry.unit === 'unit' && catalog?.pieceKey
          ? catalog.pieceKey
          : entry.unit
            ? UNIT_LABEL_KEYS[entry.unit]
            : undefined;
      const unitLabel = unitKey ? t(unitKey, { count }) : '';
      quantityText = unitLabel ? `${formatted} ${unitLabel}` : formatted;
    }
  }

  // One coherent announcement: name + quantity + note. The prepared
  // state is communicated by accessibilityState.checked, and the
  // available action goes in the hint — nothing is repeated.
  const rowLabel = [name, quantityText, entry.note].filter(Boolean).join(', ');
  const CheckIcon = prepared ? CheckCircle2 : Circle;

  return (
    <Pressable
      accessibilityRole="checkbox"
      accessibilityState={{ checked: prepared }}
      accessibilityLabel={rowLabel}
      accessibilityHint={
        prepared ? t('recipeDetail.unmarkPrepared') : t('recipeDetail.markPrepared')
      }
      onPress={() => onToggle(entry.id)}
      style={({ pressed }) => [
        styles.row,
        { minHeight: states.minTouchTarget },
        pressed && { opacity: states.pressedOpacity },
      ]}
      testID={`ingredient-${entry.id}`}
    >
      {image ? (
        <Image
          source={image}
          style={[styles.thumb, { borderRadius: radii.md }]}
          resizeMode="cover"
          accessible={false}
          accessibilityIgnoresInvertColors
          testID={`ingredient-${entry.id}-image`}
        />
      ) : (
        <View
          accessible={false}
          style={[
            styles.thumb,
            styles.thumbFallback,
            { borderRadius: radii.md, backgroundColor: colors.surfaceSecondary },
          ]}
          testID={`ingredient-${entry.id}-fallback`}
        >
          <Carrot size={iconSizes.md} strokeWidth={iconStrokeWidth} color={colors.textSecondary} />
        </View>
      )}
      <View style={styles.textBlock}>
        <StrikeText
          variant="body"
          color={prepared ? 'textSecondary' : 'text'}
          struck={prepared}
          testID={`ingredient-${entry.id}-name`}
        >
          {name}
        </StrikeText>
        {quantityText && (
          <StrikeText
            variant="label"
            color="textSecondary"
            struck={prepared}
            testID={`ingredient-${entry.id}-qty`}
          >
            {quantityText}
          </StrikeText>
        )}
        {entry.note && (
          <AppText variant="caption" color="textSecondary" testID={`ingredient-${entry.id}-note`}>
            {entry.note}
          </AppText>
        )}
      </View>
      <CheckIcon
        size={iconSizes.lg}
        strokeWidth={iconStrokeWidth}
        color={prepared ? colors.primary : colors.textSecondary}
        accessible={false}
      />
    </Pressable>
  );
}

const styles = StyleSheet.create({
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.md,
    paddingVertical: spacing.sm,
  },
  thumb: { width: THUMB, height: THUMB },
  thumbFallback: { alignItems: 'center', justifyContent: 'center' },
  textBlock: { flex: 1, gap: 2 },
});
