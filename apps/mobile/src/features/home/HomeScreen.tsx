import { useEffect, useState } from 'react';
import { StyleSheet, View } from 'react-native';
import { Link } from 'expo-router';
import { fetchHealth } from '@/lib/api';
import { useI18n } from '@/i18n';
import type { MessageKey } from '@/i18n/locales/en';
import { AppText, Badge, Card, Screen } from '@/design-system/components';
import { spacing } from '@/design-system/tokens';

type HealthState = 'loading' | 'ok' | 'error';

export function HomeScreen() {
  const { t } = useI18n();
  const [health, setHealth] = useState<HealthState>('loading');

  useEffect(() => {
    // Abort in-flight health checks when the screen unmounts — the
    // pattern screens reuse for fetch calls (see docs/design-system).
    // Lifecycle cancels are detected via our own signal, NOT by error
    // name: a request timeout (FetchTimeoutError) is a real failure and
    // must surface the error state, while an unmount abort stays silent.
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

  const statusKeys: Record<HealthState, MessageKey> = {
    loading: 'home.status.connecting',
    ok: 'home.status.connected',
    error: 'home.status.unreachable',
  };
  const statusKey = statusKeys[health];

  return (
    <Screen>
      <View style={styles.container}>
        <AppText variant="display">RecipMe</AppText>
        <AppText variant="body" color="textSecondary" style={styles.subtitle}>
          {t('app.tagline')}
        </AppText>
        <Badge
          label={t('home.apiStatus', { status: t(statusKey) })}
          variant={health === 'error' ? 'error' : 'accent'}
        />
        {__DEV__ ? (
          <Card style={styles.devCard}>
            <Link href="/dev/design-system">
              <AppText variant="label" color="primary">
                {t('dev.showcase.open')} →
              </AppText>
            </Link>
          </Card>
        ) : null}
      </View>
    </Screen>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    gap: spacing.md,
  },
  subtitle: { marginTop: -spacing.sm },
  devCard: { marginTop: spacing.xl },
});
