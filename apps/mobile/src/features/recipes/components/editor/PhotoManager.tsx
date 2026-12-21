import { useEffect, useRef, useState } from 'react';
import { useFontsLoaded } from '@/design-system/fonts';
import {
  Image,
  PanResponder,
  Pressable,
  StyleSheet,
  useWindowDimensions,
  View,
} from 'react-native';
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
import { AppText, IconButton, useKeyboardAvoidance } from '@/design-system/components';
import { MAX_RECIPE_PHOTOS } from '../../data/local-recipe';
import { draftPhotoSource, type DraftPhoto } from '../../lib/recipe-draft';
import { DRAG_LONG_PRESS_MS, reorderAccessibility } from './DragHandle';
import { PhotoSourceDialog } from './PhotoSourceDialog';

export interface PhotoManagerProps {
  photos: DraftPhoto[];
  coverPhotoId: string | null;
  onPickGallery: () => void;
  onCaptureCamera: () => void;
  onSetCover: (id: string) => void;
  onRemove: (id: string) => void;
  onReplace: (id: string) => void;
  /** Returns whether the move was accepted — rejected moves stay silent. */
  onMove: (id: string, direction: -1 | 1) => boolean;
  /** Drag-and-drop result: move the photo at `from` to position `to`. */
  onReorder: (from: number, to: number) => void;
  /** Localized note, e.g. permission denied. */
  notice?: string;
  error?: string;
  busy?: boolean;
  /**
   * View-only strip — server-managed remote photos (synced records).
   * No add affordances, no selection, no drag, no action bar.
   */
  readOnly?: boolean;
  testID?: string;
}

const SLOT_GAP = spacing.sm;

/**
 * Target slot for a horizontal drop. The dragged thumb is clamped to the
 * row, so the result is always a valid index — rounding is enough.
 */
export function computePhotoDropIndex(
  fromIndex: number,
  dx: number,
  stride: number,
  total: number,
): number {
  const raw = fromIndex + dx / stride;
  return Math.min(Math.max(Math.round(raw), 0), total - 1);
}

