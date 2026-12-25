/**
 * Consent prompt (Phase 4D.7, design §3/§8) — the explicit opt-in
 * surface. Rendered by the collection screen when the controller gates
 * it visible: authed + guest partition holds ≥1 record + consent
 * `'pending'` (or `'later'` from a previous sign-in). Zero remote
 * writes exist before the user taps "Sync now" — that tap IS the
 * consent act (E4D.1).
 */
import { useState } from 'react';
import { Alert, StyleSheet, View } from 'react-native';
import { useI18n } from '@/i18n';
import { spacing } from '@/design-system/tokens';
import { AppText, Button, Card } from '@/design-system/components';
import type { MigrationSurface } from '../use-migration-controller';

export function MigrationPromptCard({ migration }: { migration: MigrationSurface }) {
  const { t } = useI18n();
  const [starting, setStarting] = useState(false);
  if (!migration.promptVisible) return null;

  const confirmNever = () =>
    Alert.alert(t('migration.prompt.neverConfirm.title'), t('migration.prompt.neverConfirm.body'), [
      { text: t('common.cancel'), style: 'cancel' },
      {
        text: t('migration.prompt.neverConfirm.confirm'),
        style: 'destructive',
        onPress: () => void migration.neverAskAgain(),
      },
    ]);

  const start = async () => {
    setStarting(true);
    try {
      await migration.startMigration();
    } finally {
      setStarting(false);
    }
  };

  return (
    <View style={styles.card} testID="migration-prompt">
      <Card>
        <View style={styles.stack}>
          <AppText variant="heading" accessibilityRole="header">
            {t('migration.prompt.title')}
          </AppText>
          <AppText variant="body" color="textSecondary">
            {t('migration.prompt.body', { count: migration.migratableCount })}
          </AppText>
          {migration.actError != null ? (
            <AppText variant="caption" color="error" testID="migration-prompt-error">
              {t('migration.actError')}
            </AppText>
          ) : null}
          <View style={styles.actions}>
            <Button
              title={t('migration.prompt.syncNow')}
              onPress={() => void start()}
              loading={starting || migration.working}
              testID="migration-sync-now"
            />
            <View style={styles.secondaryRow}>
              <Button
                title={t('migration.prompt.later')}
                variant="secondary"
                disabled={migration.working}
                onPress={() => void migration.decideLater()}
                testID="migration-decide-later"
              />
              <Button
                title={t('migration.prompt.never')}
                variant="ghost"
                disabled={migration.working}
                onPress={confirmNever}
                testID="migration-never-ask"
              />
            </View>
          </View>
        </View>
      </Card>
    </View>
  );
}

const styles = StyleSheet.create({
  card: { marginTop: spacing.md },
  stack: { gap: spacing.sm },
  actions: { gap: spacing.sm, marginTop: spacing.xs },
  secondaryRow: { flexDirection: 'row', gap: spacing.sm, flexWrap: 'wrap' },
});
