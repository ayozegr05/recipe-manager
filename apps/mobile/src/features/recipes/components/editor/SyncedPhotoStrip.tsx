import { useEffect, useState } from 'react';
import {
  ActivityIndicator,
  Image,
  Pressable,
  StyleSheet,
  useWindowDimensions,
  View,
} from 'react-native';
import { CloudOff, ImagePlus, Pause, RotateCcw, Trash2, X } from 'lucide-react-native';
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
import { useFontsLoaded } from '@/design-system/fonts';
import { AppText, IconButton } from '@/design-system/components';
import { MAX_RECIPE_PHOTOS, photoFileUri, type RemoteRecipePhoto } from '../../data/local-recipe';
import type { PendingPhotoOp } from '../../lib/remote-recipe-store';
import { PhotoSourceDialog } from './PhotoSourceDialog';

export interface SyncedPhotoStripProps {
  /** Confirmed remote photos of the live record. */
  photos: RemoteRecipePhoto[];
  coverPhotoId: string | null;
  /** Photo ops of THIS recipe — the only overlay source. */
  ops: PendingPhotoOp[];
  /** Confirmed + live adds already occupy every slot (D5). */
  capacityReached: boolean;
  busy?: boolean;
  onPickGallery: () => void;
  onCaptureCamera: () => void;
  /** Remove a CONFIRMED photo — upstream runs the confirmation dialog. */
  onRemove: (photoId: string) => void;
  onCancelOp: (photoId: string) => void;
  onRetryOp: (photoId: string) => void;
  onDiscardOp: (photoId: string) => void;
  /** Localized capacity hint shown when the tile is disabled. */
  limitHint?: string;
  testID?: string;
}

/**
 * Photo strip for SYNCED-recipe editing (Phase 4F.2). Unlike the local
 * editor's PhotoManager there is no staging, reorder, cover or replace:
 * every add/remove is an immediate store op (D1) and the tiles render
 * the composite of confirmed remote photos plus live op overlays —
 * queued/uploading, error with retry/discard, cancelled, chain-held
 * and recovery-pending, all announced for accessibility.
 */
