import { Redirect } from 'expo-router';
import { useState, type ReactNode } from 'react';
import { StyleSheet, View } from 'react-native';
import { Heart, Plus, Settings } from 'lucide-react-native';
import { useTheme } from '@/design-system/theme/ThemeProvider';
import type { AppearancePreference } from '@/design-system/tokens';
import { spacing } from '@/design-system/tokens';
import { useI18n, type LanguagePreference } from '@/i18n';
import {
  AppText,
  Badge,
  Button,
  Card,
  Chip,
  Divider,
  EmptyState,
  ErrorState,
  IconButton,
  LoadingState,
  Screen,
  SearchInput,
  TextInput,
} from '@/design-system/components';

/**
 * Development-only component showcase. Guarded by __DEV__: in
 * production builds this route redirects to the collection. It is never
 * linked from product navigation — the only entry point is the dev-only
 * link in Settings → Developer.
 */
export default function DesignSystemShowcase() {
  if (!__DEV__) return <Redirect href="/(tabs)/index" />;
  return <Showcase />;
}

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <View style={styles.section}>
      <AppText variant="heading">{title}</AppText>
      <View style={styles.sectionBody}>{children}</View>
    </View>
  );
}

function Showcase() {
  const { preference, setPreference } = useTheme();
  const { preference: lang, setPreference: setLang, t } = useI18n();
  const [searchQuery, setSearchQuery] = useState('');

  const appearances: AppearancePreference[] = ['system', 'light', 'dark'];
  const languages: { pref: LanguagePreference; label: string }[] = [
    { pref: 'auto', label: t('common.language.auto') },
    { pref: 'en', label: 'English' },
    { pref: 'es', label: 'Español' },
  ];

  return (
    <Screen scroll>
      <View style={styles.body}>
        <Section title={t('common.appearance.title')}>
          <View style={styles.row}>
            {appearances.map((a) => (
              <Chip
                key={a}
                label={t(`common.appearance.${a}` as const)}
                selected={preference === a}
                onPress={() => setPreference(a)}
              />
            ))}
          </View>
        </Section>

        <Section title={t('common.language.title')}>
          <View style={styles.row}>
            {languages.map(({ pref, label }) => (
              <Chip
                key={pref}
                label={label}
                selected={lang === pref}
                onPress={() => setLang(pref)}
              />
            ))}
          </View>
        </Section>

        <Divider />

        <Section title={t('dev.showcase.section.typography')}>
          <AppText variant="display">Display — Lora 30</AppText>
          <AppText variant="title">Title — Lora 22</AppText>
          <AppText variant="heading">Heading — Inter SemiBold 17</AppText>
          <AppText variant="body">
            Body — Inter 15. {t('dev.showcase.demo.interpolation', { name: 'Ayoze' })}
          </AppText>
          <AppText variant="label">Label — Inter Medium 14</AppText>
          <AppText variant="caption" color="textSecondary">
            Caption — Inter 12 · {t('items.count', { count: 3 })}
          </AppText>
        </Section>

        <Section title={t('dev.showcase.section.buttons')}>
          <Button title="Primary" onPress={() => {}} />
          <Button title="Secondary" variant="secondary" onPress={() => {}} />
          <Button title="Ghost" variant="ghost" onPress={() => {}} />
          <Button title="Danger" variant="danger" onPress={() => {}} />
          <Button title="Loading" loading onPress={() => {}} />
          <Button title="Disabled" disabled onPress={() => {}} />
          <View style={styles.row}>
            <IconButton icon={Heart} accessibilityLabel="Favorite" onPress={() => {}} />
            <IconButton icon={Plus} tone="text" accessibilityLabel="Add" onPress={() => {}} />
            <IconButton
              icon={Settings}
              tone="textSecondary"
              accessibilityLabel="Settings"
              onPress={() => {}}
            />
            <IconButton icon={Heart} tone="error" accessibilityLabel="Remove" onPress={() => {}} />
            <IconButton icon={Heart} disabled accessibilityLabel="Disabled" onPress={() => {}} />
          </View>
        </Section>

        <Section title={t('dev.showcase.section.inputs')}>
          <TextInput label="Recipe name" placeholder="Paella valenciana" />
          <TextInput label="With error" placeholder="Required" error="This field is required" />
          <TextInput label="Disabled" placeholder="Not editable" editable={false} />
          <SearchInput
            value={searchQuery}
            onChangeText={setSearchQuery}
            onClear={() => setSearchQuery('')}
          />
        </Section>

        <Section title={t('dev.showcase.section.cards')}>
          <Card>
            <AppText variant="heading">Card — static</AppText>
            <AppText variant="body" color="textSecondary">
              Surface, 16 px radius, hairline border.
            </AppText>
          </Card>
          <Card onPress={() => {}} accessibilityLabel="Pressable card">
            <AppText variant="heading">Card — pressable</AppText>
            <AppText variant="body" color="textSecondary">
              Button role + pressed opacity.
            </AppText>
          </Card>
        </Section>

        <Section title={t('dev.showcase.section.chips')}>
          <View style={styles.row}>
            <Chip label="All" selected onPress={() => {}} />
            <Chip label="Mains" onPress={() => {}} />
            <Chip label="Desserts" onPress={() => {}} />
            <Chip label="Disabled" disabled onPress={() => {}} />
          </View>
          <View style={styles.row}>
            <Badge label="Accent" variant="accent" />
            <Badge label="Neutral" variant="neutral" />
            <Badge label="Error" variant="error" />
          </View>
        </Section>

        <Section title={t('dev.showcase.section.states')}>
          <LoadingState />
          <EmptyState
            message="No recipes match your filters."
            actionTitle="Add recipe"
            onAction={() => {}}
          />
          <ErrorState message="Could not reach the API." onRetry={() => {}} />
        </Section>
      </View>
    </Screen>
  );
}

const styles = StyleSheet.create({
  body: { paddingVertical: spacing.lg, gap: spacing.lg },
  section: { gap: spacing.md },
  sectionBody: { gap: spacing.md },
  row: { flexDirection: 'row', flexWrap: 'wrap', gap: spacing.sm },
});
