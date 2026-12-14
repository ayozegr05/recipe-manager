import { useState } from 'react';
import { Alert, Image, Linking, Pressable, StyleSheet, View } from 'react-native';
import type { ImageSourcePropType } from 'react-native';
import ingredientCredits from '../../assets/demo/ingredients/CREDITS.json';
import recipeCredits from '../../assets/demo/recipes/CREDITS.json';
import { useI18n } from '@/i18n';
import type { MessageKey } from '@/i18n/locales/en';
import { useTheme } from '@/design-system/theme/ThemeProvider';
import { radii, spacing } from '@/design-system/tokens';
import { AppText, Card, Screen } from '@/design-system/components';
import { DEMO_RECIPES } from '@/features/recipes/data/demo-recipes';
import { INGREDIENT_IMAGES } from '@/features/recipes/data/ingredient-assets';
import { getCatalogIngredient } from '@/features/recipes/data/ingredients';
import type { IngredientId } from '@/features/recipes/data/ingredients';

type ModificationType = 'cropped-resized' | 'resized' | 'unmodified' | 'other';

type Credit = {
  id: string;
  title: string;
  url: string;
  artist: string;
  license: string;
  source: string;
  licenseUrl: string;
  modified: string;
  modificationType: ModificationType;
};

const recipeImages = new Map(DEMO_RECIPES.map((r) => [r.id, r.image]));
const recipeTitles = new Map(DEMO_RECIPES.map((r) => [r.id, r.title]));

// Vertical-only hit expansion: adjacent controls share a wrapped row,
// so a horizontal hitSlop would make neighbouring targets overlap.
const LINK_HIT_SLOP = { top: 8, bottom: 8 } as const;

const MOD_KEYS: Record<ModificationType, MessageKey> = {
  'cropped-resized': 'credits.mod.croppedResized',
  resized: 'credits.mod.resized',
  unmodified: 'credits.mod.unmodified',
  other: 'credits.mod.other',
};

/**
 * In-app attribution for the bundled demo photography — generated from
 * the CREDITS.json manifests so it can never drift from the assets that
 * actually ship. Reachable from Settings → About → Image credits.
 * Full provenance (original title, file URL, processing detail) stays in
 * CREDITS.json; the list keeps a compact, readable summary.
 */
export default function CreditsScreen() {
  const { t } = useI18n();
  const { colors } = useTheme();
  const [expandedId, setExpandedId] = useState<string | null>(null);

  const openLink = (url: string) => {
    Linking.openURL(url).catch(() => Alert.alert(t('credits.linkError')));
  };

  const renderEntry = (credit: Credit, image: ImageSourcePropType | undefined, name: string) => {
    const expanded = expandedId === credit.id;
    return (
      <View key={credit.id} style={styles.entry}>
        {image ? (
          <Image
            source={image}
            style={styles.thumb}
            accessible={false}
            accessibilityIgnoresInvertColors
          />
        ) : null}
        <View style={styles.entryBody}>
          <AppText variant="body" numberOfLines={2}>
            {name}
          </AppText>
          <AppText variant="caption" color="textSecondary">
            {t('credits.photoBy', { artist: credit.artist })}
          </AppText>
          <View style={styles.linkRow}>
            <Pressable
              onPress={() => openLink(credit.source)}
              accessibilityRole="link"
              accessibilityLabel={t('credits.sourceOf', { title: credit.title })}
              hitSlop={LINK_HIT_SLOP}
              style={styles.link}
            >
              <AppText variant="caption" color="primary" style={styles.linkText}>
                {t('credits.source')}
              </AppText>
            </Pressable>
            <AppText variant="caption" color="textSecondary">
              {' · '}
            </AppText>
            <Pressable
              onPress={() => openLink(credit.licenseUrl)}
              accessibilityRole="link"
              accessibilityLabel={t('credits.license', { license: credit.license })}
              hitSlop={LINK_HIT_SLOP}
              style={styles.link}
            >
              <AppText variant="caption" color="primary" style={styles.linkText}>
                {credit.license}
              </AppText>
            </Pressable>
            <AppText variant="caption" color="textSecondary">
              {' · '}
            </AppText>
            <Pressable
              onPress={() => setExpandedId(expanded ? null : credit.id)}
              accessibilityRole="button"
              accessibilityState={{ expanded }}
              hitSlop={LINK_HIT_SLOP}
              style={styles.link}
            >
              <AppText variant="caption" color="primary" style={styles.linkText}>
                {expanded ? t('credits.less') : t('credits.more')}
              </AppText>
            </Pressable>
          </View>
          {expanded ? (
            <View style={styles.detail}>
              <AppText variant="caption" color="textSecondary">
                {t('credits.originalTitle', { title: credit.title })}
              </AppText>
              <AppText variant="caption" color="textSecondary">
                {t(MOD_KEYS[credit.modificationType] ?? MOD_KEYS.other)}
              </AppText>
              <AppText variant="caption" color="textSecondary">
                {credit.modified}
              </AppText>
            </View>
          ) : null}
        </View>
      </View>
    );
  };

  return (
    <Screen scroll>
      <AppText variant="heading" style={styles.groupTitle} accessibilityRole="header">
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

      <AppText variant="heading" style={styles.groupTitle} accessibilityRole="header">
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
    width: 36,
    height: 36,
    borderRadius: radii.sm,
    marginRight: spacing.md,
  },
  entryBody: { flex: 1 },
  linkRow: {
    flexDirection: 'row',
    alignItems: 'center',
    flexWrap: 'wrap',
    marginTop: spacing.xs,
  },
  link: { minHeight: 28, justifyContent: 'center' },
  linkText: { textDecorationLine: 'underline' },
  detail: { marginTop: spacing.xs },
  divider: { height: StyleSheet.hairlineWidth },
});
