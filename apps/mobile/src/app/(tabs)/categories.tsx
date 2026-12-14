import { useMemo } from 'react';
import { StyleSheet, View } from 'react-native';
import { router, type Href } from 'expo-router';
import { useI18n } from '@/i18n';
import { spacing } from '@/design-system/tokens';
import { AppText, Badge, Card, Screen } from '@/design-system/components';
import { CATEGORY_LABEL_KEYS, RECIPE_CATEGORIES } from '@/features/recipes/data/demo-recipes';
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
  const counts = useMemo(() => countByCategory(recipes), [recipes]);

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
              <Badge label={t('recipes.count', { count: counts[id] })} variant="neutral" />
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
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
});
