import type { ComponentType } from 'react';
import { StyleSheet, View, type StyleProp, type ViewStyle } from 'react-native';
import { Clock, Heart } from 'lucide-react-native';
import type { SvgProps } from 'react-native-svg';
import { useTheme } from '@/design-system/theme/ThemeProvider';
import { iconSizes, iconStrokeWidth, spacing } from '@/design-system/tokens';
import { AppText, Badge, Card, IconButton } from '@/design-system/components';
import { useI18n } from '@/i18n';
import {
  isLocalRecipe,
  isSyncedRecipe,
  recipeCoverSource,
  type Recipe,
} from '../data/local-recipe';
import { useFavorites } from '../lib/FavoritesProvider';
import { RecipeImage } from './RecipeImage';

export interface RecipeCardProps {
  recipe: Recipe;
  /** Card navigation — kept separate from the favorite action. */
  onPress: () => void;
  style?: StyleProp<ViewStyle>;
}

/** Grid photos render at a fixed 4:3 (measured width → explicit height). */
const IMAGE_ASPECT = 4 / 3;

/**
 * Photography-led recipe card for the collection grid. The photo box is
 * delegated to RecipeImage (measured 4:3, cover, fallback); the card's
 * own overflow clips the photo to the rounded top corners. Favorite
 * toggle stays an independent action from card navigation.
 */
export function RecipeCard({ recipe, onPress, style }: RecipeCardProps) {
  const { colors } = useTheme();
  const { t } = useI18n();
  const { isFavorite, toggleFavorite } = useFavorites();
  const favorite = isFavorite(recipe.id);
  // Honest pending (5.2 §3.6): the heart reflects the record's REAL
  // durable state — `pendingSync` means an unresolved write intent
  // exists on disk, so the toggle is write-blocked and the heart
  // dims/disables. Never driven by the gesture promise: a pending
  // heart without a durable intent would be a lie, and the inverse
  // (an enabled heart on a write-blocked record) would too.
  const favoritePending = isSyncedRecipe(recipe) && recipe.pendingSync === true;

  // Filled vs outline heart — the shape change itself signals state;
  // the tone switch is secondary (not the sole cue).
  const HeartIcon: ComponentType<SvgProps & { size?: number; strokeWidth?: number }> = (props) => (
    <Heart {...props} fill={favorite ? colors.primary : 'none'} />
  );

  return (
    <Card onPress={onPress} accessibilityLabel={recipe.title} style={[styles.card, style]}>
      <RecipeImage
        source={recipeCoverSource(recipe)}
        aspectRatio={IMAGE_ASPECT}
        testID="card-image"
      />
      <View style={styles.body}>
        <AppText variant="label" numberOfLines={2} style={styles.title}>
          {recipe.title}
        </AppText>
        {isLocalRecipe(recipe) && recipe.migrationReview === true ? (
          <View style={styles.reviewBadge} testID="migration-review-badge">
            <Badge label={t('migration.review.badge')} variant="accent" />
          </View>
        ) : null}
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
            accessibilityState={{ selected: favorite, busy: favoritePending }}
            disabled={favoritePending}
            onPress={() => toggleFavorite(recipe.id)}
            style={styles.favorite}
            testID="card-favorite"
          />
        </View>
      </View>
    </Card>
  );
}

const styles = StyleSheet.create({
  card: { padding: 0, overflow: 'hidden' },
  // Two label lines (2 × 20 px) stay reserved so meta rows align across
  // cards regardless of title length. The meta row keeps its full 44 px
  // touch target (the heart) but is pulled up over the reserved space's
  // bottom padding — the heart glyph is centered in its target, so the
  // visible gap shrinks without clipping or shrinking the hit area.
  body: { paddingHorizontal: spacing.md, paddingTop: spacing.sm, paddingBottom: 0 },
  title: { minHeight: spacing.huge },
  reviewBadge: { alignSelf: 'flex-start', marginTop: spacing.xxs },
  metaRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginTop: -spacing.sm,
  },
  meta: { flexDirection: 'row', alignItems: 'center', gap: spacing.xs },
  favorite: { marginRight: -spacing.sm },
});
