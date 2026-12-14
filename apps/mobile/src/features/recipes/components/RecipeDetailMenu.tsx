import { Modal, Pressable, StyleSheet, useWindowDimensions, View } from 'react-native';
import { Pencil, Trash2 } from 'lucide-react-native';
import { useI18n } from '@/i18n';
import { useTheme } from '@/design-system/theme/ThemeProvider';
import { iconSizes, iconStrokeWidth, radii, spacing, states } from '@/design-system/tokens';
import { AppText, Button, type Anchor } from '@/design-system/components';

export interface RecipeDetailMenuProps {
  visible: boolean;
  /**
   * Window rect of the ⋮ button the menu is anchored to — measured in
   * the parent before opening. Undefined falls back to the top-right
   * corner (also keeps tests deterministic without measureInWindow).
   */
  anchor?: Anchor | null;
  onEdit: () => void;
  onDelete: () => void;
  onClose: () => void;
  testID?: string;
}

const MENU_WIDTH = 210;
const MENU_GAP = spacing.sm;
const EDGE = spacing.sm;

/**
 * Overflow menu for the local-recipe detail header — a floating
 * popover anchored just under the ⋮ button (right edge aligned),
 * never a centered dimming dialog. Same anchored-overlay pattern as
 * the Select popover: transparent modal, outside tap / Android back
 * closes it, and opening it never moves the detail layout. Demo
 * recipes never reach this component (they are read-only).
 */
export function RecipeDetailMenu({
  visible,
  anchor,
  onEdit,
  onDelete,
  onClose,
  testID = 'detail-menu',
}: RecipeDetailMenuProps) {
  const { t } = useI18n();
  const { colors } = useTheme();
  const { width: windowWidth } = useWindowDimensions();

  const a: Anchor = anchor ?? { x: windowWidth - 60, y: 0, width: 44, height: 44 };
  const left = Math.min(
    Math.max(EDGE, a.x + a.width - MENU_WIDTH),
    Math.max(EDGE, windowWidth - MENU_WIDTH - EDGE),
  );
  const top = Math.max(EDGE, a.y + a.height + MENU_GAP);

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
      statusBarTranslucent
      navigationBarTranslucent
      onRequestClose={onClose}
      testID={testID}
    >
      {/* Transparent backdrop — the detail stays fully visible. */}
      <Pressable
        style={StyleSheet.absoluteFill}
        onPress={onClose}
        accessibilityRole="button"
        accessibilityLabel={t('common.close')}
        testID={`${testID}-backdrop`}
      />
      <View
        accessibilityViewIsModal
        style={[
          styles.menu,
          {
            left,
            top,
            width: MENU_WIDTH,
            backgroundColor: colors.surface,
            borderColor: colors.border,
          },
        ]}
      >
        {row('edit', Pencil, t('recipeEditor.edit'), colors.text, onEdit)}
        <View style={[styles.divider, { backgroundColor: colors.border }]} />
        {row('delete', Trash2, t('recipeDetail.delete'), colors.error, onDelete)}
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
        <View accessibilityViewIsModal style={[styles.card, { backgroundColor: colors.surface }]}>
          <AppText variant="heading" accessibilityRole="header">
            {t('recipeDetail.deleteTitle')}
          </AppText>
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
  menu: {
    position: 'absolute',
    borderWidth: 1,
    borderRadius: radii.lg,
    overflow: 'hidden',
    elevation: 4,
    paddingVertical: spacing.xs,
  },
  divider: { height: StyleSheet.hairlineWidth, marginHorizontal: spacing.md },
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
    paddingHorizontal: spacing.md,
  },
  confirmRow: { flexDirection: 'row', gap: spacing.sm, marginTop: spacing.sm },
  confirmCell: { flex: 1 },
});
