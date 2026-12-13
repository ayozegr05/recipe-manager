import { Modal, Pressable, StyleSheet, View } from 'react-native';
import { useI18n } from '@/i18n';
import { useTheme } from '@/design-system/theme/ThemeProvider';
import { radii, spacing } from '@/design-system/tokens';
import { AppText, Button } from '@/design-system/components';

export interface DuplicateIngredientDialogProps {
  visible: boolean;
  /** Display name of the colliding ingredient, interpolated in the body. */
  name: string;
  /**
   * 'merge' — numeric duplicate: sum quantities / add separately /
   * cancel. 'notice' — identical to-taste entry: acknowledge only,
   * the duplicate is never written.
   */
  variant: 'merge' | 'notice';
  onSum?: () => void;
  onSeparate?: () => void;
  /** Cancel (merge) or acknowledge (notice) — never writes the entry. */
  onDismiss: () => void;
  testID?: string;
}

/**
 * Collision prompt for the ingredients editor. Nothing merges
 * silently: numeric duplicates let the user pick sum/separate/cancel;
 * an identical to-taste entry is simply refused with an explanation.
 */
export function DuplicateIngredientDialog({
  visible,
  name,
  variant,
  onSum,
  onSeparate,
  onDismiss,
  testID = 'ingredient-duplicate',
}: DuplicateIngredientDialogProps) {
  const { t } = useI18n();
  const { colors } = useTheme();

  return (
    <Modal
      visible={visible}
      transparent
      animationType="fade"
      onRequestClose={onDismiss}
      testID={testID}
    >
      <View style={[styles.backdrop, { backgroundColor: colors.scrim }]}>
        <Pressable
          style={StyleSheet.absoluteFill}
          onPress={onDismiss}
          accessibilityRole="button"
          accessibilityLabel={t('common.cancel')}
        />
        <View style={[styles.card, { backgroundColor: colors.surface }]}>
          <AppText variant="heading" testID={`${testID}-title`}>
            {t('recipeEditor.duplicate.title')}
          </AppText>
          <AppText variant="body" color="textSecondary" testID={`${testID}-body`}>
            {t(
              variant === 'merge'
                ? 'recipeEditor.duplicate.body'
                : 'recipeEditor.duplicate.toTasteBody',
              { name },
            )}
          </AppText>
          {variant === 'merge' ? (
            <View style={styles.actions}>
              <Button
                title={t('recipeEditor.duplicate.sum')}
                onPress={onSum}
                testID={`${testID}-sum`}
              />
              <Button
                title={t('recipeEditor.duplicate.separate')}
                variant="secondary"
                onPress={onSeparate}
                testID={`${testID}-separate`}
              />
              <Button
                title={t('common.cancel')}
                variant="ghost"
                onPress={onDismiss}
                testID={`${testID}-cancel`}
              />
            </View>
          ) : (
            <Button
              title={t('recipeEditor.duplicate.ok')}
              variant="secondary"
              onPress={onDismiss}
              style={styles.ok}
              testID={`${testID}-ok`}
            />
          )}
        </View>
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  backdrop: { flex: 1, alignItems: 'center', justifyContent: 'center', padding: spacing.xl },
  card: {
    width: '100%',
    maxWidth: 360,
    borderRadius: radii.xl,
    padding: spacing.lg,
    gap: spacing.sm,
  },
  actions: { gap: spacing.sm, marginTop: spacing.xs },
  ok: { marginTop: spacing.xs, alignSelf: 'stretch' },
});