export function SyncedPhotoStrip({
  photos,
  coverPhotoId,
  ops,
  capacityReached,
  busy = false,
  onPickGallery,
  onCaptureCamera,
  onRemove,
  onCancelOp,
  onRetryOp,
  onDiscardOp,
  limitHint,
  testID = 'synced-photo-strip',
}: SyncedPhotoStripProps) {
  const { t } = useI18n();
  const { colors } = useTheme();
  const fontsLoaded = useFontsLoaded();
  const { width: windowWidth } = useWindowDimensions();
  const [sourceOpen, setSourceOpen] = useState(false);
  const [rowWidth, setRowWidth] = useState(windowWidth - 2 * pageGutter);
  const slotWidth = Math.floor(
    (rowWidth - spacing.sm * (MAX_RECIPE_PHOTOS - 1)) / MAX_RECIPE_PHOTOS,
  );
  const onOverlay = colors.onPrimary;

  const addOps = ops.filter((op) => op.kind === 'photo-add');
  const delOps = ops.filter((op) => op.kind === 'photo-del');
  const delByPhotoId = new Map(delOps.map((op) => [op.photoId, op]));
  const occupied = photos.length + addOps.length;
  const emptyCount = Math.max(0, MAX_RECIPE_PHOTOS - occupied);
  const coverId = coverPhotoId ?? photos[0]?.id;
  const coverPhoto = photos.find((p) => p.id === coverId) ?? photos[0];

  const [selectedId, setSelectedId] = useState<string | null>(null);
  useEffect(() => {
    if (selectedId == null || !photos.some((p) => p.id === selectedId)) {
      setSelectedId(coverPhoto?.id ?? null);
    }
  }, [photos, coverPhoto?.id, selectedId]);
  const selectedPhoto = photos.find((p) => p.id === selectedId);
  const selectedDelOp = selectedPhoto != null ? delByPhotoId.get(selectedPhoto.id) : undefined;

  const openSource = () => {
    if (!busy && !capacityReached) setSourceOpen(true);
  };
  const choose = (action: () => void) => {
    setSourceOpen(false);
    action();
  };

  // Accessibility announcements of op-state transitions (E4F.36): the
  // label text itself is the payload — it re-renders inside a live
  // region, so queued → uploading → done reaches screen readers
  // without imperative calls.
  const opLabel = (op: PendingPhotoOp): string => {
    if (op.cancelled) return t('recipeEditor.photoState.cancelled');
    if (op.state === 'held') return t('recipeEditor.photoState.held');
    if (op.state === 'recovery-pending') return t('recipeEditor.photoState.recovery');
    if (op.settlement === 'conflicted' || op.settlement === 'operation-unresolved') {
      return t('recipeEditor.photoState.error');
    }
    if (op.kind === 'photo-del') return t('recipeEditor.photoState.deleting');
    return op.attempts === 0
      ? t('recipeEditor.photoState.queued')
      : t('recipeEditor.photoState.uploading');
  };

  // Overlay state machine for a photo-DEL op on a confirmed thumbnail:
  // exactly the states of the store contract — in-progress (spinner +
  // cancel), failed/uncertain or cancelled (retry + discard), held or
  // recovery-pending (parked icon + discard). Never an endless spinner:
  // a parked or failed delete shows NO activity indicator at all.
  const renderDelOpOverlayContent = (op: PendingPhotoOp) => {
    const failed =
      !op.cancelled &&
      op.state === 'active' &&
      (op.settlement === 'conflicted' || op.settlement === 'operation-unresolved');
    const inProgress = !op.cancelled && op.state === 'active' && !failed;
    if (inProgress) {
      return (
        <>
          <ActivityIndicator color={onOverlay} size="small" />
          <Pressable
            onPress={() => onCancelOp(op.photoId)}
            accessibilityRole="button"
            accessibilityLabel={t('recipeEditor.photoOp.cancel')}
            style={styles.overlayAction}
            testID={`${testID}-del-cancel-${op.photoId}`}
          >
            <X size={iconSizes.sm} strokeWidth={iconStrokeWidth} color={onOverlay} />
          </Pressable>
        </>
      );
    }
    if (op.state === 'held' || op.state === 'recovery-pending') {
      return (
        <View style={styles.overlayActionsRow}>
          {op.state === 'held' ? (
            <Pause size={iconSizes.sm} strokeWidth={iconStrokeWidth} color={onOverlay} />
          ) : (
            <CloudOff size={iconSizes.sm} strokeWidth={iconStrokeWidth} color={onOverlay} />
          )}
          <Pressable
            onPress={() => onDiscardOp(op.photoId)}
            accessibilityRole="button"
            accessibilityLabel={t('recipeEditor.photoOp.discard')}
            style={styles.overlayAction}
            testID={`${testID}-del-discard-${op.photoId}`}
          >
            <Trash2 size={iconSizes.sm} strokeWidth={iconStrokeWidth} color={onOverlay} />
          </Pressable>
        </View>
      );
    }
    // failed or cancelled — retry re-fences the SAME photoId (the store
    // replays the exact delete leg), discard consumes locally.
    return (
      <View style={styles.overlayActionsRow}>
        <Pressable
          onPress={() => onRetryOp(op.photoId)}
          accessibilityRole="button"
          accessibilityLabel={t('recipeEditor.photoOp.retry')}
          style={styles.overlayAction}
          testID={`${testID}-del-retry-${op.photoId}`}
        >
          <RotateCcw size={iconSizes.sm} strokeWidth={iconStrokeWidth} color={onOverlay} />
        </Pressable>
        <Pressable
          onPress={() => onDiscardOp(op.photoId)}
          accessibilityRole="button"
          accessibilityLabel={t('recipeEditor.photoOp.discard')}
          style={styles.overlayAction}
          testID={`${testID}-del-discard-${op.photoId}`}
        >
          <Trash2 size={iconSizes.sm} strokeWidth={iconStrokeWidth} color={onOverlay} />
        </Pressable>
      </View>
    );
  };

  const renderAddOpTile = (op: PendingPhotoOp) => {
    const failed =
      !op.cancelled &&
      op.state === 'active' &&
      (op.settlement === 'conflicted' || op.settlement === 'operation-unresolved');
    const inProgress = !op.cancelled && op.state === 'active' && !failed;
    return (
      <View
        key={`op-${op.photoId}`}
        style={[
          styles.slotBase,
          {
            width: slotWidth,
            height: (slotWidth * 3) / 4,
            marginLeft: spacing.sm,
            borderColor: colors.border,
          },
        ]}
        accessibilityLabel={opLabel(op)}
        accessibilityLiveRegion="polite"
        testID={`${testID}-op-${op.photoId}`}
      >
        {op.fileName != null ? (
          <Image source={{ uri: photoFileUri(op.fileName) }} style={styles.slotImage} />
        ) : null}
        <View style={[styles.overlay, { backgroundColor: colors.scrim }]}>
          {inProgress ? (
            <>
              <ActivityIndicator color={onOverlay} size="small" />
              <Pressable
                onPress={() => onCancelOp(op.photoId)}
                accessibilityRole="button"
                accessibilityLabel={t('recipeEditor.photoOp.cancel')}
                style={styles.overlayAction}
                testID={`${testID}-cancel-${op.photoId}`}
              >
                <X size={iconSizes.sm} strokeWidth={iconStrokeWidth} color={onOverlay} />
              </Pressable>
            </>
          ) : null}
          {failed || op.cancelled ? (
            <View style={styles.overlayActionsRow}>
              {/* §6 — never an inert visible action: with the absolute
                  sign cap reached the retry control is NOT offered;
                  discard remains the only honest resolution. */}
              {op.retryOfferable !== false ? (
                <Pressable
                  onPress={() => onRetryOp(op.photoId)}
                  accessibilityRole="button"
                  accessibilityLabel={t('recipeEditor.photoOp.retry')}
                  style={styles.overlayAction}
                  testID={`${testID}-retry-${op.photoId}`}
                >
                  <RotateCcw size={iconSizes.sm} strokeWidth={iconStrokeWidth} color={onOverlay} />
                </Pressable>
              ) : null}
              <Pressable
                onPress={() => onDiscardOp(op.photoId)}
                accessibilityRole="button"
                accessibilityLabel={t('recipeEditor.photoOp.discard')}
                style={styles.overlayAction}
                testID={`${testID}-discard-${op.photoId}`}
              >
                <Trash2 size={iconSizes.sm} strokeWidth={iconStrokeWidth} color={onOverlay} />
              </Pressable>
            </View>
          ) : null}
          {op.state === 'held' || op.state === 'recovery-pending' ? (
            <View style={styles.overlayActionsRow}>
              {op.state === 'held' ? (
                <Pause size={iconSizes.sm} strokeWidth={iconStrokeWidth} color={onOverlay} />
              ) : (
                <CloudOff size={iconSizes.sm} strokeWidth={iconStrokeWidth} color={onOverlay} />
              )}
              <Pressable
                onPress={() => onDiscardOp(op.photoId)}
                accessibilityRole="button"
                accessibilityLabel={t('recipeEditor.photoOp.discard')}
                style={styles.overlayAction}
                testID={`${testID}-discard-${op.photoId}`}
              >
                <Trash2 size={iconSizes.sm} strokeWidth={iconStrokeWidth} color={onOverlay} />
              </Pressable>
            </View>
          ) : null}
        </View>
      </View>
    );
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
            count: occupied,
            max: MAX_RECIPE_PHOTOS,
          })}
          testID={`${testID}-count`}
        >
          {occupied}/{MAX_RECIPE_PHOTOS}
        </AppText>
      </View>

      {photos.length === 0 && addOps.length === 0 ? (
        <Pressable
          onPress={openSource}
          accessibilityRole="button"
          accessibilityLabel={`${t('recipeEditor.addPhotos')}. ${t('recipeEditor.addPhotosHint', { max: MAX_RECIPE_PHOTOS })}`}
          accessibilityState={{ disabled: busy || capacityReached }}
          disabled={busy || capacityReached}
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
          {coverPhoto ? (
            <View testID={`${testID}-cover`}>
              <Image
                source={{ uri: coverPhoto.url }}
                style={styles.cover}
                accessibilityLabel={t('recipeEditor.isCover')}
              />
            </View>
          ) : null}

          <View
            style={styles.slots}
            onLayout={(e) => setRowWidth(e.nativeEvent.layout.width)}
            testID={`${testID}-slots`}
          >
            {photos.map((photo, index) => {
              const delOp = delByPhotoId.get(photo.id);
              return (
                <Pressable
                  key={photo.id}
                  onPress={() => setSelectedId(photo.id)}
                  accessibilityRole="button"
                  accessibilityState={{ selected: photo.id === selectedId }}
                  accessibilityLabel={
                    delOp != null
                      ? opLabel(delOp)
                      : t('recipeDetail.photoPosition', {
                          current: index + 1,
                          total: photos.length,
                        })
                  }
                  style={[
                    styles.slotBase,
                    {
                      width: slotWidth,
                      height: (slotWidth * 3) / 4,
                      marginLeft: index === 0 ? 0 : spacing.sm,
                      borderColor: photo.id === selectedId ? colors.primary : colors.border,
                    },
                  ]}
                  testID={`${testID}-item-${index}`}
                >
                  <Image source={{ uri: photo.url }} style={styles.slotImage} />
                  {delOp != null ? (
                    <View
                      style={[styles.overlay, { backgroundColor: colors.scrim }]}
                      accessibilityLiveRegion="polite"
                      testID={`${testID}-deleting-${photo.id}`}
                    >
                      {renderDelOpOverlayContent(delOp)}
                    </View>
                  ) : null}
                </Pressable>
              );
            })}
            {addOps.map((op) => renderAddOpTile(op))}
            {/* D5 — at capacity the add tile stays VISIBLE but disabled
                (with the accessible hint below): the limit is explicit,
                never a silent disappearance of the affordance. */}
            {capacityReached ? (
              <View
                accessibilityRole="button"
                accessibilityLabel={t('recipeEditor.addPhotos')}
                accessibilityState={{ disabled: true }}
                style={[
                  styles.slotBase,
                  styles.slotEmpty,
                  {
                    width: slotWidth,
                    height: (slotWidth * 3) / 4,
                    marginLeft: spacing.sm,
                    backgroundColor: colors.surfaceSecondary,
                    borderColor: colors.border,
                    opacity: 0.5,
                  },
                ]}
                testID={`${testID}-slot-disabled`}
              >
                <ImagePlus
                  size={iconSizes.md}
                  strokeWidth={iconStrokeWidth}
                  color={colors.textSecondary}
                />
              </View>
            ) : null}
            {Array.from({ length: emptyCount }).map((_, k) => {
              const index = occupied + k;
              return (
                <Pressable
                  key={`empty-${index}`}
                  onPress={openSource}
                  accessibilityRole="button"
                  accessibilityLabel={t('recipeEditor.addPhotos')}
                  accessibilityState={{ disabled: busy || capacityReached }}
                  disabled={busy || capacityReached}
                  style={[
                    styles.slotBase,
                    styles.slotEmpty,
                    {
                      width: slotWidth,
                      height: (slotWidth * 3) / 4,
                      marginLeft: spacing.sm,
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

          {selectedPhoto && selectedDelOp == null ? (
            <View style={styles.actionBar} testID={`${testID}-actions`}>
              <IconButton
                icon={Trash2}
                size="sm"
                tone="error"
                accessibilityLabel={t('recipeEditor.removePhoto')}
                disabled={busy}
                pressedStyle={{ backgroundColor: colors.surfaceSecondary }}
                onPress={() => onRemove(selectedPhoto.id)}
                testID={`${testID}-remove`}
              />
            </View>
          ) : null}
        </>
      )}

      {capacityReached && limitHint != null ? (
        <AppText
          variant="caption"
          color="textSecondary"
          accessibilityLiveRegion="polite"
          testID={`${testID}-limit-hint`}
          style={styles.limitHint}
        >
          {limitHint}
        </AppText>
      ) : null}

      <PhotoSourceDialog
        visible={sourceOpen}
        onGallery={() => choose(onPickGallery)}
        onCamera={() => choose(onCaptureCamera)}
        onCancel={() => setSourceOpen(false)}
        testID={`${testID}-source`}
      />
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
  slots: { flexDirection: 'row', marginTop: spacing.sm },
  slotBase: {
    borderRadius: radii.md,
    borderWidth: 2,
    overflow: 'hidden',
  },
  slotImage: { width: '100%', height: '100%' },
  slotEmpty: {
    alignItems: 'center',
    justifyContent: 'center',
  },
  overlay: {
    position: 'absolute',
    top: 0,
    left: 0,
    right: 0,
    bottom: 0,
    alignItems: 'center',
    justifyContent: 'center',
  },
  overlayAction: { padding: spacing.xs },
  overlayActionsRow: { flexDirection: 'row', alignItems: 'center' },
  actionBar: {
    flexDirection: 'row',
    justifyContent: 'center',
    gap: spacing.xs,
    marginTop: spacing.xs,
  },
  limitHint: { marginTop: spacing.xs },
});
