import { StyleSheet } from 'react-native';
import { useI18n } from '@/i18n';
import { spacing } from '@/design-system/tokens';
import { AppText, Screen } from '@/design-system/components';
import { useRecipes } from '@/features/recipes/lib/RecipesProvider';
import { useFavorites } from '@/features/recipes/lib/FavoritesProvider';
import { RecipeGrid } from '@/features/recipes/components/RecipeGrid';
import { FavoriteRejectionNotice } from '@/features/recipes/components/FavoriteRejectionNotice';

/**
 * Favorite recipes — reads the shared FavoritesProvider, so toggles made
 * on the collection or this screen stay consistent everywhere.
 */
export default function FavoritesScreen() {
  const { t } = useI18n();
  const { isFavorite } = useFavorites();
  const { recipes } = useRecipes();
  const favorites = recipes.filter((recipe) => isFavorite(recipe.id));

  return (
    <Screen>
      <AppText variant="display" style={styles.title} accessibilityRole="header">
        {t('favorites.title')}
      </AppText>
      <FavoriteRejectionNotice />
      <RecipeGrid
        recipes={favorites}
        emptyTitle={t('favorites.empty.title')}
        emptyMessage={t('favorites.empty.body')}
      />
    </Screen>
  );
}

const styles = StyleSheet.create({
  title: { marginBottom: spacing.md },
});
