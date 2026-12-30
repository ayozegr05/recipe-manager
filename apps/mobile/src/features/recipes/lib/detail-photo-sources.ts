/**
 * 4F.3 (E4F.46) — detail-view photo sources for a synced recipe whose
 * derived photo-adds are still in flight: the create echo applies with
 * zero remote photos, and the local copies render in their final
 * positions until registration — never a visual hole, never a
 * duplicate (a confirmed photo always wins over the pending thumb of
 * the same photoId; cancelled ops contribute nothing).
 */
import type { ImageSourcePropType } from 'react-native';
import {
  isSyncedRecipe,
  recipePhotoSources,
  photoFileUri,
  type Recipe,
} from '../data/local-recipe';
import type { PendingPhotoOp } from './remote-recipe-store';

export function detailPhotoSources(
  recipe: Recipe,
  photoOps: readonly PendingPhotoOp[],
): ImageSourcePropType[] {
  const base = recipePhotoSources(recipe);
  if (!isSyncedRecipe(recipe)) return base;
  const confirmedIds = new Set(recipe.photos.map((p) => p.id));
  const pending = photoOps
    .filter(
      (op) =>
        op.recipeId === recipe.id &&
        op.kind === 'photo-add' &&
        op.fileName != null &&
        op.cancelled !== true &&
        !confirmedIds.has(op.photoId),
    )
    .sort((a, b) => a.markedAt - b.markedAt)
    .map((op) => ({ uri: photoFileUri(op.fileName!) }));
  return [...base, ...pending];
}
