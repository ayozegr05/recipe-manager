import { Modal, Pressable, StyleSheet, View } from 'react-native';
import { Pencil, Trash2 } from 'lucide-react-native';
import { useI18n } from '@/i18n';
import { useTheme } from '@/design-system/theme/ThemeProvider';
import { iconSizes, iconStrokeWidth, radii, spacing, states } from '@/design-system/tokens';
import { AppText, Button } from '@/design-system/components';

export interface RecipeDetailMenuProps {
  visible: boolean;
  onEdit: () => void;
  onDelete: () => void;
  onClose: () => void;
  testID?: string;
}

/**
 * Overflow menu for the local-recipe detail header — edit and delete
 * affordances, delete rendered in the destructive tone. Demo recipes
 * never reach this component (they are read-only).
 */
export function RecipeDetailMenu({
  visible,
  onEdit,
  onDelete,
  onClose,
  testID = 'detail-menu',
}: RecipeDetailMenuProps) {
  const { t } = useI18n();
  const { colors } = useTheme();

  const row = (
    key: 'edit' | 'delete',
    Icon: typeof Pencil,
    label: string,
    color: string,
    onPress: () => void,
  ) => (
    <Pressable
      onPress={onPress}
      accessibilityRole="button"
      accessibilityLabel={label}
      style={({ pressed }) => [styles.row, pressed && { backgroundColor: colors.surfaceSecondary }]}
      testID={`${testID}-${key}`}
    >
      <Icon size={iconSizes.md} strokeWidth={iconStrokeWidth} color={color} />
      <AppText variant="body" style={{ color }}>
        {label}
      </AppText>
    </Pressable>
  );

  return (
    <Modal
      visible={visible}
      transparent
      animationType="fade"
      onRequestClose={onClose}
      testID={testID}
    >
      <View style={[styles.backdrop, { backgroundColor: colors.scrim }]}>
        <Pressable
          style={StyleSheet.absoluteFill}
          onPress={onClose}
          accessibilityRole="button"
          accessibilityLabel={t('common.close')}
        />
        <View style={[styles.card, { backgroundColor: colors.surface }]}>
          {row('edit', Pencil, t('recipeEditor.edit'), colors.text, onEdit)}
          {row('delete', Trash2, t('recipeDetail.delete'), colors.error, onDelete)}
        </View>
      </View>
    </Modal>
  );
}

export interface ConfirmDeleteRecipeDialogProps {
  visible: boolean;
  /** Store failure detail — kept visible inside the dialog on error. */
  error?: string | null;
  /** A removal is being persisted — buttons stay disabled. */
  busy: boolean;
  onConfirm: () => void;
  onCancel: () => void;
  testID?: string;
}

/**
 * Explicit confirmation before deleting a local recipe. Stays open on
 * failure with the store's error reason, so a rejected write never
 * looks like a silent success.
 */
export function ConfirmDeleteRecipeDialog({
  visible,
  error,
  busy,
  onConfirm,
  onCancel,
  testID = 'detail-delete-confirm',
}: ConfirmDeleteRecipeDialogProps) {
  const { t } = useI18n();
  const { colors } = useTheme();

  return (
    <Modal
      visible={visible}
      transparent
      animationType="fade"
      onRequestClose={onCancel}
      testID={testID}
    >
      <View style={[styles.backdrop, { backgroundColor: colors.scrim }]}>
        <View style={[styles.card, { backgroundColor: colors.surface }]}>
          <AppText variant="heading">{t('recipeDetail.deleteTitle')}</AppText>
          <AppText variant="body" color="textSecondary">
            {t('recipeDetail.deleteBody')}
          </AppText>
          {error ? (
            <AppText variant="caption" color="error" testID={`${testID}-error`}>
              {t('recipeDetail.deleteError')}
              {error ? ` — ${error}` : ''}
            </AppText>
          ) : null}
          <View style={styles.confirmRow}>
            <View style={styles.confirmCell}>
              <Button
                title={t('common.cancel')}
                variant="ghost"
                disabled={busy}
                onPress={onCancel}
                testID={`${testID}-cancel`}
              />
            </View>
            <View style={styles.confirmCell}>
              <Button
                title={busy ? t('recipeDetail.deleting') : t('recipeDetail.delete')}
                variant="danger"
                loading={busy}
                disabled={busy}
                onPress={onConfirm}
                testID={`${testID}-delete`}
              />
            </View>
          </View>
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
    gap: spacing.xs,
  },
  row: {
    minHeight: states.minTouchTarget,
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.md,
    paddingHorizontal: spacing.sm,
    borderRadius: radii.md,
  },
  confirmRow: { flexDirection: 'row', gap: spacing.sm, marginTop: spacing.sm },
  confirmCell: { flex: 1 },
});
