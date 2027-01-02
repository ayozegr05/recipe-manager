import { useCallback, useEffect, useMemo, useState } from 'react';
import { RefreshControl, StyleSheet, View } from 'react-native';
import { router, useLocalSearchParams } from 'expo-router';
import { Share2 } from 'lucide-react-native';
import { useI18n } from '@/i18n';
import { useTheme } from '@/design-system/theme/ThemeProvider';
import { iconSizes, iconStrokeWidth, spacing } from '@/design-system/tokens';
import { AppText, Badge, Card, Screen, SearchInput } from '@/design-system/components';
import { type CategoryId } from '@/features/recipes/data/demo-recipes';
import { isValidCategoryIdFormat } from '@/features/recipes/data/local-recipe';
import { useCategories } from '@/features/categories/lib/CategoriesProvider';
import { useRecipes } from '@/features/recipes/lib/RecipesProvider';
import { useFavorites } from '@/features/recipes/lib/FavoritesProvider';
import { filterRecipes } from '@/features/recipes/lib/filter';
import { sortRecipes, type RecipeSortOrder } from '@/features/recipes/lib/sort';
import { getCatalogIngredient, isIngredientId } from '@/features/recipes/data/ingredients';
import type { RecipeDifficulty } from '@recipe-manager/shared';
import { CategoryChips } from '@/features/recipes/components/CategoryChips';
import { FilterBar } from '@/features/recipes/components/FilterBar';
import { MigrationPromptCard } from '@/features/sync/components/MigrationPromptCard';
import { MigrationProgressCard } from '@/features/sync/components/MigrationProgressCard';
import { PendingCreatesBanner } from '@/features/sync/components/PendingCreatesBanner';
import { FavoriteRejectionNotice } from '@/features/recipes/components/FavoriteRejectionNotice';
import { RecipeGrid } from '@/features/recipes/components/RecipeGrid';

/**
 * Deep-link guard (Phase 5.1b): accepts ANY well-formed category
 * reference — the widened wire format, not seed membership — because
 * custom stableIds are valid filter targets now. Malformed strings are
 * still rejected (fail-closed at the navigation boundary); a
 * well-formed but unresolvable id honestly filters to zero results and
 * reports itself for lazy catalog refresh through the chips fallback.
 */
function isCategoryId(value: unknown): value is CategoryId {
  return isValidCategoryIdFormat(value);
}

/**
 * Main recipe collection: branding header, search, social-import CTA
 * (announcement only — the flow lands in a later phase), horizontal
 * category filters and the two-column grid.
 */
