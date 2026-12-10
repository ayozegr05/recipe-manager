import type { ComponentType } from 'react';
import { StyleSheet, View } from 'react-native';
import { Stack, useLocalSearchParams } from 'expo-router';
import { Heart } from 'lucide-react-native';
import type { SvgProps } from 'react-native-svg';
import { useI18n } from '@/i18n';
import { useTheme } from '@/design-system/theme/ThemeProvider';
import { radii, spacing } from '@/design-system/tokens';
import { AppText, Badge, EmptyState, IconButton, Screen } from '@/design-system/components';
import { CATEGORY_LABEL_KEYS, DEMO_RECIPES } from '@/features/recipes/data/demo-recipes';
import { RecipeImage } from '@/features/recipes/components/RecipeImage';
import { RecipeMetadata } from '@/features/recipes/components/RecipeMetadata';
import { ServingSelector } from '@/features/recipes/components/ServingSelector';
import { IngredientList } from '@/features/recipes/components/IngredientList';
import { PreparationList } from '@/features/recipes/components/PreparationList';
import { useCookingSession } from '@/features/recipes/lib/useCookingSession';
import { useFavorites } from '@/features/recipes/lib/FavoritesProvider';

/** Hero photo aspect — a wider 16:9 suits the full-width detail layout. */
const HERO_ASPECT = 16 / 9;

/**
 * Full recipe detail + cooking session: hero photo, category badge,
 * metadata, bounded serving adjuster, ingredient checklist and ordered
 * steps. Cooking state (servings, prepared ingredients, done steps) is
 * in-memory session state reset per recipe — never persisted. The heart
 * in the header stays in sync with FavoritesProvider like the cards.
 *
 * Edges: the Stack header already consumes the top inset (applying it
 * again would double it), while the screen sits outside the tab bar, so
 * the bottom inset is required to keep content clear of the Android
 * navigation bar.
 */
export default function RecipeDetailScreen() {
  const { t, locale } = useI18n();
  const { id } = useLocalSearchParams<{ id: string }>();
  const recipe = DEMO_RECIPES.find((item) => item.id === id);

  if (!recipe) {
    return (
      <Screen edges={['left', 'right', 'bottom']}>
        <EmptyState title={t('recipeDetail.notFound')} />
      </Screen>
    );
  }

  return <RecipeDetail recipe={recipe} locale={locale} />;
}

function RecipeDetail({
  recipe,
  locale,
}: {
  recipe: (typeof DEMO_RECIPES)[number];
  locale: string;
}) {
  const { t } = useI18n();
  const { colors } = useTheme();
  const { isFavorite, toggleFavorite } = useFavorites();
  const session = useCookingSession(recipe.id, recipe.servings);
  const favorite = isFavorite(recipe.id);

  // Filled vs outline heart — same shape-change cue as the cards.
  const HeartIcon: ComponentType<SvgProps & { size?: number; strokeWidth?: number }> = (props) => (
    <Heart {...props} fill={favorite ? colors.primary : 'none'} />
  );

  return (
    <Screen scroll edges={['left', 'right', 'bottom']}>
      <Stack.Screen
        options={{
          headerRight: () => (
            <IconButton
              icon={HeartIcon}
              accessibilityLabel={t(favorite ? 'favorites.remove' : 'favorites.add')}
              tone={favorite ? 'primary' : 'text'}
              onPress={() => toggleFavorite(recipe.id)}
              testID="detail-favorite"
            />
          ),
        }}
      />
      <RecipeImage
        source={recipe.image}
        aspectRatio={HERO_ASPECT}
        borderRadius={radii.lg}
        testID="detail-image"
      />
      <View style={styles.body}>
        <Badge label={t(CATEGORY_LABEL_KEYS[recipe.categoryId])} variant="accent" />
        <AppText variant="display" testID="detail-title">
          {recipe.title}
        </AppText>
        {recipe.description && (
          <AppText variant="body" color="textSecondary" testID="detail-description">
            {recipe.description}
          </AppText>
        )}
        <RecipeMetadata recipe={recipe} />
        <ServingSelector
          servings={session.servings}
          minServings={session.minServings}
          maxServings={session.maxServings}
          onDecrement={session.decrementServings}
          onIncrement={session.incrementServings}
        />
        <IngredientList
          ingredients={recipe.ingredients}
          servings={session.servings}
          baseServings={recipe.servings}
          preparedIds={session.preparedIds}
          onToggle={session.togglePrepared}
          onReset={session.resetPrepared}
          locale={locale}
        />
        <PreparationList
          steps={recipe.steps}
          doneStepIds={session.doneStepIds}
          onToggle={session.toggleStep}
          onReset={session.resetSteps}
        />
      </View>
    </Screen>
  );
}

const styles = StyleSheet.create({
  body: { marginTop: spacing.lg, gap: spacing.lg, paddingBottom: spacing.xl },
});
