import { Modal, Pressable, StyleSheet, View } from 'react-native';
import { Camera, Images } from 'lucide-react-native';
import { useI18n } from '@/i18n';
import { useTheme } from '@/design-system/theme/ThemeProvider';
import { iconSizes, iconStrokeWidth, radii, spacing, states } from '@/design-system/tokens';
import { AppText, Button } from '@/design-system/components';

export interface PhotoSourceDialogProps {
  visible: boolean;
  onGallery: () => void;
  onCamera: () => void;
  onCancel: () => void;
  testID?: string;
}

/**
 * Compact source chooser shown when adding photos: gallery, camera or
 * cancel. Purely presentational — the picker/permission logic stays in
 * the photo pipeline the caller invokes.
 */
export function PhotoSourceDialog({
  visible,
  onGallery,
  onCamera,
  onCancel,
  testID = 'photo-source',
}: PhotoSourceDialogProps) {
  const { t } = useI18n();
  const { colors } = useTheme();

  const row = (
    key: 'gallery' | 'camera',
    Icon: typeof Images,
    label: string,
    onPress: () => void,
  ) => (
    <Pressable
      onPress={onPress}
      accessibilityRole="button"
      accessibilityLabel={label}
      style={({ pressed }) => [styles.row, pressed && { backgroundColor: colors.surfaceSecondary }]}
      testID={`${testID}-${key}`}
    >
      <Icon size={iconSizes.md} strokeWidth={iconStrokeWidth} color={colors.primary} />
      <AppText variant="body">{label}</AppText>
    </Pressable>
  );

  return (
    <Modal
      visible={visible}
      transparent
      animationType="fade"
      onRequestClose={onCancel}
      testID={testID}
    >
      <View style={[styles.backdrop, { backgroundColor: colors.scrim }]}>
        <Pressable
          style={StyleSheet.absoluteFill}
          onPress={onCancel}
          accessibilityRole="button"
          accessibilityLabel={t('common.cancel')}
        />
        <View accessibilityViewIsModal style={[styles.card, { backgroundColor: colors.surface }]}>
          <AppText variant="heading" accessibilityRole="header" style={styles.title}>
            {t('recipeEditor.source.title')}
          </AppText>
          {row('gallery', Images, t('recipeEditor.source.gallery'), onGallery)}
          {row('camera', Camera, t('recipeEditor.source.camera'), onCamera)}
          <Button
            title={t('common.cancel')}
            variant="ghost"
            onPress={onCancel}
            style={styles.cancel}
            testID={`${testID}-cancel`}
          />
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
  title: { marginBottom: spacing.xs },
  row: {
    minHeight: states.minTouchTarget,
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.md,
    paddingHorizontal: spacing.sm,
    borderRadius: radii.md,
  },
  cancel: { marginTop: spacing.xs },
});
