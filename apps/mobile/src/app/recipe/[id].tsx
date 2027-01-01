import { useLocalSearchParams, Stack, router } from 'expo-router';
import { StyleSheet, View, type HostInstance } from 'react-native';
import { useMemo, useRef, useState, type ComponentType } from 'react';
import type { SvgProps } from 'react-native-svg';
import { EllipsisVertical, Heart } from 'lucide-react-native';
import { useI18n } from '@/i18n';
import { useTheme } from '@/design-system/theme/ThemeProvider';
import {
  AppText,
  Button,
  EmptyState,
  IconButton,
  Screen,
  type Anchor,
} from '@/design-system/components';
import { radii, spacing } from '@/design-system/tokens';
import { useFavorites } from '@/features/recipes/lib/FavoritesProvider';
import { useRecipes } from '@/features/recipes/lib/RecipesProvider';
import { isOwnedRecipe, isSyncedRecipe, type Recipe } from '@/features/recipes/data/local-recipe';
import { detailPhotoSources } from '@/features/recipes/lib/detail-photo-sources';
import { FavoriteRejectionNotice } from '@/features/recipes/components/FavoriteRejectionNotice';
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
  const { removeLocalRecipe, hasPendingWrite, retryPendingWrite, discardPendingWrite, photoOps } =
    useRecipes();
  // 4F.3 (E4F.46): the create echo applies with zero remote photos while
  // the derived photo-adds are still in flight — local copies render as
  // thumbs in their final positions until registration (see the pure
  // merge helper for the exact rules).
  const mergedPhotoSources = useMemo(
    () => detailPhotoSources(recipe, photoOps),
    [recipe, photoOps],
  );
  const favorite = isFavorite(recipe.id);
  const editable = isOwnedRecipe(recipe);
  // A record flagged pendingSync is write-blocked until the unconfirmed
  // write resolves — either explicitly here (retry re-dispatches the
  // persisted intent with its ORIGINAL baseRev; discard unblocks LOCAL
  // state only) or by a pull observing changed server state. A legacy
  // record may carry the flag without a persisted intent — then only
  // discard applies (F1 §6).
  const pending = isSyncedRecipe(recipe) && recipe.pendingSync === true;
  const retryable = pending && hasPendingWrite(recipe.id);
  const [discardArm, setDiscardArm] = useState(false);
  const [recovering, setRecovering] = useState<'retry' | 'discard' | null>(null);
  const [recoveryError, setRecoveryError] = useState<string | null>(null);
  const recoveringRef = useRef(false);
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

  const retryPending = async () => {
    if (recoveringRef.current) return;
    recoveringRef.current = true;
    setRecovering('retry');
    setRecoveryError(null);
    try {
      await retryPendingWrite(recipe.id);
      // Committed — the store cleared the flag and the provider merged
      // the confirmed record (or removed it for a retried delete); the
      // banner disappears on re-render.
    } catch (error) {
      // Conflict/gone outcomes already published the applied server
      // state through settleRejection — the message stays visible.
      setRecoveryError(error instanceof Error ? error.message : String(error));
    } finally {
      recoveringRef.current = false;
      setRecovering(null);
    }
  };

  const discardPending = async () => {
    if (recoveringRef.current) return;
    recoveringRef.current = true;
    setRecovering('discard');
    setRecoveryError(null);
    try {
      await discardPendingWrite(recipe.id);
    } catch (error) {
      setRecoveryError(error instanceof Error ? error.message : String(error));
    } finally {
      recoveringRef.current = false;
      setRecovering(null);
      setDiscardArm(false);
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
                accessibilityState={{ busy: pending }}
                disabled={pending}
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
      <FavoriteRejectionNotice />
      {pending ? (
        <View
          style={[
            styles.pendingBanner,
            { borderColor: colors.error, backgroundColor: colors.surfaceSecondary },
          ]}
          testID="detail-pending-banner"
        >
          <AppText variant="label" color="error" testID="detail-pending-title">
            {t('recipeDetail.pending.title')}
          </AppText>
          <AppText variant="caption" color="textSecondary" testID="detail-pending-body">
            {t(retryable ? 'recipeDetail.pending.body' : 'recipeDetail.pending.noIntent')}
          </AppText>
          {recoveryError != null ? (
            <AppText variant="caption" color="error" testID="detail-pending-error">
              {recoveryError}
            </AppText>
          ) : null}
          {discardArm ? (
            <>
              <AppText variant="caption" color="error" testID="detail-pending-discard-warning">
                {t('recipeDetail.pending.discardWarning')}
              </AppText>
              <View style={styles.pendingActions}>
                <Button
                  title={t('recipeDetail.pending.discardConfirm')}
                  variant="danger"
                  loading={recovering === 'discard'}
                  disabled={recovering != null}
                  onPress={discardPending}
                  testID="detail-pending-discard-confirm"
                />
                <Button
                  title={t('common.cancel')}
                  variant="ghost"
                  disabled={recovering != null}
                  onPress={() => setDiscardArm(false)}
                  testID="detail-pending-discard-cancel"
                />
              </View>
            </>
          ) : (
            <View style={styles.pendingActions}>
              {retryable ? (
                <Button
                  title={t('recipeDetail.pending.retry')}
                  variant="primary"
                  loading={recovering === 'retry'}
                  disabled={recovering != null}
                  onPress={retryPending}
                  testID="detail-pending-retry"
                />
              ) : null}
              <Button
                title={t('recipeDetail.pending.discard')}
                variant="ghost"
                disabled={recovering != null}
                onPress={() => setDiscardArm(true)}
                testID="detail-pending-discard"
              />
            </View>
          )}
        </View>
      ) : null}
      <RecipeDetailView recipe={recipe} locale={locale} photoSources={mergedPhotoSources} />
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
  pendingBanner: {
    margin: spacing.lg,
    padding: spacing.md,
    borderWidth: 1,
    borderRadius: radii.md,
    gap: spacing.sm,
  },
  pendingActions: { flexDirection: 'row', gap: spacing.sm, flexWrap: 'wrap' },
});
