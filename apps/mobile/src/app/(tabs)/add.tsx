import { StyleSheet, View } from 'react-native';
import { router } from 'expo-router';
import { PenLine, Link2, FileText } from 'lucide-react-native';
import { useI18n } from '@/i18n';
import { useTheme } from '@/design-system/theme/ThemeProvider';
import { iconSizes, iconStrokeWidth, spacing } from '@/design-system/tokens';
import { AppText, Badge, Card, Screen } from '@/design-system/components';

/**
 * Central Add action: manual creation is live; the two import flows are
 * explicit placeholders until the social/AI phases land — nothing here
 * pretends to work that doesn't.
 */
export default function AddScreen() {
  const { t } = useI18n();
  const { colors } = useTheme();

  return (
    <Screen>
      <AppText variant="display" style={styles.title} accessibilityRole="header">
        {t('add.title')}
      </AppText>
      <AppText variant="body" color="textSecondary" style={styles.subtitle}>
        {t('add.chooseAction')}
      </AppText>
      <View style={styles.list}>
        <View testID="add-create">
          <Card onPress={() => router.push('/recipe/form')} accessibilityLabel={t('add.create')}>
            <View style={styles.row}>
              <PenLine size={iconSizes.lg} strokeWidth={iconStrokeWidth} color={colors.primary} />
              <AppText variant="label" style={styles.rowText}>
                {t('add.create')}
              </AppText>
            </View>
          </Card>
        </View>
        <View testID="add-import-link">
          <Card accessibilityLabel={`${t('add.importLink')} — ${t('common.comingSoon')}`}>
            <View style={[styles.row, styles.disabled]}>
              <Link2
                size={iconSizes.lg}
                strokeWidth={iconStrokeWidth}
                color={colors.textSecondary}
              />
              <AppText variant="label" color="textSecondary" style={styles.rowText}>
                {t('add.importLink')}
              </AppText>
              <Badge label={t('common.comingSoon')} variant="neutral" />
            </View>
          </Card>
        </View>
        <View testID="add-import-text">
          <Card accessibilityLabel={`${t('add.importText')} — ${t('common.comingSoon')}`}>
            <View style={[styles.row, styles.disabled]}>
              <FileText
                size={iconSizes.lg}
                strokeWidth={iconStrokeWidth}
                color={colors.textSecondary}
              />
              <AppText variant="label" color="textSecondary" style={styles.rowText}>
                {t('add.importText')}
              </AppText>
              <Badge label={t('common.comingSoon')} variant="neutral" />
            </View>
          </Card>
        </View>
      </View>
    </Screen>
  );
}

const styles = StyleSheet.create({
  title: { marginBottom: spacing.xs },
  subtitle: { marginBottom: spacing.lg },
  list: { gap: spacing.md },
  row: { flexDirection: 'row', alignItems: 'center', gap: spacing.md },
  rowText: { flex: 1 },
  disabled: { opacity: 0.7 },
});
