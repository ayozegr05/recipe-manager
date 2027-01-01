import { useEffect, useMemo, useState } from 'react';
import { StyleSheet, View } from 'react-native';
import { router, type Href } from 'expo-router';
import { Pencil, Plus, Trash2 } from 'lucide-react-native';
import { useI18n } from '@/i18n';
import { spacing } from '@/design-system/tokens';
import { AppText, Badge, Button, Card, IconButton, Screen } from '@/design-system/components';
import { CATEGORY_LABEL_KEYS, RECIPE_CATEGORIES } from '@/features/recipes/data/demo-recipes';
import { useCategories } from '@/features/categories/lib/CategoriesProvider';
import { useRecipes } from '@/features/recipes/lib/RecipesProvider';
import { countByCategory } from '@/features/recipes/lib/filter';
import { CategoryEditorSheet } from '@/features/categories/components/CategoryEditorSheet';
import { CategoryDeleteFlow } from '@/features/categories/components/CategoryDeleteFlow';
import type { CachedCategory } from '@/features/categories/lib/categories-store';
import type { MessageKey } from '@/i18n/locales/en';

/** Server-enforced ceiling (design §3.1) — mirrored here ONLY to
 * render the honest disabled affordance; the server stays authoritative. */
const CUSTOM_CATEGORY_LIMIT = 24;

/**
 * Category overview: localized names + recipe counts per stable id.
 * Tapping a row deep-links to the collection pre-filtered by that id.
 * Custom rows carry the management affordances (rename/delete, Phase
 * 5.1c) — seeds never do: the server enforces their immutability and
 * the UI honestly never offers what cannot succeed (E5C.6).
 */
export default function CategoriesScreen() {
  const { t } = useI18n();
  const { recipes, refresh: refreshRecipes } = useRecipes();
  const { customs, resolveCategory, status, observeCategoryId, ownerKey, categoryMutationBusy } =
    useCategories();
  const counts = useMemo(() => countByCategory(recipes), [recipes]);
  const [editor, setEditor] = useState<
    { mode: 'create' } | { mode: 'rename'; stableId: string; initialName: string } | null
  >(null);
  const [deleteTarget, setDeleteTarget] = useState<CachedCategory | null>(null);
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

  // Category management is an authenticated-lane feature (the server
  // scopes customs per owner); the guest lane keeps the read-only
  // seeds view it has always had.
  const authed = ownerKey !== 'guest';
  const limitReached = customs.length >= CUSTOM_CATEGORY_LIMIT;

  return (
    <Screen>
      <AppText variant="display" style={styles.title} accessibilityRole="header">
        {t('categories.title')}
      </AppText>
      {authed ? (
        <View style={styles.createRow}>
          <Button
            title={t('categories.manage.createCta')}
            icon={Plus}
            variant="secondary"
            onPress={() => setEditor({ mode: 'create' })}
            disabled={limitReached || categoryMutationBusy}
            testID="category-create-cta"
          />
          {limitReached ? (
            <AppText variant="body" color="textSecondary" style={styles.limitNote}>
              {t('categories.manage.limitReached', { count: CUSTOM_CATEGORY_LIMIT })}
            </AppText>
          ) : null}
        </View>
      ) : null}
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
            keys. Rename/delete affordances are custom-only (seeds are
            immutable server-side) and disabled while any mutation of
            this session is in flight (double-submit guard made visible). */}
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
              <View style={styles.rowEnd}>
                <Badge
                  label={t('recipes.count', { count: counts[custom.stableId] ?? 0 })}
                  variant="neutral"
                />
                {authed ? (
                  <>
                    <IconButton
                      icon={Pencil}
                      accessibilityLabel={t('categories.manage.renameA11y', {
                        name: custom.name,
                      })}
                      tone="text"
                      disabled={categoryMutationBusy}
                      onPress={() =>
                        setEditor({
                          mode: 'rename',
                          stableId: custom.stableId,
                          initialName: custom.name,
                        })
                      }
                      testID={`category-rename-${custom.stableId}`}
                    />
                    <IconButton
                      icon={Trash2}
                      accessibilityLabel={t('categories.manage.deleteA11y', {
                        name: custom.name,
                      })}
                      tone="error"
                      disabled={categoryMutationBusy}
                      onPress={() => setDeleteTarget(custom)}
                      testID={`category-delete-${custom.stableId}`}
                    />
                  </>
                ) : null}
              </View>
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
      <CategoryEditorSheet
        visible={editor != null}
        mode={editor?.mode ?? 'create'}
        stableId={editor?.mode === 'rename' ? editor.stableId : undefined}
        initialName={editor?.mode === 'rename' ? editor.initialName : undefined}
        onClose={() => setEditor(null)}
      />
      <CategoryDeleteFlow
        visible={deleteTarget != null}
        category={deleteTarget}
        usageCount={deleteTarget ? (counts[deleteTarget.stableId] ?? 0) : 0}
        onClose={() => setDeleteTarget(null)}
        onSuccess={() => void refreshRecipes()}
      />
    </Screen>
  );
}

const styles = StyleSheet.create({
  title: { marginBottom: spacing.lg },
  createRow: { marginBottom: spacing.lg, gap: spacing.sm },
  limitNote: { marginTop: spacing.xs },
  list: { gap: spacing.md },
  customLabel: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm, flexShrink: 1 },
  rowEnd: { flexDirection: 'row', alignItems: 'center', gap: spacing.xs },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
});
