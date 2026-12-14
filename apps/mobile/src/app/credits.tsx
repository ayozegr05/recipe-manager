import { Image, Linking, Pressable, StyleSheet, View } from 'react-native';
import type { ImageSourcePropType } from 'react-native';
import ingredientCredits from '../../assets/demo/ingredients/CREDITS.json';
import recipeCredits from '../../assets/demo/recipes/CREDITS.json';
import { useI18n } from '@/i18n';
import { useTheme } from '@/design-system/theme/ThemeProvider';
import { radii, spacing } from '@/design-system/tokens';
import { AppText, Card, Screen } from '@/design-system/components';
import { DEMO_RECIPES } from '@/features/recipes/data/demo-recipes';
import { INGREDIENT_IMAGES } from '@/features/recipes/data/ingredient-assets';
import { getCatalogIngredient } from '@/features/recipes/data/ingredients';
import type { IngredientId } from '@/features/recipes/data/ingredients';

type Credit = {
  id: string;
  title: string;
  url: string;
  artist: string;
  license: string;
  source: string;
  licenseUrl: string;
  modified?: string;
};

const recipeImages = new Map(DEMO_RECIPES.map((r) => [r.id, r.image]));
const recipeTitles = new Map(DEMO_RECIPES.map((r) => [r.id, r.title]));

/**
 * In-app attribution for the bundled demo photography — generated from
 * the CREDITS.json manifests so it can never drift from the assets that
 * actually ship. Reachable from Settings → About → Image credits.
 */
export default function CreditsScreen() {
  const { t } = useI18n();
  const { colors } = useTheme();

  const renderEntry = (credit: Credit, image: ImageSourcePropType | undefined, name: string) => (
    <View key={credit.id} style={styles.entry}>
      {image ? (
        <Image source={image} style={styles.thumb} accessibilityIgnoresInvertColors />
      ) : null}
      <View style={styles.entryBody}>
        <AppText variant="body" numberOfLines={2}>
          {name}
        </AppText>
        <AppText variant="caption" color="textSecondary" numberOfLines={2}>
          {t('credits.photoBy', { artist: credit.artist })}
        </AppText>
        <View style={styles.linkRow}>
          <Pressable
            onPress={() => Linking.openURL(credit.source)}
            accessibilityRole="link"
            accessibilityLabel={t('credits.source')}
            hitSlop={8}
            style={styles.link}
          >
            <AppText variant="caption" color="primary" style={styles.linkText}>
              {t('credits.source')}
            </AppText>
          </Pressable>
          <Pressable
            onPress={() => Linking.openURL(credit.licenseUrl)}
            accessibilityRole="link"
            accessibilityLabel={t('credits.license', { license: credit.license })}
            hitSlop={8}
            style={styles.link}
          >
            <AppText variant="caption" color="primary" style={styles.linkText}>
              {credit.license}
            </AppText>
          </Pressable>
        </View>
        {credit.modified ? (
          <AppText variant="caption" color="textSecondary" style={styles.modified}>
            {t('credits.modified')}
          </AppText>
        ) : null}
      </View>
    </View>
  );

  return (
    <Screen scroll>
      <AppText variant="heading" style={styles.groupTitle}>
        {t('credits.recipes')}
      </AppText>
      <Card style={styles.group}>
        {(recipeCredits as Credit[]).map((credit, i) => (
          <View key={credit.id}>
            {i > 0 ? <View style={[styles.divider, { backgroundColor: colors.border }]} /> : null}
            {renderEntry(
              credit,
              recipeImages.get(credit.id),
              recipeTitles.get(credit.id) ?? credit.id,
            )}
          </View>
        ))}
      </Card>

      <AppText variant="heading" style={styles.groupTitle}>
        {t('credits.ingredients')}
      </AppText>
      <Card style={styles.group}>
        {(ingredientCredits as Credit[]).map((credit, i) => {
          const ingredientId = credit.id as IngredientId;
          const entry = getCatalogIngredient(ingredientId);
          return (
            <View key={credit.id}>
              {i > 0 ? <View style={[styles.divider, { backgroundColor: colors.border }]} /> : null}
              {renderEntry(
                credit,
                INGREDIENT_IMAGES[ingredientId],
                entry ? t(entry.labelKey) : credit.id,
              )}
            </View>
          );
        })}
      </Card>
    </Screen>
  );
}

const styles = StyleSheet.create({
  groupTitle: { marginTop: spacing.md, marginBottom: spacing.sm },
  group: { paddingVertical: spacing.sm },
  entry: { flexDirection: 'row', alignItems: 'flex-start', paddingVertical: spacing.sm },
  thumb: {
    width: 56,
    height: 56,
    borderRadius: radii.sm,
    marginRight: spacing.md,
  },
  entryBody: { flex: 1 },
  linkRow: { flexDirection: 'row', gap: spacing.md, marginTop: spacing.xs },
  link: { minHeight: 28, justifyContent: 'center' },
  linkText: { textDecorationLine: 'underline' },
  modified: { marginTop: spacing.xs },
  divider: { height: StyleSheet.hairlineWidth },
});
