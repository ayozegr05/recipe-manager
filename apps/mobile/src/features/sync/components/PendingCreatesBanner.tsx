/**
 * Pending creates banner (Phase 4D.7, design §8/§10) — the durable
 * create intents the remote store carries: uncertain outcomes being
 * reconciled, migration-bound intents held for authorization,
 * conflicts and corrupt payloads. The settlement vocabulary is never
 * collapsed — each state is labeled for what it actually is.
 *
 * Discard is LOCAL-only and the confirmation says so exactly: it can
 * never cancel anything server-side, and a late commit may still land
 * (same doctrine as the write-intents discard).
 */
import { Alert, StyleSheet, View } from 'react-native';
import { useI18n } from '@/i18n';
import type { MessageKey } from '@/i18n/locales/en';
import { spacing } from '@/design-system/tokens';
import { AppText, Badge, Button, Card } from '@/design-system/components';
import type { PendingCreate } from '../../recipes/lib/remote-recipe-store';
import type { MigrationSurface } from '../use-migration-controller';

function stateOf(create: PendingCreate): {
  key: MessageKey;
  badgeVariant: 'accent' | 'error' | 'neutral';
  label: MessageKey;
} {
  if (create.corrupt) {
    return {
      key: 'migration.pendingCreates.corrupt',
      badgeVariant: 'error',
      label: 'migration.entry.conflicted',
    };
  }
  if (create.conflicted) {
    return {
      key: 'migration.pendingCreates.conflicted',
      badgeVariant: 'error',
      label: 'migration.entry.conflicted',
    };
  }
  if (create.held) {
    return {
      key: 'migration.pendingCreates.held',
      badgeVariant: 'neutral',
      label: 'migration.entry.held',
    };
  }
  if (create.unresolvedAttribution) {
    // 4F.3 (§3.3.2): existence observed, authorship unproven — the ONLY
    // paths are explicit replay (retry confirmation) or local discard.
    // Nothing here ever associates photos without direct evidence.
    return {
      key: 'migration.pendingCreates.unresolvedAttribution',
      badgeVariant: 'neutral',
      label: 'migration.entry.uncertain',
    };
  }
  return {
    key: 'migration.pendingCreates.uncertain',
    badgeVariant: 'neutral',
    label: 'migration.entry.uncertain',
  };
}

export function PendingCreatesBanner({ migration }: { migration: MigrationSurface }) {
  const { t } = useI18n();
  const creates = migration.pendingCreates;
  if (creates.length === 0) return null;

  const confirmDiscard = (clientId: string) =>
    Alert.alert(
      t('migration.pendingCreates.discardConfirm.title'),
      t('migration.pendingCreates.discardConfirm.body'),
      [
        { text: t('common.cancel'), style: 'cancel' },
        {
          text: t('migration.pendingCreates.discardConfirm.confirm'),
          style: 'destructive',
          onPress: () => void migration.discardPendingCreate(clientId),
        },
      ],
    );

  return (
    <View style={styles.card} testID="pending-creates-banner">
      <Card>
        <View style={styles.stack}>
          <AppText variant="label" accessibilityRole="header">
            {t('migration.pendingCreates.title', { count: creates.length })}
          </AppText>
          {creates.map((create) => {
            const state = stateOf(create);
            return (
              <View
                key={create.clientId}
                style={styles.row}
                testID={`pending-create-${create.clientId}`}
              >
                <View style={styles.rowText}>
                  <View style={styles.rowHeader}>
                    <AppText variant="body" numberOfLines={1} style={styles.rowTitle}>
                      {t(state.key)}
                    </AppText>
                    <Badge label={t(state.label)} variant={state.badgeVariant} />
                  </View>
                  {create.unresolvedAttribution ? (
                    <View style={styles.rowAction}>
                      <Button
                        title={t('migration.pendingCreates.retryConfirm')}
                        variant="secondary"
                        disabled={migration.working}
                        onPress={() => void migration.retryPendingCreate(create.clientId)}
                        testID={`pending-create-retry-${create.clientId}`}
                      />
                      <Button
                        title={t('migration.pendingCreates.discard')}
                        variant="ghost"
                        disabled={migration.working}
                        onPress={() => confirmDiscard(create.clientId)}
                        testID={`pending-create-discard-${create.clientId}`}
                      />
                    </View>
                  ) : null}
                  {(create.conflicted || create.corrupt || create.held) && (
                    <View style={styles.rowAction}>
                      <Button
                        title={t('migration.pendingCreates.discard')}
                        variant="ghost"
                        disabled={migration.working}
                        onPress={() => confirmDiscard(create.clientId)}
                        testID={`pending-create-discard-${create.clientId}`}
                      />
                    </View>
                  )}
                </View>
              </View>
            );
          })}
        </View>
      </Card>
    </View>
  );
}

const styles = StyleSheet.create({
  card: { marginTop: spacing.md },
  stack: { gap: spacing.sm },
  row: { gap: spacing.xxs },
  rowText: { flex: 1, gap: spacing.xxs },
  rowHeader: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm },
  rowTitle: { flex: 1 },
  rowAction: { alignSelf: 'flex-start', flexDirection: 'row', gap: spacing.sm },
});
