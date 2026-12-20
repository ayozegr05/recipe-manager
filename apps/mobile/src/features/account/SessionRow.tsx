import { StyleSheet, View } from 'react-native';
import type { SessionInfo } from '@recipe-manager/shared';
import { useI18n } from '@/i18n';
import { spacing } from '@/design-system/tokens';
import { AppText, Badge, Button } from '@/design-system/components';

export type RowOutcome = 'revoking' | 'unconfirmed' | 'failed';

function fmt(locale: string, iso: string): string {
  const d = new Date(iso);
  return Number.isNaN(d.getTime())
    ? iso
    : d.toLocaleDateString(locale, { year: 'numeric', month: 'short', day: 'numeric' });
}

/**
 * One session-family row — device/dates, current badge, per-row revoke
 * action. `outcome` renders the honest terminal state for an uncertain or
 * failed DELETE (never a false "failed" — see the screen's reconcile).
 */
export function SessionRow({
  session: s,
  outcome,
  revoking,
  onRevoke,
}: {
  session: SessionInfo;
  outcome: RowOutcome | undefined;
  revoking: boolean;
  onRevoke: (sid: string) => void;
}) {
  const { t, locale } = useI18n();
  const device = s.deviceInfo?.trim()
    ? s.deviceInfo
    : s.current
      ? t('settings.accountScreen.sessions.thisDevice')
      : t('settings.accountScreen.sessions.elsewhere');
  return (
    <View
      style={styles.sessionRow}
      accessible
      accessibilityLabel={t('settings.accountScreen.sessions.rowLabel', {
        device,
        detail: t('settings.accountScreen.sessions.lastActive', {
          date: fmt(locale, s.rotatedAt),
        }),
      })}
    >
      <View style={styles.sessionText}>
        <View style={styles.sessionTitleRow}>
          <AppText variant="label" style={styles.sessionTitle}>
            {device}
          </AppText>
          {s.current ? (
            <Badge label={t('settings.accountScreen.sessions.thisDevice')} variant="neutral" />
          ) : null}
        </View>
        <AppText variant="caption" color="textSecondary">
          {t('settings.accountScreen.sessions.started', { date: fmt(locale, s.createdAt) })}
          {' · '}
          {t('settings.accountScreen.sessions.lastActive', { date: fmt(locale, s.rotatedAt) })}
          {' · '}
          {t('settings.accountScreen.sessions.validUntil', { date: fmt(locale, s.expiresAt) })}
        </AppText>
        {outcome === 'unconfirmed' ? (
          <AppText variant="caption" accessibilityLiveRegion="polite">
            {t('settings.accountScreen.sessions.unconfirmed')}
          </AppText>
        ) : null}
        {outcome === 'failed' ? (
          <AppText variant="caption" color="error" accessibilityLiveRegion="polite">
            {t('settings.accountScreen.sessions.revokeFailed')}
          </AppText>
        ) : null}
      </View>
      {!s.current ? (
        <Button
          title={
            outcome === 'unconfirmed' || outcome === 'failed'
              ? t('common.retry')
              : t('settings.accountScreen.sessions.revoke')
          }
          variant="danger"
          loading={outcome === 'revoking'}
          disabled={revoking && outcome !== 'revoking'}
          onPress={() => onRevoke(s.id)}
        />
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  sessionRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: spacing.sm,
    paddingVertical: spacing.xs,
  },
  sessionText: { flex: 1, gap: spacing.xs },
  sessionTitleRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
    flexWrap: 'wrap', // at 200% font scale the badge wraps under the label — never clipped
  },
  sessionTitle: { flexShrink: 1 },
});
