import { useEffect, useState } from 'react';
import { Link } from 'expo-router';
import { StyleSheet, View } from 'react-native';
import { useI18n } from '@/i18n';
import type { MessageKey } from '@/i18n/locales/en';
import { fetchHealth } from '@/lib/api';
import { spacing } from '@/design-system/tokens';
import { AppText, Badge, Card } from '@/design-system/components';

type HealthState = 'loading' | 'ok' | 'error';

const STATUS_KEYS: Record<HealthState, MessageKey> = {
  loading: 'home.status.connecting',
  ok: 'home.status.connected',
  error: 'home.status.unreachable',
};

/**
 * Developer diagnostics — the API health badge lives here (Settings →
 * Developer), out of the main user experience. Preserves the fetchHealth
 * connectivity check; aborts on unmount like any screen-level fetch.
 */
export function DevHealthCard() {
  const { t } = useI18n();
  const [health, setHealth] = useState<HealthState>('loading');

  useEffect(() => {
    const controller = new AbortController();
    fetchHealth({ signal: controller.signal })
      .then(() => {
        if (!controller.signal.aborted) setHealth('ok');
      })
      .catch(() => {
        if (!controller.signal.aborted) setHealth('error');
      });
    return () => controller.abort();
  }, []);

  return (
    <Card>
      <View style={styles.row}>
        <AppText variant="label">API</AppText>
        <Badge
          label={t('home.apiStatus', { status: t(STATUS_KEYS[health]) })}
          variant={health === 'error' ? 'error' : 'accent'}
        />
      </View>
      {__DEV__ ? (
        <Link href="/dev/design-system" style={styles.link}>
          <AppText variant="label" color="primary">
            {t('settings.developer.showcase')} →
          </AppText>
        </Link>
      ) : null}
    </Card>
  );
}

const styles = StyleSheet.create({
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  link: { marginTop: spacing.md },
});
