import { Pressable, StyleSheet, View } from 'react-native';
import Constants from 'expo-constants';
import { router, type Href } from 'expo-router';
import { useI18n } from '@/i18n';
import type { LanguagePreference } from '@/i18n';
import type { MessageKey } from '@/i18n/locales/en';
import { useTheme } from '@/design-system/theme/ThemeProvider';
import type { AppearancePreference } from '@/design-system/tokens';
import { spacing } from '@/design-system/tokens';
import { AppText, Card, Chip, Screen } from '@/design-system/components';
import { AccountCard } from '@/features/settings/AccountCard';
import { MigrationSettingsCard } from '@/features/sync/components/MigrationSettingsCard';
import { useRecipes } from '@/features/recipes/lib/RecipesProvider';
import { DevHealthCard } from '@/features/settings/DevHealthCard';

const APPEARANCE_OPTIONS: { id: AppearancePreference; label: MessageKey }[] = [
  { id: 'system', label: 'common.appearance.system' },
  { id: 'light', label: 'common.appearance.light' },
  { id: 'dark', label: 'common.appearance.dark' },
];

const LANGUAGE_OPTIONS: { id: LanguagePreference; label: MessageKey }[] = [
  { id: 'auto', label: 'common.language.auto' },
  { id: 'es', label: 'common.language.es' },
  { id: 'en', label: 'common.language.en' },
];

const APP_VERSION = Constants.expoConfig?.version ?? '—';

/**
 * Real settings screen exposing the Phase 2A preferences — appearance
 * and language apply app-wide and persist. Developer diagnostics (API
 * health, dev-only showcase link) live at the bottom, clearly separated.
 */
export default function SettingsScreen() {
  const { t, preference: language, setPreference: setLanguage } = useI18n();
  const { preference: appearance, setPreference: setAppearance } = useTheme();
  const { migration } = useRecipes();

  return (
    <Screen scroll>
      <AppText variant="display" style={styles.title} accessibilityRole="header">
        {t('settings.title')}
      </AppText>

      <AppText variant="heading" style={styles.sectionTitle} accessibilityRole="header">
        {t('settings.account.title')}
      </AppText>
      <AccountCard />

      <AppText variant="heading" style={styles.sectionTitle} accessibilityRole="header">
        {t('migration.settings.title')}
      </AppText>
      <MigrationSettingsCard migration={migration} />
      <Card style={styles.section}>
        <Pressable
          onPress={() => router.push('/settings/manage-photos' as Href)}
          accessibilityRole="button"
          hitSlop={8}
          style={styles.creditsRow}
          testID="settings-manage-photos-link"
        >
          <AppText variant="body" color="primary">
            {t('settings.managePhotos.title')}
          </AppText>
        </Pressable>
      </Card>

      <AppText variant="heading" style={styles.sectionTitle} accessibilityRole="header">
        {t('common.appearance.title')}
      </AppText>
      <Card style={styles.section}>
        <View style={styles.chipRow}>
          {APPEARANCE_OPTIONS.map((option) => (
            <Chip
              key={option.id}
              label={t(option.label)}
              selected={appearance === option.id}
              onPress={() => setAppearance(option.id)}
            />
          ))}
        </View>
      </Card>

      <AppText variant="heading" style={styles.sectionTitle} accessibilityRole="header">
        {t('common.language.title')}
      </AppText>
      <Card style={styles.section}>
        <View style={styles.chipRow}>
          {LANGUAGE_OPTIONS.map((option) => (
            <Chip
              key={option.id}
              label={t(option.label)}
              selected={language === option.id}
              onPress={() => setLanguage(option.id)}
            />
          ))}
        </View>
      </Card>

      <AppText variant="heading" style={styles.sectionTitle} accessibilityRole="header">
        {t('settings.about.title')}
      </AppText>
      <Card style={styles.section}>
        <View style={styles.aboutRow}>
          <AppText variant="body">{t('app.name')}</AppText>
          <AppText variant="body" color="textSecondary">
            {t('settings.about.version', { version: APP_VERSION })}
          </AppText>
        </View>
        <Pressable
          onPress={() => router.push('/credits')}
          accessibilityRole="button"
          hitSlop={8}
          style={styles.creditsRow}
        >
          <AppText variant="body" color="primary">
            {t('settings.about.credits')}
          </AppText>
        </Pressable>
      </Card>

      <AppText variant="heading" style={styles.sectionTitle} accessibilityRole="header">
        {t('settings.developer.title')}
      </AppText>
      <DevHealthCard />
    </Screen>
  );
}

const styles = StyleSheet.create({
  title: { marginBottom: spacing.lg },
  sectionTitle: { marginTop: spacing.lg, marginBottom: spacing.sm },
  section: { paddingVertical: spacing.md },
  chipRow: { flexDirection: 'row', flexWrap: 'wrap', gap: spacing.sm },
  aboutRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  creditsRow: { marginTop: spacing.sm, minHeight: 44, justifyContent: 'center' },
});
