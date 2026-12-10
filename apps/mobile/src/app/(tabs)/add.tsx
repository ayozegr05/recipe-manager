import { StyleSheet, View } from 'react-native';
import { useI18n } from '@/i18n';
import { spacing } from '@/design-system/tokens';
import { Badge, EmptyState, Screen } from '@/design-system/components';

/**
 * Central Add action — explicitly a placeholder. Manual creation and
 * social import flows land in Phase 2D; nothing here pretends to work.
 */
export default function AddScreen() {
  const { t } = useI18n();
  return (
    <Screen>
      <View style={styles.center}>
        <Badge label={t('common.comingSoon')} variant="accent" style={styles.badge} />
        <EmptyState title={t('add.title')} message={t('add.body')} />
      </View>
    </Screen>
  );
}

const styles = StyleSheet.create({
  center: { flex: 1, alignItems: 'center', justifyContent: 'center' },
  badge: { marginBottom: spacing.sm },
});