export default function RecipesScreen() {
  const { t, locale } = useI18n();
  const { colors } = useTheme();
  const { recipes, migration, refresh: refreshRecipes } = useRecipes();
  const { refresh: refreshCategories } = useCategories();
  const { isFavorite } = useFavorites();
  const params = useLocalSearchParams<{ category?: string }>();
  const [query, setQuery] = useState('');
  const [categoryId, setCategoryId] = useState<CategoryId | undefined>();
  const [favoritesOnly, setFavoritesOnly] = useState(false);
  const [sortOrder, setSortOrder] = useState<RecipeSortOrder>('recent');
  const [difficulty, setDifficulty] = useState<readonly RecipeDifficulty[]>([]);
  const [maxMinutes, setMaxMinutes] = useState<number | undefined>(undefined);
  const [refreshing, setRefreshing] = useState(false);

  /**
   * Pull-to-refresh (Phase 5.1b §3.1b): the ONE sanctioned user-facing
   * catalog trigger beyond mount/recovery. The gesture revalidates BOTH
   * lanes as one unit — the recipes store hydration and the categories
   * catalog refresh run concurrently; each lane keeps its own
   * generation/partition guards, so a pull that spans an account switch
   * can never cross-commit. Lanes never throw (every outcome commits as
   * state), so failures never wedge the spinner and never loop — a
   * failed refresh is retried only by another explicit gesture.
   */
  const handleRefresh = useCallback(() => {
    setRefreshing(true);
    void Promise.all([refreshRecipes(), refreshCategories()])
      .catch(() => undefined)
      .finally(() => setRefreshing(false));
  }, [refreshRecipes, refreshCategories]);

  // The categories screen deep-links here with ?category=<id> — apply it
  // when the param actually changes.
  useEffect(() => {
    if (isCategoryId(params.category)) setCategoryId(params.category);
  }, [params.category]);

  // Chip taps keep the route param in sync with local state. Without
  // this, picking "All" leaves ?category=desserts in the route — and a
  // repeated deep-link to desserts never re-runs the effect above
  // (the dep is unchanged), silently dropping the filter.
  const handleCategorySelect = (id: CategoryId | undefined) => {
    setCategoryId(id);
    router.setParams({ category: id });
  };

  /**
   * Search/filter pipeline (Phase 5.3, D6/D7): fully client-side over
   * the local replica — zero network per keystroke. The catalog-name
   * resolver renders ingredient display names in the ACTIVE locale, so
   * the corpus always matches what the user sees on screen; its identity
   * tracks `t`, which invalidates the memoized corpus on locale switch.
   */
  const resolveCatalogName = useCallback(
    (ingredientId: string) => {
      if (!isIngredientId(ingredientId)) return undefined;
      const entry = getCatalogIngredient(ingredientId);
      return entry ? t(entry.labelKey) : undefined;
    },
    [t],
  );
  const favoriteIds = useMemo(
    () => new Set(recipes.filter((r) => isFavorite(r.id)).map((r) => r.id)),
    [recipes, isFavorite],
  );
  const results = useMemo(() => {
    const filtered = filterRecipes(
      recipes,
      { query, categoryId, favoritesOnly, difficulty, maxMinutes },
      { favoriteIds, resolveCatalogName },
    );
    return sortRecipes(filtered, sortOrder, locale);
  }, [
    recipes,
    query,
    categoryId,
    favoritesOnly,
    difficulty,
    maxMinutes,
    sortOrder,
    favoriteIds,
    resolveCatalogName,
    locale,
  ]);
  const hasActiveFilter =
    query.trim() !== '' ||
    categoryId !== undefined ||
    favoritesOnly ||
    difficulty.length > 0 ||
    maxMinutes !== undefined;

  /**
   * Reset every filter dimension to the full collection — single
   * predictable semantics: text, category, favorites, difficulty and
   * max-time all clear; the sort order is NOT a filter and is kept.
   */
  const handleClearFilters = useCallback(() => {
    setQuery('');
    setDifficulty([]);
    setMaxMinutes(undefined);
    setFavoritesOnly(false);
    setCategoryId(undefined);
    router.setParams({ category: undefined });
  }, []);

  return (
    <Screen>
      <View style={styles.header}>
        <AppText variant="display" accessibilityRole="header">
          {t('app.name')}
        </AppText>
        <AppText variant="caption" color="textSecondary" style={styles.tagline}>
          {t('app.tagline')}
        </AppText>
      </View>

      <SearchInput
        value={query}
        onChangeText={setQuery}
        onClear={() => setQuery('')}
        placeholder={t('common.search.placeholder')}
      />

      <MigrationPromptCard migration={migration} />

      <MigrationProgressCard migration={migration} />

      <PendingCreatesBanner migration={migration} />

      <FavoriteRejectionNotice />

      <Card style={styles.importCta}>
        <View style={styles.importRow}>
          <Share2 size={iconSizes.lg} strokeWidth={iconStrokeWidth} color={colors.primary} />
          <View style={styles.importText}>
            <View style={styles.importTitleRow}>
              <AppText variant="label" style={styles.importTitle}>
                {t('recipes.importCta.title')}
              </AppText>
              <Badge label={t('common.comingSoon')} variant="neutral" />
            </View>
            <AppText variant="caption" color="textSecondary">
              {t('recipes.importCta.body')}
            </AppText>
          </View>
        </View>
      </Card>

      <CategoryChips selected={categoryId} onSelect={handleCategorySelect} />

      <FilterBar
        favoritesOnly={favoritesOnly}
        onToggleFavorites={() => setFavoritesOnly((current) => !current)}
        sortOrder={sortOrder}
        onSortChange={setSortOrder}
        difficulty={difficulty}
        onDifficultyChange={setDifficulty}
        maxMinutes={maxMinutes}
        onMaxMinutesChange={setMaxMinutes}
        hasActiveFilters={hasActiveFilter}
        onClearAll={handleClearFilters}
      />

      <View style={styles.sectionHeader}>
        <AppText
          variant="heading"
          numberOfLines={1}
          style={styles.sectionTitle}
          accessibilityRole="header"
        >
          {t('recipes.collection.title')}
        </AppText>
        <AppText variant="caption" color="textSecondary" numberOfLines={1}>
          {t('recipes.count', { count: results.length })}
        </AppText>
      </View>

      <RecipeGrid
        recipes={results}
        emptyTitle={hasActiveFilter ? t('recipes.noResults.title') : t('recipes.empty.title')}
        emptyMessage={hasActiveFilter ? t('recipes.noResults.body') : t('recipes.empty.body')}
        listResetKey={`${categoryId ?? 'all'}|${query}|${sortOrder}|${favoritesOnly ? 'fav' : ''}|${difficulty.join(',')}|${maxMinutes ?? ''}`}
        refreshControl={
          <RefreshControl
            testID="recipes-refresh-control"
            refreshing={refreshing}
            onRefresh={handleRefresh}
          />
        }
      />
    </Screen>
  );
}

const styles = StyleSheet.create({
  header: { marginBottom: spacing.sm },
  tagline: { marginTop: -spacing.xs },
  importCta: { marginTop: spacing.md },
  importRow: { flexDirection: 'row', gap: spacing.md, alignItems: 'flex-start' },
  importText: { flex: 1, gap: spacing.xxs },
  importTitleRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: spacing.sm,
    flexWrap: 'wrap',
  },
  // Let the title shrink under font scaling so the badge never leaves the card.
  importTitle: { flexShrink: 1 },
  // Section header: 16 dp below the chips, 12 dp above the grid — fixed
  // spacing regardless of the result count.
  sectionHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginTop: spacing.lg,
    marginBottom: spacing.md,
  },
  // Let the title shrink before the count wraps under font scaling.
  sectionTitle: { flexShrink: 1, marginRight: spacing.sm },
});
