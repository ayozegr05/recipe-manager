import { useI18n } from '@/i18n';
import { EmptyState, Screen } from '@/design-system/components';
import { type LocalRecipe } from '@/features/recipes/data/local-recipe';
import { useRecipeDraft } from '@/features/recipes/lib/RecipeDraftProvider';
import { draftPhotoSource, draftToRecipe } from '@/features/recipes/lib/recipe-draft';
import { RecipeDetailView } from '@/features/recipes/components/RecipeDetailView';

/**
 * Read-only preview of the in-progress draft — renders the exact same
 * RecipeDetailView as the real detail screen so what the user sees is
 * what gets saved. A dedicated sessionKey keeps the preview's checklist
 * state isolated from any real recipe; nothing is persisted here.
 */
export default function RecipePreviewScreen() {
  const { t, locale } = useI18n();
  const { draft, sourceRecipe } = useRecipeDraft();

  if (!draft) {
    return (
      <Screen edges={['left', 'right', 'bottom']}>
        <EmptyState title={t('recipeDetail.notFound')} />
      </Screen>
    );
  }

  const body = draftToRecipe(draft, sourceRecipe ?? undefined);
  const preview: LocalRecipe = {
    ...body,
    id: sourceRecipe?.id ?? 'local-preview',
    createdAt: sourceRecipe?.createdAt ?? '',
    updatedAt: '',
  };
  const sources = draft.photos
    .map((p) => draftPhotoSource(p))
    .filter((s): s is { uri: string } => s != null);

  return (
    <Screen scroll edges={['left', 'right', 'bottom']}>
      <RecipeDetailView
        recipe={preview}
        locale={locale}
        photoSources={sources}
        sessionKey="editor-preview"
      />
    </Screen>
  );
}
