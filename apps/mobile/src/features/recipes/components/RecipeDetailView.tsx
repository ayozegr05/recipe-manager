import { StyleSheet, View, type ImageSourcePropType } from 'react-native';
import { Badge, AppText } from '@/design-system/components';
import { radii, spacing } from '@/design-system/tokens';
import { useCategoryLabel } from '@/features/categories/lib/CategoriesProvider';
import { recipePhotoSources, type Recipe } from '../data/local-recipe';
import { RecipeMetadata } from './RecipeMetadata';
import { ServingSelector } from './ServingSelector';
import { IngredientList } from './IngredientList';
import { PreparationList } from './PreparationList';
import { RecipePhotoCarousel } from './RecipePhotoCarousel';
import { useCookingSession } from '../lib/useCookingSession';

const HERO_ASPECT = 16 / 9;

export interface RecipeDetailViewProps {
  recipe: Recipe;
  locale: string;
  /** Override photo sources (preview passes draft photos). */
  photoSources?: ImageSourcePropType[];
  /**
   * Scoped cooking-session key — the preview uses a fixed key so it can
   * never touch a real recipe's session state.
   */
  sessionKey?: string;
}

/**
 * Full recipe detail body — hero gallery, metadata, serving adjuster,
 * ingredient + step checklists. Extracted from `recipe/[id].tsx` so the
 * editor preview renders the identical presentation without duplicating
 * markup. Header/favorites wiring stays in the screen.
 */
export function RecipeDetailView({
  recipe,
  locale,
  photoSources,
  sessionKey,
}: RecipeDetailViewProps) {
  const session = useCookingSession(sessionKey ?? recipe.id, recipe.servings);
  const sources = photoSources ?? recipePhotoSources(recipe);
  // Dynamic catalog resolution (Phase 5.1b): seed → localized label,
  // custom → the owner's name verbatim, unknown → the neutral fallback
  // — the recipe is NEVER hidden or blocked, and the unknown case
  // self-reports for lazy catalog refresh (E5B.5/E5B.6). Null only
  // while the draft has no category yet (the preview case below).
  const categoryLabel = useCategoryLabel(recipe.categoryId);

  return (
    <>
      {/* 12 dp of air between the header divider and the hero photo. */}
      <View style={styles.hero}>
        <RecipePhotoCarousel
          sources={sources}
          aspectRatio={HERO_ASPECT}
          borderRadius={radii.lg}
          testID="detail-image"
        />
      </View>
      <View style={styles.body}>
        {/* Hidden while the draft has no category yet (preview) — an
            empty category has no honest label, same rule as the
            conditional description below. */}
        {categoryLabel != null ? <Badge label={categoryLabel} variant="accent" /> : null}
        <AppText variant="display" testID="detail-title" accessibilityRole="header">
          {recipe.title}
        </AppText>
        {recipe.description ? (
          <AppText variant="body" color="textSecondary" testID="detail-description">
            {recipe.description}
          </AppText>
        ) : null}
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
    </>
  );
}

const styles = StyleSheet.create({
  hero: { marginTop: spacing.md },
  body: { marginTop: spacing.lg, gap: spacing.lg, paddingBottom: spacing.xl },
});
