import { useState } from 'react';
import { Image, StyleSheet, View } from 'react-native';
import { useLocalSearchParams } from 'expo-router';
import { Clock, UtensilsCrossed } from 'lucide-react-native';
import { useI18n } from '@/i18n';
import { useTheme } from '@/design-system/theme/ThemeProvider';
import { iconSizes, iconStrokeWidth, radii, spacing } from '@/design-system/tokens';
import { AppText, Badge, EmptyState, Screen } from '@/design-system/components';
import { DEMO_RECIPES } from '@/features/recipes/data/demo-recipes';

/**
 * Recipe detail — placeholder until Phase 2C. Shows the recipe's own
 * photo/title/time so navigation feels real, plus an explicit
 * coming-soon marker. Unknown ids land on an empty state.
 */
export default function RecipeDetailScreen() {
  const { t } = useI18n();
  const { colors } = useTheme();
  const { id } = useLocalSearchParams<{ id: string }>();
  const recipe = DEMO_RECIPES.find((item) => item.id === id);
  const [imageFailed, setImageFailed] = useState(false);

  if (!recipe) {
    return (
      <Screen>
        <EmptyState title={t('recipeDetail.notFound')} />
      </Screen>
    );
  }

  return (
    <Screen scroll>
      {imageFailed ? (
        <View style={[styles.imageFallback, { backgroundColor: colors.surfaceSecondary }]}>
          <UtensilsCrossed
            size={iconSizes.xxl}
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
  image: { width: '100%', aspectRatio: 16 / 10, borderRadius: radii.lg },
  imageFallback: {
    width: '100%',
    aspectRatio: 16 / 10,
    borderRadius: radii.lg,
    alignItems: 'center',
    justifyContent: 'center',
  },
  body: { marginTop: spacing.lg, gap: spacing.md },
  badge: { alignSelf: 'flex-start' },
  meta: { flexDirection: 'row', alignItems: 'center', gap: spacing.xs },
});
