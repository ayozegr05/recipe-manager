import { useCallback, useEffect, useMemo, useState } from 'react';
import { Alert, StyleSheet, View } from 'react-native';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { useI18n } from '@/i18n';
import { useTheme } from '@/design-system/theme/ThemeProvider';
import { spacing } from '@/design-system/tokens';
import { AppText, Button, Card, Screen } from '@/design-system/components';
import { useAuth } from '@/features/auth/AuthProvider';
import { getDefaultApiClient } from '@/lib/api-client';
import {
  createManagedPhotosFs,
  deleteEligiblePhotos,
  listEligiblePhotos,
  type DeleteResult,
  type ManagePhotosDeps,
  type PhotoListing,
} from './manage-photos';
import { createRemotePhotoVerifier } from './manage-photos-remote';

/**
 * Settings → Manage local photos (Phase 4D.8, design §7.2) — the ONLY
 * physical photo deletion surface in the app. The listing shows
 * exclusively migrated copies that passed the full verification
 * predicate (durable proof + byte-identical re-hash + fresh remote
 * identity + bounded asset probe + zero protection). The user's
 * confirmation authorizes the ATTEMPT — inside the delete hold the
 * predicate re-runs per file on fresh state and vetoes anything that
 * changed since the listing.
 */

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function ManagePhotosScreen({
  depsOverride,
}: {
  /** Test seam — replaces the production wiring entirely. */
  depsOverride?: ManagePhotosDeps;
} = {}) {
  const { t } = useI18n();
  const { colors } = useTheme();
  const auth = useAuth();

  const deps = useMemo<ManagePhotosDeps>(
    () =>
      depsOverride ?? {
        storage: AsyncStorage,
        fs: createManagedPhotosFs(),
        verifyRemote: createRemotePhotoVerifier({
          api: getDefaultApiClient(),
          authedRequest: (run) => auth.authedRequest(run),
        }),
      },
    [auth, depsOverride],
  );

  const [listing, setListing] = useState<PhotoListing | null>(null);
  const [loading, setLoading] = useState(true);
  const [deleting, setDeleting] = useState(false);
  const [deletionFailed, setDeletionFailed] = useState(false);
  const [lastResult, setLastResult] = useState<DeleteResult | null>(null);

  const refresh = useCallback(async () => {
    setLoading(true);
    try {
      setListing(await listEligiblePhotos(deps));
    } catch {
      // A throw escaping the fail-closed core is still unknown state —
      // surface exactly like 'error': nothing eligible, action disabled.
      setListing({ status: 'error', eligible: [], kept: [], reclaimableBytes: 0 });
    } finally {
      setLoading(false);
    }
  }, [deps]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const runDeletion = useCallback(async () => {
    if (listing == null || listing.status !== 'ok') return;
    setDeleting(true);
    setDeletionFailed(false);
    try {
      const result = await deleteEligiblePhotos(
        listing.eligible.map((f) => f.fileName),
        deps,
      );
      setLastResult(result);
    } catch {
      // Exceptional rejection (e.g. the hash failing mid-revalidation):
      // NOTHING is confirmed deleted — clear any stale result, surface
      // the failure honestly and invalidate the previous listing; the
      // refresh below re-derives the state safely (or keeps the action
      // disabled behind the error surface).
      setLastResult(null);
      setDeletionFailed(true);
      setListing(null);
    } finally {
      setDeleting(false);
    }
    // Re-derive from scratch — never assume the batch completed.
    await refresh();
  }, [listing, deps, refresh]);

  const confirmDelete = useCallback(() => {
    if (listing == null || listing.status !== 'ok' || listing.eligible.length === 0) return;
    const count = listing.eligible.length;
    Alert.alert(t('settings.managePhotos.confirm.title'), t('settings.managePhotos.confirm.body'), [
      { text: t('common.cancel'), style: 'cancel' },
      {
        text: t('settings.managePhotos.confirm.confirm', { count }),
        style: 'destructive',
        onPress: () => void runDeletion(),
      },
    ]);
  }, [listing, t, runDeletion]);

  const deletedCount = lastResult?.outcomes.filter((o) => o.outcome === 'deleted').length ?? 0;
  const keptAfterDelete = lastResult?.outcomes.filter((o) => o.outcome === 'kept').length ?? 0;

  return (
    <Screen scroll>
      <AppText variant="display" style={styles.title} accessibilityRole="header">
        {t('settings.managePhotos.title')}
      </AppText>
      <AppText variant="body" color="textSecondary" style={styles.intro}>
        {t('settings.managePhotos.intro')}
      </AppText>

      {deletionFailed && (
        <Card style={styles.resultCard}>
          <AppText variant="body" color="error" testID="manage-photos-delete-error">
            {t('settings.managePhotos.deleteError')}
          </AppText>
        </Card>
      )}

      {loading ? (
        <Card>
          <AppText variant="body" color="textSecondary" testID="manage-photos-loading">
            {t('settings.managePhotos.loading')}
          </AppText>
        </Card>
      ) : listing == null || listing.status === 'error' ? (
        <Card>
          <AppText variant="body" color="error" testID="manage-photos-error">
            {t('settings.managePhotos.error')}
          </AppText>
          <Button
            title={t('settings.managePhotos.retry')}
            variant="secondary"
            onPress={() => void refresh()}
            style={styles.retryButton}
            testID="manage-photos-retry"
          />
        </Card>
      ) : (
        <>
          {lastResult != null && lastResult.outcomes.length > 0 && (
            <Card style={styles.resultCard}>
              <AppText variant="body" testID="manage-photos-result">
                {keptAfterDelete > 0
                  ? t('settings.managePhotos.result.partial', {
                      deleted: deletedCount,
                      kept: keptAfterDelete,
                    })
                  : t('settings.managePhotos.result.done', { count: deletedCount })}
              </AppText>
            </Card>
          )}

          {listing.eligible.length === 0 ? (
            <Card>
              <AppText variant="body" color="textSecondary" testID="manage-photos-empty">
                {t('settings.managePhotos.empty')}
              </AppText>
            </Card>
          ) : (
            <Card>
              {listing.eligible.map((file, index) => (
                <View
                  key={file.fileName}
                  style={[
                    styles.row,
                    index > 0 && { borderTopWidth: 1, borderTopColor: colors.border },
                  ]}
                  testID={`manage-photos-row-${index}`}
                >
                  <AppText variant="body" style={styles.rowName} numberOfLines={1}>
                    {file.fileName}
                  </AppText>
                  <AppText variant="caption" color="textSecondary">
                    {formatBytes(file.size)}
                  </AppText>
                </View>
              ))}
              <View style={[styles.row, styles.totalRow, { borderTopColor: colors.border }]}>
                <AppText variant="body" style={styles.rowName}>
                  {t('settings.managePhotos.total')}
                </AppText>
                <AppText variant="body" testID="manage-photos-reclaimable">
                  {formatBytes(listing.reclaimableBytes)}
                </AppText>
              </View>
            </Card>
          )}

          {listing.kept.length > 0 && (
            <AppText
              variant="caption"
              color="textSecondary"
              style={styles.keptFooter}
              testID="manage-photos-kept-footer"
            >
              {t('settings.managePhotos.keptFooter', { count: listing.kept.length })}
            </AppText>
          )}

          <Button
            title={t('settings.managePhotos.deleteAction', { count: listing.eligible.length })}
            variant="danger"
            disabled={listing.eligible.length === 0 || deleting}
            loading={deleting}
            onPress={confirmDelete}
            style={styles.deleteButton}
            testID="manage-photos-delete"
          />
        </>
      )}
    </Screen>
  );
}

const styles = StyleSheet.create({
  title: { marginBottom: spacing.sm },
  intro: { marginBottom: spacing.lg },
  resultCard: { marginBottom: spacing.md },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingVertical: spacing.sm,
    gap: spacing.sm,
  },
  rowName: { flex: 1, marginRight: spacing.sm },
  totalRow: { borderTopWidth: 1, marginTop: spacing.xs },
  keptFooter: { marginTop: spacing.md, marginHorizontal: spacing.xs },
  deleteButton: { marginTop: spacing.lg },
  retryButton: { marginTop: spacing.md },
});
