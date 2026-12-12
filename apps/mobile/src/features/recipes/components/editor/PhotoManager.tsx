import { useEffect, useState } from 'react';
import { useFontsLoaded } from '@/design-system/fonts';
import { Image, Pressable, StyleSheet, useWindowDimensions, View } from 'react-native';
import DragList from 'react-native-draglist';
import { GripVertical, ImagePlus, RefreshCw, Star, Trash2 } from 'lucide-react-native';
import { useI18n } from '@/i18n';
import { useTheme } from '@/design-system/theme/ThemeProvider';
import {
  fontFamily,
  iconSizes,
  iconStrokeWidth,
  pageGutter,
  radii,
  spacing,
  states,
} from '@/design-system/tokens';
import { AppText, IconButton } from '@/design-system/components';
import { photoFileUri, MAX_RECIPE_PHOTOS } from '../../data/local-recipe';
import type { DraftPhoto } from '../../lib/recipe-draft';
import { reorderAccessibility, useLongPressDrag } from './DragHandle';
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
  /** Drag-and-drop result: move the photo at `from` to position `to`. */
  onReorder: (from: number, to: number) => void;
  /** Localized note, e.g. permission denied. */
  notice?: string;
  error?: string;
  busy?: boolean;
  testID?: string;
}

const SLOT_GAP = spacing.sm;

interface PhotoThumbProps {
  photo: DraftPhoto;
  index: number;
  total: number;
  width: number;
  isCover: boolean;
  isSelected: boolean;
  isActive: boolean;
  onSelect: () => void;
  onMove: (direction: -1 | 1) => void;
  onDragStart: () => void;
  onDragEnd: () => void;
  testID: string;
}

/**
 * One draggable thumbnail. Tap selects it for the action bar; a long
 * press lifts it for drag-reordering (visible grip badge); screen-reader
 * users get "move earlier/later" accessibility actions instead.
 */
function PhotoThumb({
  photo,
  index,
  total,
  width,
  isCover,
  isSelected,
  isActive,
  onSelect,
  onMove,
  onDragStart,
  onDragEnd,
  testID,
}: PhotoThumbProps) {
  const { t } = useI18n();
  const { colors } = useTheme();
  const drag = useLongPressDrag(onDragStart, onDragEnd);
  const actions = [
    ...(index > 0
      ? [{ name: 'moveLeft', label: t('recipeEditor.moveLeft'), onPerform: () => onMove(-1) }]
      : []),
    ...(index < total - 1
      ? [{ name: 'moveRight', label: t('recipeEditor.moveRight'), onPerform: () => onMove(1) }]
      : []),
  ];
  return (
    <Pressable
      {...drag}
      {...reorderAccessibility(actions)}
      onPress={onSelect}
      accessibilityRole="button"
      accessibilityState={{ selected: isSelected }}
      accessibilityLabel={`${t('recipeEditor.photos')} ${index + 1}`}
      accessibilityHint={t('recipeEditor.dragHandleHint')}
      style={[
        styles.slotBase,
        {
          width,
          height: (width * 3) / 4,
          borderColor: isActive || isSelected ? colors.primary : colors.border,
        },
        isActive && styles.lifted,
      ]}
      testID={testID}
    >
      <Image
        source={{ uri: photoFileUri(photo.fileName) }}
        style={styles.slotImage}
        testID={testID.replace('-item-', '-image-')}
      />
      {isCover ? (
        <View style={[styles.slotCover, { backgroundColor: colors.accent }]}>
          <Star
            size={iconSizes.sm - 4}
            strokeWidth={iconStrokeWidth}
            color={colors.onAccent}
            fill={colors.onAccent}
          />
        </View>
      ) : null}
      <View
        pointerEvents="none"
        style={[styles.grip, { backgroundColor: colors.surface }]}
        testID={testID.replace('-item-', '-grip-')}
      >
        <GripVertical
          size={iconSizes.sm}
          strokeWidth={iconStrokeWidth}
          color={colors.textSecondary}
        />
      </View>
    </Pressable>
  );
}

