/**
 * Settings → recipe synchronization (Phase 4D.7, design §8) — the
 * durable control surface: run state, explicit resume of a suspended
 * run, cancellation, reversal of `'never'` and the per-entry review
 * hint. Starting a migration from here is the same explicit consent
 * act as the prompt button — the batch snapshots whatever the guest
 * partition holds at that moment.
 */
import { useState } from 'react';
import { Alert, StyleSheet, View } from 'react-native';
import { useI18n } from '@/i18n';
import { spacing } from '@/design-system/tokens';
import { AppText, Button, Card, ProgressBar } from '@/design-system/components';
import type { MigrationSurface } from '../use-migration-controller';

export function MigrationSettingsCard({ migration }: { migration: MigrationSurface }) {
  const { t } = useI18n();
  const [busyAct, setBusyAct] = useState<string | null>(null);

  if (migration.status === 'unavailable') return null;

  const act = (key: string, fn: () => Promise<void>) => {
    setBusyAct(key);
    void fn().finally(() => setBusyAct(null));
  };

  const confirmAbort = () =>
    Alert.alert(
      t('migration.progress.cancelConfirm.title'),
      t('migration.progress.cancelConfirm.body'),
      [
        { text: t('common.cancel'), style: 'cancel' },
        {
          text: t('migration.progress.cancelConfirm.confirm'),
          style: 'destructive',
          onPress: () => void migration.abortMigration(),
        },
      ],
    );

  if (migration.status === 'loading') {
    return (
      <View testID="migration-settings">
        <Card>
          <AppText variant="body" color="textSecondary">
            {t('migration.settings.loading')}
          </AppText>
        </Card>
      </View>
    );
  }

  if (migration.status === 'error') {
    return (
      <View testID="migration-settings">
        <Card>
          <AppText variant="body" color="error">
            {t('migration.settings.error')}
          </AppText>
        </Card>
      </View>
    );
  }

  const progress = migration.progress;
  const decision = migration.decision;
  const reviewCount = progress?.review.length ?? 0;
  // Per-entry factual completion — the durable run closure landed in
  // the 4D.7 remediation, so decision 'done' is protocol-level truth;
  // the entry accounting stays the factual per-entry evidence.
  const allProcessed =
    progress != null &&
    progress.total > 0 &&
    progress.done +
      progress.review.length +
      progress.conflicted.length +
      progress.deferred.length ===
      progress.total &&
    progress.current == null;

  const statusLine = (() => {
    if (progress != null && allProcessed) {
      return t('migration.settings.status.done', { done: progress.done, total: progress.total });
    }
    if (decision === 'live' && progress != null) {
      return t('migration.settings.status.running', {
        done: progress.done,
        total: progress.total,
      });
    }
    if (decision === 'interrupted') return t('migration.settings.status.paused');
    if (decision === 'abort-pending') return t('migration.progress.abortPending');
    if (decision === 'aborted') return t('migration.settings.status.aborted');
    if (migration.consent === 'never') return t('migration.settings.status.neverAsk');
    return t('migration.settings.status.none');
  })();

  const startBlocked =
    migration.migratableCount > 0 &&
    migration.unresolvedMigrationCreates.length > 0 &&
    (progress == null || decision === 'done' || decision === 'aborted');
  const canStart =
    migration.migratableCount > 0 &&
    decision !== 'live' &&
    decision !== 'abort-pending' &&
    decision !== 'interrupted' &&
    (progress == null || decision === 'done' || decision === 'aborted') &&
    migration.unresolvedMigrationCreates.length === 0;
  // An aborted run is TERMINAL — it can never resume (authorization is
  // vetoed journal-side); only 'interrupted' runs resume.
  const canResume = !allProcessed && decision === 'interrupted';
  const canAbort = decision === 'live' && !allProcessed;
  const canReEnable = migration.consent === 'never';

  return (
    <View testID="migration-settings">
      <Card>
        <View style={styles.stack}>
          <AppText variant="body" color="textSecondary" testID="migration-settings-status">
            {statusLine}
          </AppText>
          {progress != null && decision !== 'done' ? (
            <ProgressBar
              value={progress.done}
              total={progress.total}
              testID="migration-settings-progress"
            />
          ) : null}
          {reviewCount > 0 ? (
            <AppText
              variant="caption"
              color="textSecondary"
              testID="migration-settings-review-hint"
            >
              {t('migration.settings.reviewHint', { count: reviewCount })}
            </AppText>
          ) : null}
          {migration.actError != null ? (
            <AppText variant="caption" color="error" testID="migration-settings-error">
              {t('migration.actError')}
            </AppText>
          ) : null}
          {startBlocked ? (
            <AppText variant="caption" color="textSecondary" testID="migration-settings-blocked">
              {t('migration.settings.blockedByUnresolved', {
                count: migration.unresolvedMigrationCreates.length,
              })}
            </AppText>
          ) : null}
          <View style={styles.actions}>
            {canStart ? (
              <Button
                title={t('migration.settings.startNow')}
                loading={busyAct === 'start' || migration.working}
                onPress={() => act('start', migration.startMigration)}
                testID="migration-settings-start"
              />
            ) : null}
            {canResume ? (
              <Button
                title={t('migration.settings.resume')}
                loading={busyAct === 'resume' || migration.working}
                onPress={() => act('resume', migration.resumeMigration)}
                testID="migration-settings-resume"
              />
            ) : null}
            {canAbort ? (
              <Button
                title={t('migration.settings.cancel')}
                variant="danger"
                disabled={migration.working}
                onPress={confirmAbort}
                testID="migration-settings-abort"
              />
            ) : null}
            {canReEnable ? (
              <Button
                title={t('migration.settings.reEnable')}
                variant="secondary"
                loading={busyAct === 'reEnable' || migration.working}
                onPress={() => act('reEnable', migration.reEnablePrompt)}
                testID="migration-settings-reenable"
              />
            ) : null}
          </View>
        </View>
      </Card>
    </View>
  );
}

const styles = StyleSheet.create({
  stack: { gap: spacing.sm },
  actions: { gap: spacing.sm, marginTop: spacing.xs },
});
