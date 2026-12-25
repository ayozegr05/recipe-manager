/**
 * Migration progress surface (Phase 4D.7, design §8, E4D.48) — the
 * truthful `done/total` slice plus the per-entry states the honest
 * vocabulary requires: held/uncertain, photos pending, review,
 * conflicted, deferred. Entries NEVER collapse into "saved/failed":
 * an uncertain or held entry is labeled exactly that.
 *
 * Rendered by the collection screen whenever a run exists and is not
 * trivially complete, and by the settings sync section. All actions
 * are explicit user acts: resume mints fresh runtime authorization,
 * abort requires confirmation, "finish without photos" is per-entry.
 */
import { useState } from 'react';
import { Alert, StyleSheet, View } from 'react-native';
import { useI18n } from '@/i18n';
import type { MessageKey } from '@/i18n/locales/en';
import { spacing } from '@/design-system/tokens';
import { AppText, Badge, Button, Card, ProgressBar } from '@/design-system/components';
import {
  canFinishEntryWithoutPhotos,
  entryHasPhotoFailureEvidence,
  type MigrationEntry,
  type MigrationEntryStatus,
} from '../migration-journal';
import type { MigrationSurface } from '../use-migration-controller';

function entryTitle(entry: MigrationEntry, untitled: string): string {
  return entry.snapshot?.title?.trim() || untitled;
}

interface EntryLabel {
  key: MessageKey;
  badgeVariant: 'accent' | 'error' | 'neutral';
  hintKey?: MessageKey;
}

function labelFor(entry: MigrationEntry): EntryLabel {
  const status: MigrationEntryStatus = entry.status;
  switch (status) {
    case 'done':
      return { key: 'migration.entry.done', badgeVariant: 'accent' };
    case 'review':
      return {
        key: 'migration.entry.review',
        badgeVariant: 'error',
        hintKey: 'migration.entry.reviewHint',
      };
    case 'conflicted':
      return {
        key: 'migration.entry.conflicted',
        badgeVariant: 'error',
        hintKey: 'migration.entry.conflictedHint',
      };
    case 'deferred':
      return {
        key: 'migration.entry.deferred',
        badgeVariant: 'neutral',
        hintKey: 'migration.entry.deferredHint',
      };
    case 'photos':
      // A photo flow that cannot prove its outcome is NOT "in progress"
      // — the journal evidence decides the honest label. Per-photo
      // failure is journaled at photos[i].lastError, not entry level.
      if (entry.lastError != null || entryHasPhotoFailureEvidence(entry)) {
        return {
          key: 'migration.entry.photosHeld',
          badgeVariant: 'error',
          hintKey: 'migration.entry.heldHint',
        };
      }
      return { key: 'migration.entry.photos', badgeVariant: 'neutral' };
    case 'uncertain':
      return {
        key: 'migration.entry.uncertain',
        badgeVariant: 'neutral',
        hintKey: 'migration.entry.heldHint',
      };
    case 'cleanup':
      if (entry.lastError != null || entry.lastObservedOutcome != null) {
        return {
          key: 'migration.entry.held',
          badgeVariant: 'neutral',
          hintKey: 'migration.entry.heldHint',
        };
      }
      return { key: 'migration.entry.held', badgeVariant: 'neutral' };
    default:
      return { key: 'migration.entry.held', badgeVariant: 'neutral' };
  }
}

