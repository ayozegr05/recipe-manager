import { StyleSheet, View } from 'react-native';
import { useI18n } from '@/i18n';
import type { MessageKey } from '@/i18n/locales/en';
import { spacing } from '@/design-system/tokens';
import { AppText, Button, Card } from '@/design-system/components';
import { useFavorites } from '../lib/FavoritesProvider';

/**
 * Visible rejection surface of the favorite toggle (Phase 5.2 §3.6) —
 * rendered where hearts live. A rejection means a write REFUSAL: zero
 * durable intent exists, so no heart anywhere renders pending for it,
 * and the copy names the real typed cause (never inferred — corruption
 * never claims connectivity, a sync failure never claims corruption).
 * The notice clears only through a fresh successful remote hydration
 * (the sole write-recovery path) or an explicit dismiss.
 */
export function FavoriteRejectionNotice() {
  const { t } = useI18n();
  const { rejection, dismissRejection } = useFavorites();
  if (rejection == null) return null;

  const copyKey = `favorites.rejected.${rejection.kind}` as MessageKey;
  return (
    <Card style={styles.card} accessibilityLabel={t(copyKey)}>
      <View testID="favorite-rejection-notice" accessibilityLiveRegion="polite">
        <AppText variant="body">{t(copyKey)}</AppText>
        <View style={styles.actions}>
          <Button
            title={t('favorites.rejected.dismiss')}
            variant="secondary"
            onPress={dismissRejection}
            testID="favorite-rejection-dismiss"
          />
        </View>
      </View>
    </Card>
  );
}

const styles = StyleSheet.create({
  card: { marginBottom: spacing.md },
  actions: { marginTop: spacing.sm, alignItems: 'flex-start' },
});