interface PhotoThumbProps {
  photo: DraftPhoto;
  index: number;
  total: number;
  width: number;
  isCover: boolean;
  isSelected: boolean;
  isActive: boolean;
  onSelect: () => void;
  onMove: (direction: -1 | 1) => boolean;
  /** Long-press begins the drag; release without moving cancels it. */
  onLongPress: () => void;
  onPressOut: () => void;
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
  onLongPress,
  onPressOut,
  testID,
}: PhotoThumbProps) {
  const { t } = useI18n();
  const { colors } = useTheme();
  const actions = [
    ...(index > 0
      ? [
          {
            name: 'moveLeft',
            label: t('recipeEditor.moveLeft'),
            onPerform: () => onMove(-1),
            announcement: t('recipeEditor.movedTo', { n: index, total }),
          },
        ]
      : []),
    ...(index < total - 1
      ? [
          {
            name: 'moveRight',
            label: t('recipeEditor.moveRight'),
            onPerform: () => onMove(1),
            announcement: t('recipeEditor.movedTo', { n: index + 2, total }),
          },
        ]
      : []),
  ];
  return (
    <Pressable
      delayLongPress={DRAG_LONG_PRESS_MS}
      onLongPress={onLongPress}
      onPressOut={onPressOut}
      {...reorderAccessibility(actions)}
      onPress={onSelect}
      accessibilityRole="button"
      accessibilityState={{ selected: isSelected }}
      accessibilityLabel={[
        t('recipeDetail.photoPosition', { current: index + 1, total }),
        isCover ? t('recipeEditor.isCover') : null,
      ]
        .filter(Boolean)
        .join(', ')}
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
        source={draftPhotoSource(photo)}
        style={styles.slotImage}
        accessible={false}
        testID={testID.replace('-item-', '-image-')}
      />
      {isCover ? (
        <View style={[styles.slotCover, { backgroundColor: colors.coverBadge }]}>
          <Star
            size={iconSizes.sm - 4}
            strokeWidth={iconStrokeWidth}
            color={colors.onCoverBadge}
            fill={colors.coverStar}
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
  readOnly = false,
  testID = 'photo-manager',
}: PhotoManagerProps) {
  const { t } = useI18n();
  const { colors } = useTheme();
  const fontsLoaded = useFontsLoaded();
  const kb = useKeyboardAvoidance();
  const { width: windowWidth } = useWindowDimensions();
  const [sourceOpen, setSourceOpen] = useState(false);
  // Thumbnail width derives from the measured row (window width minus the
  // page gutters until the first layout), so three slots always fit.
  const [rowWidth, setRowWidth] = useState(windowWidth - 2 * pageGutter);
  const slotWidth = Math.floor((rowWidth - SLOT_GAP * (MAX_RECIPE_PHOTOS - 1)) / MAX_RECIPE_PHOTOS);
  const emptySlots = readOnly ? [] : Array.from({ length: MAX_RECIPE_PHOTOS - photos.length });
  const coverId = coverPhotoId ?? photos[0]?.id;

  // ── Bounded drag-and-drop ──────────────────────────────────────────
  // react-native-draglist's live horizontal reorder proved unreliable on
  // device (cells escaping the row, siblings landing off by the
  // separator width). With at most three thumbnails a dedicated
  // long-press → pan gesture is simpler and fully clamped: the active
  // thumb can never leave the row and drops always compute a valid
  // index. The gap is folded into each cell so slide distances are exact.
  const stride = slotWidth + SLOT_GAP;
  const [drag, setDrag] = useState<{ index: number; dx: number } | null>(null);
  const dragRef = useRef<{ index: number; dx: number } | null>(null);
  const panActiveRef = useRef(false);
  const geomRef = useRef({ stride, total: photos.length });
  geomRef.current = { stride, total: photos.length };

  const beginDrag = (index: number) => {
    kb?.setScrollLocked(true);
    dragRef.current = { index, dx: 0 };
    setDrag({ index, dx: 0 });
  };

  const finishDrag = () => {
    const d = dragRef.current;
    panActiveRef.current = false;
    if (d) {
      const target = computePhotoDropIndex(
        d.index,
        d.dx,
        geomRef.current.stride,
        geomRef.current.total,
      );
      if (target !== d.index) onReorder(d.index, target);
    }
    dragRef.current = null;
    setDrag(null);
    kb?.setScrollLocked(false);
  };
  const finishDragRef = useRef(finishDrag);
  finishDragRef.current = finishDrag;

  const panResponder = useRef(
    PanResponder.create({
      // Moves only become a drag after a long-press armed one — taps,
      // selects and scroll swipes stay free. shouldSet also marks the
      // pan active BEFORE the thumb's onPressOut fires on the steal.
      onMoveShouldSetPanResponder: (_e, g) => {
        if (dragRef.current != null && Math.abs(g.dx) > 4) {
          panActiveRef.current = true;
          return true;
        }
        return false;
      },
      onPanResponderGrant: () => {
        panActiveRef.current = true;
      },
      onPanResponderMove: (_e, g) => {
        const d = dragRef.current;
        if (!d) return;
        const { stride: s, total } = geomRef.current;
        // Clamp: the thumb's leading/trailing edge never leaves the row.
        const dx = Math.min(Math.max(g.dx, -d.index * s), (total - 1 - d.index) * s);
        dragRef.current = { index: d.index, dx };
        setDrag({ index: d.index, dx });
      },
      onPanResponderRelease: () => finishDragRef.current(),
      onPanResponderTerminate: () => finishDragRef.current(),
      onPanResponderTerminationRequest: () => false,
    }),
  ).current;

  const targetIndex =
    drag == null ? -1 : computePhotoDropIndex(drag.index, drag.dx, stride, photos.length);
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
          accessibilityRole="header"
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
        readOnly ? null : (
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
        )
      ) : (
        <>
          <View testID={`${testID}-cover`}>
            {coverPhoto ? (
              <Image
                source={draftPhotoSource(coverPhoto)}
                style={styles.cover}
                accessibilityLabel={t('recipeEditor.isCover')}
              />
            ) : null}
            <View style={[styles.coverBadge, { backgroundColor: colors.coverBadge }]}>
              <Star
                size={iconSizes.sm}
                strokeWidth={iconStrokeWidth}
                color={colors.onCoverBadge}
                fill={colors.coverStar}
              />
              <AppText variant="caption" style={{ color: colors.onCoverBadge }}>
                {t('recipeEditor.isCover')}
              </AppText>
            </View>
          </View>

          <View
            style={styles.slots}
            onLayout={(e) => setRowWidth(e.nativeEvent.layout.width)}
            {...panResponder.panHandlers}
            testID={`${testID}-slots`}
          >
            {photos.map((photo, index) => {
              const isDragging = drag?.index === index;
              let offset = 0;
              if (drag != null) {
                if (isDragging) {
                  offset = drag.dx;
                } else if (index > drag.index && index <= targetIndex) {
                  offset = -stride; // make room on the drop side
                } else if (index >= targetIndex && index < drag.index) {
                  offset = stride;
                }
              }
              return (
                <View
                  key={photo.id}
                  style={{
                    width: slotWidth + (index < photos.length - 1 ? SLOT_GAP : 0),
                    transform: [{ translateX: offset }],
                    zIndex: isDragging ? 10 : 0,
                  }}
                >
                  <PhotoThumb
                    photo={photo}
                    index={index}
                    total={photos.length}
                    width={slotWidth}
                    isCover={photo.id === coverId}
                    isSelected={photo.id === selectedId}
                    isActive={isDragging}
                    onSelect={() => {
                      if (!readOnly) setSelectedId(photo.id);
                    }}
                    onMove={(direction) => onMove(photo.id, direction)}
                    onLongPress={() => {
                      if (!readOnly) beginDrag(index);
                    }}
                    // When the pan responder stole the move this release
                    // is only a cancel — the real end comes from release.
                    onPressOut={() => {
                      if (!panActiveRef.current) finishDrag();
                    }}
                    testID={`${testID}-item-${index}`}
                  />
                </View>
              );
            })}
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

          {!readOnly && selectedPhoto ? (
            <View style={styles.actionBar} testID={`${testID}-actions`}>
              {/* Cover state is filled-vs-outline, not color alone:
                  selected → warm gold fill + contrasted outline,
                  unselected → outline in textSecondary. Kept enabled on
                  the current cover so it never reads as disabled. */}
              <IconButton
                icon={Star}
                size="sm"
                tone="textSecondary"
                iconColor={
                  selectedPhoto.id === coverId ? colors.coverStarStroke : colors.textSecondary
                }
                iconFill={selectedPhoto.id === coverId ? colors.coverStar : 'none'}
                accessibilityLabel={t(
                  selectedPhoto.id === coverId ? 'recipeEditor.isCover' : 'recipeEditor.setCover',
                )}
                accessibilityState={{ selected: selectedPhoto.id === coverId }}
                pressedStyle={{ backgroundColor: colors.surfaceSecondary }}
                onPress={() => onSetCover(selectedPhoto.id)}
                testID={`${testID}-cover-set`}
              />
              <IconButton
                icon={RefreshCw}
                size="sm"
                tone="textSecondary"
                accessibilityLabel={t('recipeEditor.replacePhoto')}
                disabled={busy}
                pressedStyle={{ backgroundColor: colors.surfaceSecondary }}
                onPress={() => onReplace(selectedPhoto.id)}
                testID={`${testID}-replace`}
              />
              <IconButton
                icon={Trash2}
                size="sm"
                tone="error"
                accessibilityLabel={t('recipeEditor.removePhoto')}
                pressedStyle={{ backgroundColor: colors.surfaceSecondary }}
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
