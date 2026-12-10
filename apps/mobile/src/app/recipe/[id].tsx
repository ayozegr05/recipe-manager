import { StyleSheet, View } from 'react-native';
import { useLocalSearchParams } from 'expo-router';
import { Clock } from 'lucide-react-native';
import { useI18n } from '@/i18n';
import { useTheme } from '@/design-system/theme/ThemeProvider';
import { iconSizes, iconStrokeWidth, radii, spacing } from '@/design-system/tokens';
import { AppText, Badge, EmptyState, Screen } from '@/design-system/components';
import { DEMO_RECIPES } from '@/features/recipes/data/demo-recipes';
import { RecipeImage } from '@/features/recipes/components/RecipeImage';

/** Hero photo aspect — a wider 16:9 suits the full-width detail layout. */
const HERO_ASPECT = 16 / 9;

/**
 * Recipe detail — placeholder until Phase 2C. Shows the recipe's own
 * photo/title/time so navigation feels real, plus an explicit
 * coming-soon marker. Unknown ids land on an empty state.
 *
 * Edges: the Stack header already consumes the top inset (applying it
 * again would double it), while the screen sits outside the tab bar, so
 * the bottom inset is required to keep content clear of the Android
 * navigation bar.
 */
export default function RecipeDetailScreen() {
  const { t } = useI18n();
  const { colors } = useTheme();
  const { id } = useLocalSearchParams<{ id: string }>();
  const recipe = DEMO_RECIPES.find((item) => item.id === id);

  if (!recipe) {
    return (
      <Screen edges={['left', 'right', 'bottom']}>
        <EmptyState title={t('recipeDetail.notFound')} />
      </Screen>
    );
  }

  return (
    <Screen scroll edges={['left', 'right', 'bottom']}>
      <RecipeImage
        source={recipe.image}
        aspectRatio={HERO_ASPECT}
        borderRadius={radii.lg}
        testID="detail-image"
      />
      <View style={styles.body}>
        <Badge label={t('common.comingSoon')} variant="accent" style={styles.badge} />
        <AppText variant="display">{recipe.title}</AppText>
        <View style={styles.meta}>
          <Clock size={iconSizes.sm} strokeWidth={iconStrokeWidth} color={colors.textSecondary} />
          <AppText variant="body" color="textSecondary">
            {t('recipes.minutes', { count: recipe.minutes })}
          </AppText>
        </View>
        <AppText variant="body" color="textSecondary">
          {t('recipeDetail.body')}
        </AppText>
      </View>
    </Screen>
  );
}

const styles = StyleSheet.create({
  body: { marginTop: spacing.lg, gap: spacing.md, paddingBottom: spacing.xl },
  badge: { alignSelf: 'flex-start' },
  meta: { flexDirection: 'row', alignItems: 'center', gap: spacing.xs },
});
