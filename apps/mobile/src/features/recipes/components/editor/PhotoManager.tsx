import { useEffect, useState } from 'react';
import { useFontsLoaded } from '@/design-system/fonts';
import { Image, Pressable, StyleSheet, View } from 'react-native';
import { ChevronLeft, ChevronRight, ImagePlus, RefreshCw, Star, Trash2 } from 'lucide-react-native';
import { useI18n } from '@/i18n';
import { useTheme } from '@/design-system/theme/ThemeProvider';
import {
  fontFamily,
  iconSizes,
  iconStrokeWidth,
  radii,
  spacing,
  states,
} from '@/design-system/tokens';
import { AppText, IconButton } from '@/design-system/components';
import { photoFileUri, MAX_RECIPE_PHOTOS } from '../../data/local-recipe';
import type { DraftPhoto } from '../../lib/recipe-draft';
import { PhotoSourceDialog } from './PhotoSourceDialog';

export interface PhotoManagerProps {
  photos: DraftPhoto[];
  coverPhotoId: string | null;
  onPickGallery: () => void;
  onCaptureCamera: () => void;
  onSetCover: (id: string) => void;
  onRemove: (id: string) => void;
  onReplace: (id: string) => void;
  onMove: (id: string, direction: -1 | 1) => void;
  /** Localized note, e.g. permission denied. */
  notice?: string;
  error?: string;
  busy?: boolean;
  testID?: string;
}

/**
 * Photo management for step 1. Empty state: a tappable placeholder area
 * inviting the first photo. With photos: the cover in 16:9 plus exactly
 * MAX_RECIPE_PHOTOS fixed thumbnail slots — empty slots double as the
 * add affordance, so new photos are always discoverable without
 * scrolling. A shared action bar (cover, move, replace, remove) acts on
 * the selected thumbnail with full-size accessible targets.
 */
