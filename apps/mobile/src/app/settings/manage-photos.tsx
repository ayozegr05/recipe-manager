import { ManagePhotosScreen } from '@/features/settings/ManagePhotosScreen';

/**
 * /settings/manage-photos — pushed screen (Phase 4D.8). The only
 * physical photo-deletion surface in the app: user-initiated, fully
 * verified per file, retention-first.
 */
export default function ManagePhotosRoute() {
  return <ManagePhotosScreen />;
}
