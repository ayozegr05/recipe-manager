import { useEffect, useMemo } from 'react';
import { StyleSheet, View } from 'react-native';
import { router, type Href } from 'expo-router';
import { useI18n } from '@/i18n';
import { spacing } from '@/design-system/tokens';
import { AppText, Badge, Card, Screen } from '@/design-system/components';
import { CATEGORY_LABEL_KEYS, RECIPE_CATEGORIES } from '@/features/recipes/data/demo-recipes';
import { useCategories } from '@/features/categories/lib/CategoriesProvider';
import { useRecipes } from '@/features/recipes/lib/RecipesProvider';
import { countByCategory } from '@/features/recipes/lib/filter';
import type { MessageKey } from '@/i18n/locales/en';

/**
 * Category overview: localized names + recipe counts per stable id.
 * Tapping a row deep-links to the collection pre-filtered by that id.
 */
export default function CategoriesScreen() {
  const { t } = useI18n();
  const { recipes } = useRecipes();
  const { customs, resolveCategory, status, observeCategoryId } = useCategories();
  const counts = useMemo(() => countByCategory(recipes), [recipes]);
  // Ids referenced by recipes that the catalog cannot resolve — seeds
  // and known customs excluded by construction; stable order so rows
  // never flicker between renders.
  const unknownIds = useMemo(
    () =>
      status !== 'ready'
        ? []
        : Object.keys(counts)
            .filter((id) => (counts[id] ?? 0) > 0 && resolveCategory(id).kind === 'unknown')
            .sort(),
    [counts, resolveCategory, status],
  );

  // Lazy staleness report (E5B.6): every unknown id observed in the
  // recipe collection is evidence the catalog is stale — the provider
  // dedups and triggers one refresh per id per catalog generation.
  // Effect-scheduled, never a render-phase side effect.
  useEffect(() => {
    for (const id of unknownIds) observeCategoryId(id);
  }, [unknownIds, observeCategoryId]);

  return (
    <Screen>
      <AppText variant="display" style={styles.title} accessibilityRole="header">
        {t('categories.title')}
      </AppText>
      <View style={styles.list}>
        {RECIPE_CATEGORIES.map((id) => (
          <Card
            key={id}
            // The group-qualified pathname (/(tabs)/index) resolves to the
            // URL "/index", which matches nothing — the tab index only
            // matches "/" (verified against expo-router's getStateFromPath).
            // Typed routes don't emit bare "/", hence the cast.
            onPress={() => router.navigate(`/?category=${id}` as Href)}
            accessibilityLabel={t(CATEGORY_LABEL_KEYS[id] as MessageKey)}
          >
            <View style={styles.row}>
              <AppText variant="heading">{t(CATEGORY_LABEL_KEYS[id] as MessageKey)}</AppText>
              <Badge label={t('recipes.count', { count: counts[id] ?? 0 })} variant="neutral" />
            </View>
          </Card>
        ))}
        {/* Custom rows — the owner's catalog, visually distinguished by
            the custom badge; counts accumulate under the same stableId
            keys. Management affordances (rename/delete) are 5.1c scope
            and deliberately absent here. */}
        {customs.map((custom) => (
          <Card
            key={custom.stableId}
            onPress={() => router.navigate(`/?category=${custom.stableId}` as Href)}
            accessibilityLabel={custom.name}
          >
            <View style={styles.row}>
              <View style={styles.customLabel}>
                <AppText variant="heading">{custom.name}</AppText>
                <Badge label={t('categories.customBadge')} variant="accent" />
              </View>
              <Badge
                label={t('recipes.count', { count: counts[custom.stableId] ?? 0 })}
                variant="neutral"
              />
            </View>
          </Card>
        ))}
        {/* Unknown-id fallback rows (E5B.5): recipes referencing ids the
            catalog cannot resolve still COUNT — the neutral row keeps
            the tally honest instead of silently dropping them, and the
            lazy refresh their observation triggered re-labels the row
            with the real name once the catalog self-heals (E5B.6). */}
        {unknownIds.map((id) => (
          <Card
            key={id}
            onPress={() => router.navigate(`/?category=${id}` as Href)}
            accessibilityLabel={t('categories.unknown')}
          >
            <View style={styles.row}>
              <AppText variant="heading" color="textSecondary">
                {t('categories.unknown')}
              </AppText>
              <Badge label={t('recipes.count', { count: counts[id] ?? 0 })} variant="neutral" />
            </View>
          </Card>
        ))}
      </View>
    </Screen>
  );
}

const styles = StyleSheet.create({
  title: { marginBottom: spacing.lg },
  list: { gap: spacing.md },
  customLabel: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm, flexShrink: 1 },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
});