/**
 * Photo management for step 1. Empty state: a tappable placeholder area
 * inviting the first photo. With photos: the cover in 16:9 plus exactly
 * MAX_RECIPE_PHOTOS fixed thumbnail slots — empty slots double as the
 * add affordance, so new photos are always discoverable without
 * scrolling. Thumbnails reorder by long-press drag (cover designation is
 * independent of order); a shared action bar (cover, replace, remove)
 * acts on the selected thumbnail with full-size accessible targets.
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
  onReorder,
  notice,
  error,
  busy = false,
  testID = 'photo-manager',
}: PhotoManagerProps) {
  const { t } = useI18n();
  const { colors } = useTheme();
  const fontsLoaded = useFontsLoaded();
  const { width: windowWidth } = useWindowDimensions();
  const [sourceOpen, setSourceOpen] = useState(false);
  // Thumbnail width derives from the measured row (window width minus the
  // page gutters until the first layout), so three slots always fit.
  const [rowWidth, setRowWidth] = useState(windowWidth - 2 * pageGutter);
  const slotWidth = Math.floor((rowWidth - SLOT_GAP * (MAX_RECIPE_PHOTOS - 1)) / MAX_RECIPE_PHOTOS);
  const emptySlots = Array.from({ length: MAX_RECIPE_PHOTOS - photos.length });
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

          <View
            style={styles.slots}
            onLayout={(e) => setRowWidth(e.nativeEvent.layout.width)}
            testID={`${testID}-slots`}
          >
            <DragList
              horizontal
              scrollEnabled={false}
              data={photos}
              keyExtractor={(photo) => photo.id}
              onReordered={onReorder}
              containerStyle={{
                width: photos.length * slotWidth + (photos.length - 1) * SLOT_GAP,
                flexGrow: 0,
              }}
              renderItem={({ item, index, isActive, onDragStart, onDragEnd }) => (
                // No ItemSeparatorComponent: separators are invisible to
                // draglist's cell measurements, which skews slide targets
                // and makes thumbnails overlap mid-drag. The gap folds
                // into the cell so its measured extent equals the real
                // distance between positions.
                <View style={{ width: slotWidth + (index < photos.length - 1 ? SLOT_GAP : 0) }}>
                  <PhotoThumb
                    photo={item}
                    index={index}
                    total={photos.length}
                    width={slotWidth}
                    isCover={item.id === coverId}
                    isSelected={item.id === selectedId}
                    isActive={isActive}
                    onSelect={() => setSelectedId(item.id)}
                    onMove={(direction) => onMove(item.id, direction)}
                    onDragStart={onDragStart}
                    onDragEnd={onDragEnd}
                    testID={`${testID}-item-${index}`}
                  />
                </View>
              )}
            />
            {emptySlots.map((_, k) => {
              const index = photos.length + k;
              return (
                <Pressable
                  key={`empty-${index}`}
                  onPress={openSource}
                  accessibilityRole="button"
                  accessibilityLabel={t('recipeEditor.addPhotos')}
                  disabled={busy}
                  style={[
                    styles.slotBase,
                    styles.slotEmpty,
                    {
                      width: slotWidth,
                      height: (slotWidth * 3) / 4,
                      marginLeft: SLOT_GAP,
                      backgroundColor: colors.surfaceSecondary,
                      borderColor: colors.borderStrong,
                    },
                  ]}
                  testID={`${testID}-slot-${index}`}
                >
                  <ImagePlus
                    size={iconSizes.md}
                    strokeWidth={iconStrokeWidth}
                    color={colors.textSecondary}
                  />
                </Pressable>
              );
            })}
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
  slots: { flexDirection: 'row', marginTop: spacing.sm },
  slotBase: {
    borderRadius: radii.md,
    borderWidth: 2,
    overflow: 'hidden',
  },
  lifted: {
    elevation: 6,
    shadowOpacity: 0.25,
    shadowRadius: 6,
    shadowOffset: { width: 0, height: 3 },
  },
  grip: {
    position: 'absolute',
    right: spacing.xs / 2,
    bottom: spacing.xs / 2,
    borderRadius: radii.sm,
    padding: 2,
    opacity: 0.9,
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
