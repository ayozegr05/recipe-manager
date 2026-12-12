import { Image, ScrollView, StyleSheet, View } from 'react-native';
import { Camera, ChevronLeft, ChevronRight, Images, Star, Trash2 } from 'lucide-react-native';
import { useI18n } from '@/i18n';
import { useTheme } from '@/design-system/theme/ThemeProvider';
import { iconSizes, iconStrokeWidth, radii, spacing } from '@/design-system/tokens';
import { AppText, Button, IconButton } from '@/design-system/components';
import { photoFileUri, MAX_RECIPE_PHOTOS } from '../../data/local-recipe';
import type { DraftPhoto } from '../../lib/recipe-draft';

export interface PhotoManagerProps {
  photos: DraftPhoto[];
  coverPhotoId: string | null;
  onPickGallery: () => void;
  onCaptureCamera: () => void;
  onSetCover: (id: string) => void;
  onRemove: (id: string) => void;
  onMove: (id: string, direction: -1 | 1) => void;
  /** Localized note, e.g. permission denied. */
  notice?: string;
  error?: string;
  busy?: boolean;
  testID?: string;
}

const THUMB = 96;

/**
 * Photo management for step 1: ordered thumbnails with cover marking,
 * removal and accessible reorder; gallery + camera actions capped by
 * MAX_RECIPE_PHOTOS with a live n/max counter.
 */
export function PhotoManager({
  photos,
  coverPhotoId,
  onPickGallery,
  onCaptureCamera,
  onSetCover,
  onRemove,
  onMove,
  notice,
  error,
  busy = false,
  testID = 'photo-manager',
}: PhotoManagerProps) {
  const { t } = useI18n();
  const { colors } = useTheme();
  const remaining = MAX_RECIPE_PHOTOS - photos.length;
  const coverId = coverPhotoId ?? photos[0]?.id;

  return (
    <View testID={testID}>
      <View style={styles.header}>
        <AppText variant="label">{t('recipeEditor.photos')}</AppText>
        <AppText
          variant="caption"
          color="textSecondary"
          accessibilityLabel={t('recipeEditor.photosCount', {
            count: photos.length,
            max: MAX_RECIPE_PHOTOS,
          })}
          testID={`${testID}-count`}
        >
          {photos.length}/{MAX_RECIPE_PHOTOS}
        </AppText>
      </View>

      {photos.length > 0 ? (
        <ScrollView horizontal showsHorizontalScrollIndicator={false} style={styles.row}>
          {photos.map((photo, index) => {
            const isCover = photo.id === coverId;
            return (
              <View key={photo.id} style={styles.cell} testID={`${testID}-item-${index}`}>
                <Image
                  source={{ uri: photoFileUri(photo.fileName) }}
                  style={[styles.thumb, { borderColor: isCover ? colors.primary : colors.border }]}
                  testID={`${testID}-image-${index}`}
                />
                <View style={styles.cellActions}>
                  <IconButton
                    icon={Star}
                    size="sm"
                    tone={isCover ? 'primary' : 'textSecondary'}
                    accessibilityLabel={t(
                      isCover ? 'recipeEditor.isCover' : 'recipeEditor.setCover',
                    )}
                    accessibilityState={{ selected: isCover }}
                    disabled={isCover}
                    onPress={() => onSetCover(photo.id)}
                    testID={`${testID}-cover-${index}`}
                  />
                  <IconButton
                    icon={ChevronLeft}
                    size="sm"
                    tone="textSecondary"
                    accessibilityLabel={t('recipeEditor.moveLeft')}
                    disabled={index === 0}
                    onPress={() => onMove(photo.id, -1)}
                    testID={`${testID}-left-${index}`}
                  />
                  <IconButton
                    icon={ChevronRight}
                    size="sm"
                    tone="textSecondary"
                    accessibilityLabel={t('recipeEditor.moveRight')}
                    disabled={index === photos.length - 1}
                    onPress={() => onMove(photo.id, 1)}
                    testID={`${testID}-right-${index}`}
                  />
                  <IconButton
                    icon={Trash2}
                    size="sm"
                    tone="error"
                    accessibilityLabel={t('recipeEditor.removePhoto')}
                    onPress={() => onRemove(photo.id)}
                    testID={`${testID}-remove-${index}`}
                  />
                </View>
              </View>
            );
          })}
        </ScrollView>
      ) : null}

      <View style={styles.actions}>
        <View style={styles.actionButton}>
          <Images size={iconSizes.sm} strokeWidth={iconStrokeWidth} color={colors.primary} />
          <Button
            title={t('recipeEditor.addFromGallery')}
            variant="secondary"
            disabled={busy || remaining <= 0}
            onPress={onPickGallery}
            testID={`${testID}-gallery`}
          />
        </View>
        <View style={styles.actionButton}>
          <Camera size={iconSizes.sm} strokeWidth={iconStrokeWidth} color={colors.primary} />
          <Button
            title={t('recipeEditor.takePhoto')}
            variant="secondary"
            disabled={busy || remaining <= 0}
            onPress={onCaptureCamera}
            testID={`${testID}-camera`}
          />
        </View>
      </View>
      {notice ? (
        <AppText variant="caption" color="error" testID={`${testID}-notice`}>
          {notice}
        </AppText>
      ) : null}
      {error ? (
        <AppText variant="caption" color="error" testID={`${testID}-error`}>
          {error}
        </AppText>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  header: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    marginBottom: spacing.xs,
  },
  row: { marginBottom: spacing.sm },
  cell: { marginRight: spacing.sm },
  thumb: {
    width: THUMB,
    height: THUMB,
    borderRadius: radii.md,
    borderWidth: 2,
    backgroundColor: '#00000011',
  },
  cellActions: { flexDirection: 'row', justifyContent: 'center' },
  actions: { flexDirection: 'row', gap: spacing.sm, flexWrap: 'wrap' },
  actionButton: { flexDirection: 'row', alignItems: 'center', gap: spacing.xs },
});
