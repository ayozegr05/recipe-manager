import { useState, type ComponentType } from 'react';
import {
  Image,
  StyleSheet,
  View,
  type LayoutChangeEvent,
  type StyleProp,
  type ViewStyle,
} from 'react-native';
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

/** Fixed photo aspect (4:3) — derived from the measured card width. */
const IMAGE_ASPECT = 4 / 3;

/**
 * Photography-led recipe card for the collection grid.
 *
 * Image sizing is computed from the measured card width (onLayout), not
 * from the asset's intrinsic dimensions: `aspectRatio` on <Image> proved
 * unreliable in this tree (photos fell back to intrinsic height, making
 * portrait assets blow the row apart). An explicit pixel height keeps
 * every cell at a consistent 4:3 regardless of source orientation, with
 * `cover` centering the crop. The wrap clips to the card radius.
 */
export function RecipeCard({ recipe, onPress, style }: RecipeCardProps) {
  const { colors } = useTheme();
  const { t } = useI18n();
  const { isFavorite, toggleFavorite } = useFavorites();
  const [imageFailed, setImageFailed] = useState(false);
  const [wrapWidth, setWrapWidth] = useState(0);
  const favorite = isFavorite(recipe.id);
  const imageHeight = wrapWidth / IMAGE_ASPECT;

  // Filled vs outline heart — the shape change itself signals state;
  // the tone switch is secondary (not the sole cue).
  const HeartIcon: ComponentType<SvgProps & { size?: number; strokeWidth?: number }> = (props) => (
    <Heart {...props} fill={favorite ? colors.primary : 'none'} />
  );

  const handleWrapLayout = (event: LayoutChangeEvent) => {
    const width = event.nativeEvent.layout.width;
    if (width > 0 && width !== wrapWidth) setWrapWidth(width);
  };

  return (
    <Card onPress={onPress} accessibilityLabel={recipe.title} style={[styles.card, style]}>
      <View style={styles.imageWrap} onLayout={handleWrapLayout} testID="card-image-wrap">
        {imageFailed ? (
          <View
            testID="card-image-fallback"
            style={[
              styles.imageFallback,
              { backgroundColor: colors.surfaceSecondary },
              wrapWidth > 0 && { height: imageHeight },
            ]}
          >
            <UtensilsCrossed
              size={iconSizes.xl}
              strokeWidth={iconStrokeWidth}
              color={colors.textSecondary}
            />
          </View>
        ) : (
          <Image
            testID="card-image"
            source={recipe.image}
            style={[styles.image, wrapWidth > 0 && { height: imageHeight }]}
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
  imageWrap: { width: '100%', overflow: 'hidden' },
  // aspectRatio provides the correct box on first layout pass; the
  // measured explicit height overrides it afterwards, guaranteeing the
  // same 4:3 across devices where aspectRatio support may differ.
  image: { width: '100%', aspectRatio: IMAGE_ASPECT },
  imageFallback: {
    width: '100%',
    aspectRatio: IMAGE_ASPECT,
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
