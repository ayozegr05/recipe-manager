import { useLocalSearchParams, Stack, router } from 'expo-router';
import { StyleSheet } from 'react-native';
import type { ComponentType } from 'react';
import type { SvgProps } from 'react-native-svg';
import { Heart, Pencil } from 'lucide-react-native';
import { useI18n } from '@/i18n';
import { useTheme } from '@/design-system/theme/ThemeProvider';
import { EmptyState, IconButton, Screen } from '@/design-system/components';
import { View } from 'react-native';
import { useFavorites } from '@/features/recipes/lib/FavoritesProvider';
import { useRecipes } from '@/features/recipes/lib/RecipesProvider';
import { isLocalRecipe, type Recipe } from '@/features/recipes/data/local-recipe';
import { RecipeDetailView } from '@/features/recipes/components/RecipeDetailView';

/**
 * Recipe detail — resolves the id through RecipesProvider so demo and
 * user recipes share the same screen. The header heart stays in sync
 * with FavoritesProvider like the cards; locally stored recipes also
 * get an edit affordance that opens the shared editor form.
 */
export default function RecipeDetailScreen() {
  const { t, locale } = useI18n();
  const { id } = useLocalSearchParams<{ id: string }>();
  const { getRecipe } = useRecipes();
  const recipe = getRecipe(id);

  if (!recipe) {
    return (
      <Screen edges={['left', 'right', 'bottom']}>
        <EmptyState title={t('recipeDetail.notFound')} />
      </Screen>
    );
  }

  return <RecipeDetail recipe={recipe} locale={locale} />;
}

function RecipeDetail({ recipe, locale }: { recipe: Recipe; locale: string }) {
  const { t } = useI18n();
  const { colors } = useTheme();
  const { isFavorite, toggleFavorite } = useFavorites();
  const favorite = isFavorite(recipe.id);
  const editable = isLocalRecipe(recipe);

  // Filled vs outline heart — same shape-change cue as the cards.
  const HeartIcon: ComponentType<SvgProps & { size?: number; strokeWidth?: number }> = (props) => (
    <Heart {...props} fill={favorite ? colors.primary : 'none'} />
  );

  return (
    <Screen scroll edges={['left', 'right', 'bottom']}>
      <Stack.Screen
        options={{
          headerRight: () => (
            <View style={styles.headerActions}>
              {editable ? (
                <IconButton
                  icon={Pencil}
                  accessibilityLabel={t('recipeEditor.edit')}
                  tone="text"
                  onPress={() =>
                    router.push({ pathname: '/recipe/form', params: { id: recipe.id } })
                  }
                  testID="detail-edit"
                />
              ) : null}
              <IconButton
                icon={HeartIcon}
                accessibilityLabel={t(favorite ? 'favorites.remove' : 'favorites.add')}
                tone={favorite ? 'primary' : 'text'}
                onPress={() => toggleFavorite(recipe.id)}
                testID="detail-favorite"
              />
            </View>
          ),
        }}
      />
      <RecipeDetailView recipe={recipe} locale={locale} />
    </Screen>
  );
}

const styles = StyleSheet.create({
  headerActions: { flexDirection: 'row', alignItems: 'center' },
});
