import { useLocalSearchParams, Stack, router } from 'expo-router';
import { StyleSheet, View, type HostInstance } from 'react-native';
import { useRef, useState, type ComponentType } from 'react';
import type { SvgProps } from 'react-native-svg';
import { EllipsisVertical, Heart } from 'lucide-react-native';
import { useI18n } from '@/i18n';
import { useTheme } from '@/design-system/theme/ThemeProvider';
import { EmptyState, IconButton, Screen, type Anchor } from '@/design-system/components';
import { useFavorites } from '@/features/recipes/lib/FavoritesProvider';
import { useRecipes } from '@/features/recipes/lib/RecipesProvider';
import { isOwnedRecipe, isSyncedRecipe, type Recipe } from '@/features/recipes/data/local-recipe';
import { RecipeDetailView } from '@/features/recipes/components/RecipeDetailView';
import {
  ConfirmDeleteRecipeDialog,
  RecipeDetailMenu,
} from '@/features/recipes/components/RecipeDetailMenu';

/**
 * Recipe detail — resolves the id through RecipesProvider so demo and
 * user recipes share the same screen. The header heart stays in sync
 * with FavoritesProvider like the cards; OWNED recipes (local drafts
 * or synced records) get a ⋮ menu with edit (shared editor form) and
 * delete (explicit confirm, serialized store removal — the remote
 * store tombstones through the same seam, safe photo cleanup, back
 * to the list).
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
  const { removeLocalRecipe } = useRecipes();
  const favorite = isFavorite(recipe.id);
  const editable = isOwnedRecipe(recipe);
  const [menuOpen, setMenuOpen] = useState(false);
  // Window rect of the ⋮ button — the floating menu anchors under it.
  const menuAnchorRef = useRef<HostInstance>(null);
  const [menuAnchor, setMenuAnchor] = useState<Anchor | null>(null);
  const [confirmOpen, setConfirmOpen] = useState(false);
  // The rev the user confirmed deleting — captured when the dialog
  // OPENS, so a record that moved mid-confirmation conflicts instead
  // of silently deleting a newer revision (P1).
  const [confirmRev, setConfirmRev] = useState<number | undefined>(undefined);
  const [deleting, setDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  // Synchronous guard — double taps and repeat confirms never start a
  // second removal while one is being persisted.
  const deletingRef = useRef(false);

  // Filled vs outline heart — same shape-change cue as the cards.
  const HeartIcon: ComponentType<SvgProps & { size?: number; strokeWidth?: number }> = (props) => (
    <Heart {...props} fill={favorite ? colors.primary : 'none'} />
  );

  const confirmDelete = async () => {
    if (deletingRef.current) return;
    deletingRef.current = true;
    setDeleting(true);
    setDeleteError(null);
    try {
      await removeLocalRecipe(recipe.id, confirmRev);
      // The removal is confirmed — clean up the favorite reference and
      // head back to the collection (deep links fall back to the tab
      // root). A SYNCED record carries `favorite` on the server — the
      // tombstone already dropped it, so NO remote toggle (that would
      // be a PATCH on a deleted record); only local-set ids (demo and
      // guest-owned recipes) need cleanup.
      if (!isSyncedRecipe(recipe) && isFavorite(recipe.id)) toggleFavorite(recipe.id);
      if (router.canGoBack()) {
        router.back();
      } else {
        router.replace('/');
      }
    } catch (error) {
      // Failed or ambiguous write — the recipe and its photo files are
      // untouched; the reason stays visible inside the dialog.
      setDeleteError(error instanceof Error ? error.message : String(error));
    } finally {
      deletingRef.current = false;
      setDeleting(false);
    }
  };

  return (
    <Screen scroll edges={['left', 'right', 'bottom']}>
      <Stack.Screen
        options={{
          headerRight: () => (
            <View style={styles.headerActions}>
              <IconButton
                icon={HeartIcon}
                accessibilityLabel={t(favorite ? 'favorites.remove' : 'favorites.add')}
                tone={favorite ? 'primary' : 'text'}
                onPress={() => toggleFavorite(recipe.id)}
                testID="detail-favorite"
              />
              {editable ? (
                <View ref={menuAnchorRef} collapsable={false}>
                  <IconButton
                    icon={EllipsisVertical}
                    accessibilityLabel={t('recipeDetail.menu')}
                    tone="text"
                    onPress={() => {
                      setMenuOpen(true);
                      menuAnchorRef.current?.measureInWindow((x, y, width, height) =>
                        setMenuAnchor({ x, y, width, height }),
                      );
                    }}
                    testID="detail-menu-button"
                  />
                </View>
              ) : null}
            </View>
          ),
        }}
      />
      <RecipeDetailView recipe={recipe} locale={locale} />
      {editable ? (
        <>
          <RecipeDetailMenu
            visible={menuOpen}
            anchor={menuAnchor}
            onEdit={() => {
              setMenuOpen(false);
              router.push({ pathname: '/recipe/form', params: { id: recipe.id } });
            }}
            onDelete={() => {
              setMenuOpen(false);
              setDeleteError(null);
              // Snapshot the rev AT DIALOG OPEN — the confirm handler
              // fences the DELETE with exactly this revision.
              setConfirmRev(isSyncedRecipe(recipe) ? recipe.rev : undefined);
              setConfirmOpen(true);
            }}
            onClose={() => setMenuOpen(false)}
          />
          <ConfirmDeleteRecipeDialog
            visible={confirmOpen}
            error={deleteError}
            busy={deleting}
            onConfirm={confirmDelete}
            onCancel={() => {
              if (deletingRef.current) return;
              setConfirmOpen(false);
            }}
          />
        </>
      ) : null}
    </Screen>
  );
}

const styles = StyleSheet.create({
  headerActions: { flexDirection: 'row', alignItems: 'center' },
});
