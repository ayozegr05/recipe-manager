import { useState } from 'react';
import { Alert, StyleSheet, View } from 'react-native';
import { router, type Href } from 'expo-router';
import { X } from 'lucide-react-native';
import { useI18n } from '@/i18n';
import type { MessageKey } from '@/i18n/locales/en';
import { useTheme } from '@/design-system/theme/ThemeProvider';
import { radii, spacing } from '@/design-system/tokens';
import { AppText, Badge, Button, Card, IconButton } from '@/design-system/components';
import { useAuth } from '@/features/auth/AuthProvider';
import type { NoticeKind } from '@/features/auth/auth-controller';

const NOTICE_COPY: Partial<Record<NoticeKind, { title: MessageKey; body: MessageKey }>> = {
  SESSION_EXPIRED: {
    title: 'settings.account.notice.expired',
    body: 'settings.account.notice.expiredBody',
  },
  LOGGED_OUT_LOCAL: {
    title: 'settings.account.notice.localOnly',
    body: 'settings.account.notice.localOnlyBody',
  },
  SIGN_OUT_INCOMPLETE: {
    title: 'settings.account.notice.incomplete',
    body: 'settings.account.notice.incompleteBody',
  },
};
const PENDING_COPY = {
  title: 'settings.account.notice.pending',
  body: 'settings.account.notice.pendingBody',
} as const;

function initialsOf(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  const letters =
    parts.length > 1 ? [parts[0]![0], parts[parts.length - 1]![0]] : [parts[0]?.slice(0, 2)];
  return letters.join('').toUpperCase() || '?';
}

/**
 * Settings → Account. Guest by default; shows the authenticated / degraded /
 * connecting states plus honest sign-out and expiry notices. The Retry control
 * follows the cleanup-obligation ledger (`recoveryPending`), not any notice, so
 * an unresolved obligation always has a visible recovery path.
 */
export function AccountCard() {
  const { t } = useI18n();
  const { colors } = useTheme();
  const auth = useAuth();
  const [retrying, setRetrying] = useState(false);
  const [stillPending, setStillPending] = useState(false);

  const confirmSignOut = () =>
    Alert.alert(
      t('settings.account.signOutDialog.title'),
      t('settings.account.signOutDialog.body'),
      [
        { text: t('common.cancel'), style: 'cancel' },
        {
          text: t('settings.account.signOut'),
          style: 'destructive',
          onPress: () => void auth.signOut(),
        },
      ],
    );

  const retry = async () => {
    setRetrying(true);
    setStillPending(false);
    try {
      const result = await auth.retrySignOutCleanup();
      setStillPending(result.kind === 'failed');
    } finally {
      setRetrying(false);
    }
  };

  if (auth.status === 'loading') {
    return (
      <Card>
        <AppText variant="body" color="textSecondary">
          {t('common.loading')}
        </AppText>
      </Card>
    );
  }

  const noticeKind = auth.notice?.kind;
  const copy =
    (noticeKind && NOTICE_COPY[noticeKind]) || (auth.recoveryPending ? PENDING_COPY : null);
  const dismissable =
    auth.notice != null && noticeKind !== 'SIGN_OUT_INCOMPLETE' && copy !== PENDING_COPY;
  /**
   * Cleanup recovery is rendered whenever the ledger has an unresolved
   * obligation — INCLUDING authenticated and degraded states, where an older
   * obligation can outlive the session that produced it (P2-01).
   */
  const noticeCard = copy ? (
    <Card>
      <View style={styles.noticeRow}>
        <View style={styles.noticeText} accessibilityLiveRegion="polite">
          <AppText variant="heading">{t(copy.title)}</AppText>
          <AppText variant="body" color="textSecondary">
            {t(copy.body)}
          </AppText>
        </View>
        {dismissable ? (
          <IconButton
            icon={X}
            accessibilityLabel={t('common.close')}
            tone="textSecondary"
            onPress={() => auth.dismissNotice(auth.notice!.id)}
          />
        ) : null}
      </View>
      {auth.recoveryPending ? (
        <>
          {stillPending ? (
            <AppText
              variant="caption"
              color="error"
              style={styles.hint}
              accessibilityLiveRegion="polite"
            >
              {t('settings.account.retryPending')}
            </AppText>
          ) : null}
          <Button
            title={t('settings.account.retryCleanup')}
            variant="secondary"
            loading={retrying}
            style={styles.action}
            onPress={retry}
          />
        </>
      ) : null}
    </Card>
  ) : null;

  if (auth.user) {
    const { displayName, email } = auth.user;
    return (
      <View style={styles.guest}>
        {noticeCard}
        <Card>
          <View style={styles.profile}>
            <View
              accessible
              accessibilityLabel={t('settings.account.avatarLabel', {
                initials: initialsOf(displayName),
              })}
              style={[styles.avatar, { backgroundColor: colors.surfaceSecondary }]}
            >
              <AppText variant="label">{initialsOf(displayName)}</AppText>
            </View>
            <View style={styles.identity}>
              <AppText variant="heading">{displayName}</AppText>
              <AppText variant="body" color="textSecondary">
                {email}
              </AppText>
            </View>
            {auth.status === 'degraded' ? (
              <Badge label={t('settings.account.offline')} variant="neutral" />
            ) : null}
          </View>
          {auth.status === 'degraded' ? (
            <AppText variant="caption" color="textSecondary" style={styles.hint}>
              {t('settings.account.offlineHint')}
            </AppText>
          ) : null}
          {auth.status === 'connecting' ? (
            <AppText
              variant="caption"
              color="textSecondary"
              style={styles.hint}
              accessibilityLiveRegion="polite"
            >
              {t('auth.connecting')}
            </AppText>
          ) : null}
          <Button
            title={t('settings.accountScreen.manage')}
            variant="secondary"
            style={styles.action}
            onPress={() => router.push('/settings/account' as Href)}
          />
          <Button
            title={t('settings.account.signOut')}
            variant="secondary"
            style={styles.action}
            onPress={confirmSignOut}
          />
        </Card>
      </View>
    );
  }

  return (
    <View style={styles.guest}>
      {noticeCard}
      <Card>
        <AppText variant="body" color="textSecondary">
          {t('settings.account.guestHint')}
        </AppText>
        <Button
          title={t('settings.account.signInCta')}
          style={styles.action}
          onPress={() => router.push('/login' as Href, { withAnchor: true })}
        />
      </Card>
    </View>
  );
}

const styles = StyleSheet.create({
  guest: { gap: spacing.md },
  profile: { flexDirection: 'row', alignItems: 'center', gap: spacing.md },
  avatar: {
    width: 44,
    height: 44,
    borderRadius: radii.pill,
    alignItems: 'center',
    justifyContent: 'center',
  },
  identity: { flex: 1 },
  hint: { marginTop: spacing.sm },
  action: { marginTop: spacing.md },
  noticeRow: { flexDirection: 'row', alignItems: 'flex-start', gap: spacing.sm },
  noticeText: { flex: 1, gap: spacing.xs },
});
