import { useState, type ComponentType } from 'react';
import { Image, StyleSheet, View, type StyleProp, type ViewStyle } from 'react-native';
import { Clock, Heart, UtensilsCrossed } from 'lucide-react-native';
import type { SvgProps } from 'react-native-svg';
import { useTheme } from '@/design-system/theme/ThemeProvider';
import { iconSizes, iconStrokeWidth, spacing } from '@/design-system/tokens';
import { AppText, Card, IconButton } from '@/design-system/components';
import { useI18n } from '@/i18n';
import type { DemoRecipe } from '../data/demo-recipes';
import { useFavorites } from '../lib/FavoritesProvider';

export interface RecipeCardProps {
  recipe: DemoRecipe;
  /** Card navigation — kept separate from the favorite action. */
  onPress: () => void;
  style?: StyleProp<ViewStyle>;
}

/**
 * Photography-led recipe card for the collection grid.
 * Fixed 4:3 image with a graceful missing-image fallback, two-line
 * title clamp, and a favorite toggle sitting in the body (not overlaid
 * on the photo) with its own accessible label and selected state.
 */
export function RecipeCard({ recipe, onPress, style }: RecipeCardProps) {
  const { colors } = useTheme();
  const { t } = useI18n();
  const { isFavorite, toggleFavorite } = useFavorites();
  const [imageFailed, setImageFailed] = useState(false);
  const favorite = isFavorite(recipe.id);

  // Filled vs outline heart — the shape change itself signals state;
  // the tone switch is secondary (not the sole cue).
  const HeartIcon: ComponentType<SvgProps & { size?: number; strokeWidth?: number }> = (props) => (
    <Heart {...props} fill={favorite ? colors.primary : 'none'} />
  );

  return (
    <Card onPress={onPress} accessibilityLabel={recipe.title} style={[styles.card, style]}>
      <View style={styles.imageWrap}>
        {imageFailed ? (
          <View style={[styles.imageFallback, { backgroundColor: colors.surfaceSecondary }]}>
            <UtensilsCrossed
              size={iconSizes.xl}
              strokeWidth={iconStrokeWidth}
              color={colors.textSecondary}
            />
          </View>
        ) : (
          <Image
            source={recipe.image}
            style={styles.image}
            resizeMode="cover"
            accessibilityIgnoresInvertColors
            onError={() => setImageFailed(true)}
          />
        )}
      </View>
      <View style={styles.body}>
        <AppText variant="label" numberOfLines={2} style={styles.title}>
          {recipe.title}
        </AppText>
        <View style={styles.metaRow}>
          <View style={styles.meta}>
            <Clock size={iconSizes.sm} strokeWidth={iconStrokeWidth} color={colors.textSecondary} />
            <AppText variant="caption" color="textSecondary">
              {t('recipes.minutes', { count: recipe.minutes })}
            </AppText>
          </View>
          <IconButton
            icon={HeartIcon}
            size="sm"
            tone={favorite ? 'primary' : 'textSecondary'}
            accessibilityLabel={`${t(favorite ? 'favorites.remove' : 'favorites.add')}: ${recipe.title}`}
            accessibilityState={{ selected: favorite }}
            onPress={() => toggleFavorite(recipe.id)}
            style={styles.favorite}
          />
        </View>
      </View>
    </Card>
  );
}

const styles = StyleSheet.create({
  card: { padding: 0, overflow: 'hidden' },
  imageWrap: { width: '100%' },
  image: { width: '100%', aspectRatio: 4 / 3 },
  imageFallback: {
    width: '100%',
    aspectRatio: 4 / 3,
    alignItems: 'center',
    justifyContent: 'center',
  },
  body: { padding: spacing.md, gap: spacing.xs },
  title: { minHeight: spacing.huge },
  metaRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  meta: { flexDirection: 'row', alignItems: 'center', gap: spacing.xs },
  favorite: { marginRight: -spacing.sm },
});
