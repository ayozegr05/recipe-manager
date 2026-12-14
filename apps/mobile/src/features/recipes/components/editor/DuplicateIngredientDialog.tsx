import { Modal, Pressable, StyleSheet, View } from 'react-native';
import { useI18n } from '@/i18n';
import { useTheme } from '@/design-system/theme/ThemeProvider';
import { radii, spacing } from '@/design-system/tokens';
import { AppText, Button } from '@/design-system/components';

export interface DuplicateIngredientDialogProps {
  visible: boolean;
  /** Display name of the colliding ingredient, interpolated in the body. */
  name: string;
  /** Formatted quantity+unit of the entry already in the list ("2 kg"). */
  existing?: string;
  /**
   * 'merge' — summable duplicate (same or convertible unit):
   * sum / separate / cancel. 'separate' — same ingredient with an
   * unconvertible unit: keep separate or cancel. 'notice' — identical
   * to-taste entry: acknowledge only, never written.
   */
  variant: 'merge' | 'separate' | 'notice';
  onSum?: () => void;
  onSeparate?: () => void;
  /** Cancel or acknowledge — never writes the entry. */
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
  existing,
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
        <View accessibilityViewIsModal style={[styles.card, { backgroundColor: colors.surface }]}>
          {/* Title (semibold, text) → description (regular,
              textSecondary) → actions, 8/16 dp per approved spec. */}
          <AppText variant="heading" accessibilityRole="header" testID={`${testID}-title`}>
            {t('recipeEditor.duplicate.title')}
          </AppText>
          <AppText
            variant="body"
            color="textSecondary"
            style={styles.desc}
            testID={`${testID}-body`}
          >
            {t(
              variant === 'merge'
                ? 'recipeEditor.duplicate.body'
                : variant === 'separate'
                  ? 'recipeEditor.duplicate.bodyUnit'
                  : 'recipeEditor.duplicate.toTasteBody',
              {
                name: name.charAt(0).toLocaleLowerCase() + name.slice(1),
                existing: existing ?? '',
              },
            )}
          </AppText>
          {variant === 'notice' ? (
            <Button
              title={t('recipeEditor.duplicate.ok')}
              variant="secondary"
              onPress={onDismiss}
              style={styles.ok}
              testID={`${testID}-ok`}
            />
          ) : (
            <View style={styles.actions}>
              {variant === 'merge' ? (
                <Button
                  title={t('recipeEditor.duplicate.sum')}
                  onPress={onSum}
                  testID={`${testID}-sum`}
                />
              ) : null}
              <Button
                title={t('recipeEditor.duplicate.separate')}
                variant={variant === 'merge' ? 'secondary' : 'primary'}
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
  desc: { marginTop: 0 },
  actions: { gap: spacing.sm, marginTop: spacing.sm },
  ok: { marginTop: spacing.sm, alignSelf: 'stretch' },
});