export function PhotoManager({
  photos,
  coverPhotoId,
  onPickGallery,
  onCaptureCamera,
  onSetCover,
  onRemove,
  onReplace,
  onMove,
  notice,
  error,
  busy = false,
  testID = 'photo-manager',
}: PhotoManagerProps) {
  const { t } = useI18n();
  const { colors } = useTheme();
  const fontsLoaded = useFontsLoaded();
  const [sourceOpen, setSourceOpen] = useState(false);
  const coverId = coverPhotoId ?? photos[0]?.id;
  const coverPhoto = photos.find((p) => p.id === coverId) ?? photos[0];

  // The action bar targets the selected thumbnail; it follows the cover
  // until the user picks another slot and self-heals on removal.
  const [selectedId, setSelectedId] = useState<string | null>(null);
  useEffect(() => {
    if (selectedId == null || !photos.some((p) => p.id === selectedId)) {
      setSelectedId(coverPhoto?.id ?? null);
    }
  }, [photos, coverPhoto?.id, selectedId]);

  const selectedIndex = photos.findIndex((p) => p.id === selectedId);
  const selectedPhoto = selectedIndex >= 0 ? photos[selectedIndex] : undefined;
  const openSource = () => {
    if (!busy) setSourceOpen(true);
  };
  const choose = (action: () => void) => {
    setSourceOpen(false);
    action();
  };
  const slots = Array.from({ length: MAX_RECIPE_PHOTOS }, (_, i) => photos[i]);

  return (
    <View testID={testID}>
      <View style={styles.header}>
        <AppText
          variant="label"
          style={fontsLoaded ? { fontFamily: fontFamily.interSemiBold } : undefined}
        >
          {t('recipeEditor.photos')}
        </AppText>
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

      {photos.length === 0 ? (
        <Pressable
          onPress={openSource}
          accessibilityRole="button"
          accessibilityLabel={`${t('recipeEditor.addPhotos')}. ${t('recipeEditor.addPhotosHint', { max: MAX_RECIPE_PHOTOS })}`}
          disabled={busy}
          style={({ pressed }) => [
            styles.emptyArea,
            { backgroundColor: colors.surfaceSecondary, borderColor: colors.borderStrong },
            pressed && { opacity: states.pressedOpacity },
          ]}
          testID={`${testID}-empty`}
        >
          <ImagePlus size={iconSizes.xl} strokeWidth={iconStrokeWidth} color={colors.primary} />
          <AppText
            variant="body"
            style={[styles.emptyTitle, fontsLoaded && { fontFamily: fontFamily.interSemiBold }]}
          >
            {t('recipeEditor.addPhotos')}
          </AppText>
          <AppText variant="caption" color="textSecondary">
            {t('recipeEditor.addPhotosHint', { max: MAX_RECIPE_PHOTOS })}
          </AppText>
        </Pressable>
      ) : (
        <>
          <View testID={`${testID}-cover`}>
            {coverPhoto ? (
              <Image
                source={{ uri: photoFileUri(coverPhoto.fileName) }}
                style={styles.cover}
                accessibilityLabel={t('recipeEditor.isCover')}
              />
            ) : null}
            <View style={[styles.coverBadge, { backgroundColor: colors.accent }]}>
              <Star
                size={iconSizes.sm}
                strokeWidth={iconStrokeWidth}
                color={colors.onAccent}
                fill={colors.onAccent}
              />
              <AppText variant="caption" style={{ color: colors.onAccent }}>
                {t('recipeEditor.isCover')}
              </AppText>
            </View>
          </View>

          <View style={styles.slots}>
            {slots.map((photo, index) =>
              photo ? (
                <Pressable
                  key={photo.id}
                  onPress={() => setSelectedId(photo.id)}
                  accessibilityRole="button"
                  accessibilityState={{ selected: photo.id === selectedId }}
                  accessibilityLabel={`${t('recipeEditor.photos')} ${index + 1}`}
                  style={[
                    styles.slot,
                    {
                      borderColor: photo.id === selectedId ? colors.primary : colors.border,
                    },
                  ]}
                  testID={`${testID}-item-${index}`}
                >
                  <Image
                    source={{ uri: photoFileUri(photo.fileName) }}
                    style={styles.slotImage}
                    testID={`${testID}-image-${index}`}
                  />
                  {photo.id === coverId ? (
                    <View style={[styles.slotCover, { backgroundColor: colors.accent }]}>
                      <Star
                        size={iconSizes.sm - 4}
                        strokeWidth={iconStrokeWidth}
                        color={colors.onAccent}
                        fill={colors.onAccent}
                      />
                    </View>
                  ) : null}
                </Pressable>
              ) : (
                <Pressable
                  key={`empty-${index}`}
                  onPress={openSource}
                  accessibilityRole="button"
                  accessibilityLabel={t('recipeEditor.addPhotos')}
                  disabled={busy}
                  style={[
                    styles.slot,
                    styles.slotEmpty,
                    { backgroundColor: colors.surfaceSecondary, borderColor: colors.borderStrong },
                  ]}
                  testID={`${testID}-slot-${index}`}
                >
                  <ImagePlus
                    size={iconSizes.md}
                    strokeWidth={iconStrokeWidth}
                    color={colors.textSecondary}
                  />
                </Pressable>
              ),
            )}
          </View>

          {selectedPhoto ? (
            <View style={styles.actionBar} testID={`${testID}-actions`}>
              <IconButton
                icon={Star}
                size="sm"
                tone={selectedPhoto.id === coverId ? 'primary' : 'textSecondary'}
                accessibilityLabel={t(
                  selectedPhoto.id === coverId ? 'recipeEditor.isCover' : 'recipeEditor.setCover',
                )}
                accessibilityState={{ selected: selectedPhoto.id === coverId }}
                disabled={selectedPhoto.id === coverId}
                onPress={() => onSetCover(selectedPhoto.id)}
                testID={`${testID}-cover-set`}
              />
              <IconButton
                icon={ChevronLeft}
                size="sm"
                tone="textSecondary"
                accessibilityLabel={t('recipeEditor.moveLeft')}
                disabled={selectedIndex === 0}
                onPress={() => onMove(selectedPhoto.id, -1)}
                testID={`${testID}-move-left`}
              />
              <IconButton
                icon={ChevronRight}
                size="sm"
                tone="textSecondary"
                accessibilityLabel={t('recipeEditor.moveRight')}
                disabled={selectedIndex === photos.length - 1}
                onPress={() => onMove(selectedPhoto.id, 1)}
                testID={`${testID}-move-right`}
              />
              <IconButton
                icon={RefreshCw}
                size="sm"
                tone="textSecondary"
                accessibilityLabel={t('recipeEditor.replacePhoto')}
                disabled={busy}
                onPress={() => onReplace(selectedPhoto.id)}
                testID={`${testID}-replace`}
              />
              <IconButton
                icon={Trash2}
                size="sm"
                tone="error"
                accessibilityLabel={t('recipeEditor.removePhoto')}
                onPress={() => onRemove(selectedPhoto.id)}
                testID={`${testID}-remove`}
              />
            </View>
          ) : null}
        </>
      )}

      <PhotoSourceDialog
        visible={sourceOpen}
        onGallery={() => choose(onPickGallery)}
        onCamera={() => choose(onCaptureCamera)}
        onCancel={() => setSourceOpen(false)}
        testID={`${testID}-source`}
      />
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
  emptyArea: {
    aspectRatio: 16 / 9,
    borderWidth: 1,
    borderRadius: radii.lg,
    alignItems: 'center',
    justifyContent: 'center',
    marginBottom: spacing.sm,
  },
  emptyTitle: { marginTop: spacing.xs },
  cover: {
    width: '100%',
    aspectRatio: 16 / 9,
    borderRadius: radii.lg,
    backgroundColor: '#00000011',
  },
  coverBadge: {
    position: 'absolute',
    top: spacing.sm,
    left: spacing.sm,
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.xs / 2,
    paddingHorizontal: spacing.sm,
    paddingVertical: spacing.xs / 2,
    borderRadius: radii.sm,
  },
  slots: { flexDirection: 'row', gap: spacing.sm, marginTop: spacing.sm },
  slot: {
    flex: 1,
    aspectRatio: 4 / 3,
    borderRadius: radii.md,
    borderWidth: 2,
    overflow: 'hidden',
  },
  slotImage: { width: '100%', height: '100%' },
  slotEmpty: {
    alignItems: 'center',
    justifyContent: 'center',
  },
  slotCover: {
    position: 'absolute',
    top: spacing.xs / 2,
    left: spacing.xs / 2,
    borderRadius: radii.sm,
    padding: 3,
  },
  actionBar: {
    flexDirection: 'row',
    justifyContent: 'center',
    gap: spacing.xs,
    marginTop: spacing.xs,
  },
});