export function MigrationProgressCard({ migration }: { migration: MigrationSurface }) {
  const { t } = useI18n();
  const [resuming, setResuming] = useState(false);
  const progress = migration.progress;
  if (progress == null || progress.runId == null) return null;

  const decision = migration.decision;
  const terminal = decision === 'done' || decision === 'aborted';
  // Factual per-entry completion — the engine now closes the run
  // durably (`run.doneAt`) when every entry is terminal, so decision
  // 'done' is reachable protocol-level truth; the entry accounting
  // stays the per-entry evidence the user sees either way.
  const attentionCount =
    progress.review.length + progress.conflicted.length + progress.deferred.length;
  const allProcessed =
    progress.total > 0 &&
    progress.done + attentionCount === progress.total &&
    progress.current == null;
  // Once every entry is terminally processed with zero attention
  // entries there is nothing left to surface — the collection is
  // the proof. An aborted run stays visible (the cancel is a fact
  // the user chose and should see acknowledged).
  if (allProcessed && attentionCount === 0 && decision !== 'aborted') return null;

  const untitled = t('migration.entry.untitled');
  const entriesBySeq = new Map(migration.entries.map((e) => [e.seq, e]));
  const attentionSeqs = [...progress.review, ...progress.conflicted, ...progress.deferred];
  const heldSeqs = progress.held.filter((seq) => {
    const entry = entriesBySeq.get(seq);
    return (
      entry != null &&
      (entry.status === 'photos' || entry.lastError != null || entryHasPhotoFailureEvidence(entry))
    );
  });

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

  const confirmFinishWithoutPhotos = (seq: number) =>
    Alert.alert(
      t('migration.entry.finishWithoutPhotosConfirm.title'),
      t('migration.entry.finishWithoutPhotosConfirm.body'),
      [
        { text: t('common.cancel'), style: 'cancel' },
        {
          text: t('migration.entry.finishWithoutPhotosConfirm.confirm'),
          style: 'destructive',
          onPress: () => void migration.finishWithoutPhotos(seq),
        },
      ],
    );

  const resume = async () => {
    setResuming(true);
    try {
      await migration.resumeMigration();
    } finally {
      setResuming(false);
    }
  };

  // The user-facing line prioritizes what is factually true: a
  // processed batch is complete work regardless of the run's
  // durable-closure residual; an explicit abort is always honored.
  const statusLine =
    decision === 'aborted'
      ? t('migration.progress.aborted')
      : allProcessed
        ? t('migration.progress.done')
        : decision === 'interrupted'
          ? t('migration.progress.resumeNeeded')
          : decision === 'abort-pending'
            ? t('migration.progress.abortPending')
            : decision === 'done'
              ? t('migration.progress.done')
              : t('migration.progress.inProgress');

  return (
    <View style={styles.card} testID="migration-progress">
      <Card>
        <View style={styles.stack}>
          <View style={styles.headerRow}>
            <AppText variant="heading" accessibilityRole="header" style={styles.title}>
              {t('migration.progress.title')}
            </AppText>
            <AppText variant="caption" color="textSecondary" testID="migration-progress-count">
              {t('migration.progress.count', { done: progress.done, total: progress.total })}
            </AppText>
          </View>
          <ProgressBar
            value={progress.done}
            total={progress.total}
            testID="migration-progress-bar"
          />
          <AppText variant="body" color="textSecondary" testID="migration-progress-status">
            {statusLine}
          </AppText>
          {allProcessed && decision !== 'aborted' && progress.done > 0 ? (
            <AppText variant="caption" color="textSecondary" testID="migration-progress-done-body">
              {t('migration.progress.doneBody', { count: progress.done })}
            </AppText>
          ) : null}
          {decision === 'interrupted' && !allProcessed ? (
            <AppText variant="caption" color="textSecondary">
              {t('migration.progress.resumeNeededBody')}
            </AppText>
          ) : null}
          {decision === 'aborted' ? (
            <AppText variant="caption" color="textSecondary">
              {t('migration.progress.abortedBody')}
            </AppText>
          ) : null}

          {attentionSeqs.length > 0 || heldSeqs.length > 0 ? (
            <View style={styles.entries} testID="migration-attention-list">
              <AppText variant="label" color="textSecondary">
                {t('migration.section.attention')}
              </AppText>
              {[...attentionSeqs, ...heldSeqs].map((seq) => {
                const entry = entriesBySeq.get(seq);
                if (entry == null) return null;
                const label = labelFor(entry);
                return (
                  <View key={seq} style={styles.entryRow} testID={`migration-entry-${seq}`}>
                    <View style={styles.entryText}>
                      <AppText variant="body" numberOfLines={1}>
                        {entryTitle(entry, untitled)}
                      </AppText>
                      {label.hintKey != null ? (
                        <AppText variant="caption" color="textSecondary">
                          {t(label.hintKey)}
                        </AppText>
                      ) : null}
                      {canFinishEntryWithoutPhotos(entry) &&
                      !terminal &&
                      decision !== 'abort-pending' ? (
                        <Button
                          title={t('migration.entry.finishWithoutPhotos')}
                          variant="secondary"
                          disabled={migration.working}
                          onPress={() => confirmFinishWithoutPhotos(seq)}
                          testID={`migration-finish-no-photos-${seq}`}
                        />
                      ) : null}
                    </View>
                    <Badge label={t(label.key)} variant={label.badgeVariant} />
                  </View>
                );
              })}
            </View>
          ) : null}

          {migration.actError != null ? (
            <AppText variant="caption" color="error" testID="migration-progress-error">
              {t('migration.actError')}
            </AppText>
          ) : null}

          <View style={styles.actions}>
            {/* Resume is offered only while real work remains — a fully
                processed batch has nothing to resume, and aborting one
                would only destroy create-replay evidence for nothing. */}
            {decision === 'interrupted' && !allProcessed && (
              <Button
                title={t('migration.progress.resume')}
                onPress={() => void resume()}
                loading={resuming || migration.working}
                testID="migration-resume"
              />
            )}
            {decision === 'live' && !allProcessed && (
              <Button
                title={t('migration.progress.cancel')}
                variant="ghost"
                disabled={migration.working}
                onPress={confirmAbort}
                testID="migration-abort"
              />
            )}
          </View>
        </View>
      </Card>
    </View>
  );
}

const styles = StyleSheet.create({
  card: { marginTop: spacing.md },
  stack: { gap: spacing.sm },
  headerRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: spacing.sm,
  },
  title: { flexShrink: 1 },
  entries: { gap: spacing.sm, marginTop: spacing.xs },
  entryRow: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    justifyContent: 'space-between',
    gap: spacing.sm,
  },
  entryText: { flex: 1, gap: spacing.xxs },
  actions: { flexDirection: 'row', gap: spacing.sm, flexWrap: 'wrap', marginTop: spacing.xs },
});
