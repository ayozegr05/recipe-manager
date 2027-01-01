import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Alert, StyleSheet, View } from 'react-native';
import {
  Stack,
  router,
  useFocusEffect,
  useLocalSearchParams,
  useNavigation,
  usePreventRemove,
  type Href,
} from 'expo-router';
import { useI18n } from '@/i18n';
import { spacing } from '@/design-system/tokens';
import {
  AppText,
  Button,
  EmptyState,
  KeyboardAvoidingLayout,
  KeyboardScrollView,
  Screen,
} from '@/design-system/components';
import {
  LOCAL_RECIPE_ID_PREFIX,
  MAX_RECIPE_PHOTOS,
  isOwnedRecipe,
  isSyncedRecipe,
  type OwnedRecipe,
  type SyncedRecipe,
} from '@/features/recipes/data/local-recipe';
import { useCategories } from '@/features/categories/lib/CategoriesProvider';
import type { CategoryId } from '@/features/recipes/data/demo-recipes';
import { useRecipes } from '@/features/recipes/lib/RecipesProvider';
import { useRecipeDraft } from '@/features/recipes/lib/RecipeDraftProvider';
import {
  draftToRecipe,
  draftToSyncedRecipe,
  isDraftDirty,
  isDraftValid,
  sameMutableContent,
  validateDraft,
  type DraftErrors,
  type RecipeDraft,
} from '@/features/recipes/lib/recipe-draft';
import { LocalRecipeStoreError } from '@/features/recipes/lib/local-recipe-store';
import { RemoteRecipeStoreError } from '@/features/recipes/lib/remote-recipe-store';
import {
  capturePhotoFromCamera,
  createId,
  deletePhotoFile,
  persistPickedPhoto,
  pickPhotosFromGallery,
  releaseDraftPhoto,
} from '@/features/recipes/lib/recipe-photos';
import { StepIndicator } from '@/features/recipes/components/editor/StepIndicator';
import { SyncedPhotoStrip } from '@/features/recipes/components/editor/SyncedPhotoStrip';
import { GeneralInfoStep } from '@/features/recipes/components/editor/GeneralInfoStep';
import { IngredientsEditor } from '@/features/recipes/components/editor/IngredientsEditor';
import { StepsEditor } from '@/features/recipes/components/editor/StepsEditor';
import type { MessageKey } from '@/i18n/locales/en';

const STEP_KEYS = [
  'recipeEditor.step.general',
  'recipeEditor.step.ingredients',
  'recipeEditor.step.steps',
] as const;

/** Which step owns each validation error key — used to jump on failure. */
const STEP_ERROR_KEYS: (keyof DraftErrors)[][] = [
  ['title', 'category', 'difficulty', 'servings', 'prepMinutes', 'cookMinutes', 'photos'],
  ['ingredients'],
  ['steps'],
];

/**
 * Three-step recipe editor — creation and editing share the same form.
 * The draft lives in RecipeDraftProvider so step navigation and the
 * preview route never lose work; unsaved changes trigger a localized
 * confirmation (including Android back). Save is guarded against
 * double taps and keeps the draft intact on failure.
 */
export default function RecipeFormScreen() {
  const { t, locale } = useI18n();
  const { resolveCategory } = useCategories();
  // Invalid-on-edit (audit correction): a draft category the catalog
  // cannot resolve blocks saving exactly like a missing one — the
  // picker already renders it unselected, so persisting it would write
  // an invisible reference. Never mutated, never silently substituted:
  // the user chooses explicitly, or the lazy catalog refresh resolves
  // the id and unblocks the save.
  const { id } = useLocalSearchParams<{ id?: string }>();
  const {
    getRecipe,
    saveLocalRecipe,
    status,
    photoOps,
    addSyncedPhoto,
    removeSyncedPhoto,
    cancelPhotoOp,
    retryPhotoOp,
    discardPhotoOp,
    resumeHeldPhotoOps,
    discardHeldPhotoOps,
    resumePhotoOps,
    ownerKey,
    isOwnerSessionLive,
  } = useRecipes();
  const {
    draft,
    sourceRecipe,
    startNewDraft,
    startEditDraft,
    updateDraft,
    clearDraft,
    getDraftSession,
    rebaseSourceForEcho,
  } = useRecipeDraft();

  const [step, setStep] = useState(0);
  // Errors are always derived from the live draft, but only the keys the
  // user has "revealed" (by trying to advance/save) are shown — nothing
  // fires prematurely on entering a step, and corrections clear at once.
  const [revealed, setRevealed] = useState<ReadonlySet<keyof DraftErrors>>(new Set());
  const [saving, setSaving] = useState(false);
  const [saveFailed, setSaveFailed] = useState(false);
  // Set when the store refuses further writes after an uncertain
  // write — the only recovery is a reliable re-hydration (restart).
  const [saveBlocked, setSaveBlocked] = useState(false);
  // Set once a save commits — the actual navigation runs in the effect
  // below, on the commit where the draft is already gone. A POP issued
  // synchronously here would still be intercepted by usePreventRemove
  // (its condition captured a dirty draft). `backToDetail` is captured
  // at save time: clearDraft() also resets sourceRecipe, so the effect
  // cannot rely on reading it afterwards.
  const [savedTarget, setSavedTarget] = useState<{
    id: string;
    backToDetail: boolean;
  } | null>(null);
  // Diagnostic surface: the store error's own message (e.g. which
  // validation rule rejected the recipe) — shown under the localized
  // caption so a screenshot pinpoints the failure.
  const [saveErrorDetail, setSaveErrorDetail] = useState<string | null>(null);
  // E4D.53 — set when a save is rejected as stale; offers "guardar como
  // copia". Cleared on the next save attempt.
  const [copyOffered, setCopyOffered] = useState(false);
  const [photoNotice, setPhotoNotice] = useState<MessageKey | null>(null);
  const [photosBusy, setPhotosBusy] = useState(false);
  // The form initializes once per editing session — returning from the
  // preview must not reset the draft.
  const initializedFor = useRef<string | null>(null);
  // Synchronous re-entry guards — React state lags a frame, refs do not.
  const savingRef = useRef(false);
  const photoBusyRef = useRef(false);
  // Set once a save reports 'write-uncertain' — the persisted snapshot
  // may already reference this session's new photo files, so NO file
  // may be deleted by discard, removal, replacement or any draft
  // cleanup until a save is confirmed again (a subsequent failure can
  // never lift the protection — only a proven committed state can).
  const uncertainWriteRef = useRef(false);
  // Stable recipe id across save retries: an uncertain creation may
  // already exist under this id — a retry must reuse it, never mint a
  // fresh one.
  const pendingIdRef = useRef<string | null>(null);
  const draftRef = useRef(draft);
  draftRef.current = draft;
  // Synced records manage photos through immediate store ops (Phase
  // 4F.2, D1) — the strip below renders confirmed remote photos plus
  // live op overlays. The local-draft pipeline stays for guest/local
  // editing only; reorder/replace/cover remain out of scope on wire
  // (design §7), so the legacy readOnly guards are kept verbatim.
  const photosReadOnly = sourceRecipe != null && isSyncedRecipe(sourceRecipe);
  const syncedEditing = photosReadOnly && isSyncedRecipe(sourceRecipe) ? sourceRecipe : null;

  // The freshest confirmed record — advanced by the provider's photo-op
  // observer as echoes land. Falls back to the edit base so the strip
  // never blanks while the collection is mid-refresh.
  const liveCandidate = syncedEditing != null ? getRecipe(syncedEditing.id) : undefined;
  const liveSynced: SyncedRecipe | null =
    liveCandidate != null && isSyncedRecipe(liveCandidate) ? liveCandidate : syncedEditing;
  const recipeOps = useMemo(
    () => photoOps.filter((op) => op.recipeId === syncedEditing?.id),
    [photoOps, syncedEditing?.id],
  );

  // P1.3 — editor-base fusion when an echo moves the record's rev:
  //   echo text == base text → only our photos/rev moved → SILENT rebase
  //   (the user's typed text is never touched);
  //   echo text != base text → an EXTERNAL edit happened → conflict
  //   surface, rebase vetoed — never a silent overwrite of foreign work.
  const [echoConflict, setEchoConflict] = useState(false);
  const vetoedEchoRevRef = useRef<number | null>(null);
  // Session binding of the async picker round-trip: the gesture spans
  // several awaits (the picker itself, then one persistence per asset).
  // A logout/re-login in between must NEVER let the OLD session's
  // selection dispatch against the NEW owner's store — the capture is
  // re-validated after every await and before every dispatch.
  useEffect(() => {
    // `syncedEditing` IS the edit base — rebase replaces it wholesale,
    // so every comparison runs against the freshest confirmed base.
    if (syncedEditing == null || liveSynced == null) return;
    if (liveSynced.id !== syncedEditing.id) return;
    if (liveSynced.rev === syncedEditing.rev) return;
    if (vetoedEchoRevRef.current === liveSynced.rev) return;
    if (sameMutableContent(liveSynced, syncedEditing)) {
      rebaseSourceForEcho(liveSynced);
    } else {
      vetoedEchoRevRef.current = liveSynced.rev;
      setEchoConflict(true);
    }
  }, [syncedEditing, liveSynced, rebaseSourceForEcho]);

  // Hooks must ALL live before the `!draft` early return — the strip's
  // state is unconditional even though it only renders in synced mode.
  const syncedCapacityReached = useMemo(() => {
    if (syncedEditing == null || liveSynced == null) return false;
    const liveAdds = recipeOps.filter((op) => op.kind === 'photo-add').length;
    return liveSynced.photos.length + liveAdds >= MAX_RECIPE_PHOTOS;
  }, [syncedEditing, liveSynced, recipeOps]);
  const [syncedPhotoError, setSyncedPhotoError] = useState(false);
  // P2.4 — a discarded op whose bytes still landed server-side must
  // surface honestly (never hidden): the photo reappears in the record
  // and the user can remove it through the normal flow.
  const [landedRemoteNotice, setLandedRemoteNotice] = useState(false);

  useFocusEffect(
    useCallback(() => {
      // Wait for store hydration — editing before it would start a NEW
      // draft because getRecipe can't see local recipes yet.
      if (status === 'loading') return;
      const key = id ?? 'new';
      if (initializedFor.current === key && draft != null) return;
      initializedFor.current = key;
      const source = id ? getRecipe(id) : undefined;
      if (source && isOwnedRecipe(source)) {
        startEditDraft(source);
      } else {
        startNewDraft();
      }
    }, [id, draft, status, getRecipe, startEditDraft, startNewDraft]),
  );

  const navigation = useNavigation();
  const dirty = draft != null && isDraftDirty(draft, sourceRecipe ?? undefined);
  const savedRef = useRef(false);
  usePreventRemove(dirty && !savedRef.current, ({ data }) => {
    // Capture the session NOW — a stale alert's destructive press must
    // never drop a different (or already saved) editing session.
    const session = getDraftSession();
    Alert.alert(t('recipeEditor.discard.title'), t('recipeEditor.discard.body'), [
      { text: t('recipeEditor.discard.keep'), style: 'cancel' },
      {
        text: t('recipeEditor.discard.confirm'),
        style: 'destructive',
        onPress: () => {
          // A write or photo pipeline in flight owns the draft — the
          // discard is refused so a late resolution can't land on a
          // cleared (or foreign) editing session.
          if (savingRef.current || photoBusyRef.current) return;
          if (getDraftSession() !== session || savedRef.current) return;
          // After an uncertain write the new files may already be
          // referenced by the persisted snapshot — keep them; orphan
          // cleanup reaps unreferenced files on the next hydration.
          if (!uncertainWriteRef.current) {
            draftRef.current?.photos
              .filter((p) => p.isNew && p.fileName != null)
              .forEach((p) => deletePhotoFile(p.fileName!));
          }
          clearDraft();
          navigation.dispatch(data.action);
        },
      },
    ]);
  });

  // Leaving the screen after a committed save: edits pop back onto the
  // existing detail (it re-reads the updated record from the provider —
  // no stacked duplicate). Creation lands on the new detail stacked over
  // the collection tab — a single back press returns to the recipe book
  // instead of the Add screen the form was pushed from.
  useEffect(() => {
    if (savedTarget == null) return;
    if (savedTarget.backToDetail) {
      if (router.canGoBack()) {
        router.back();
      } else {
        router.replace(`/recipe/${savedTarget.id}` as Href);
      }
    } else {
      router.dismissAll();
      router.navigate('/');
      router.push(`/recipe/${savedTarget.id}` as Href);
    }
  }, [savedTarget]);

  if (!draft) {
    // A committed save clears the draft one commit before navigating —
    // render nothing rather than flashing the not-found state.
    if (savedTarget != null) return null;
    return (
      <Screen edges={['left', 'right', 'bottom']}>
        <EmptyState title={t('recipeDetail.notFound')} />
      </Screen>
    );
  }

  const isCategoryResolvable = (id: CategoryId) => resolveCategory(id).kind !== 'unknown';

  const live = validateDraft(draft, { isCategoryResolvable });
  const errors: DraftErrors = {};
  for (const key of revealed) {
    const value = live[key];
    if (value != null) (errors as Record<string, string>)[key] = value;
  }

  const err = (key: keyof DraftErrors) =>
    errors[key]
      ? t(`recipeEditor.errors.${errors[key]}` as MessageKey, { min: 1, max: MAX_RECIPE_PHOTOS })
      : undefined;

  const reveal = (keys: (keyof DraftErrors)[]) =>
    setRevealed((prev) => new Set([...prev, ...keys]));

  /**
   * While a write is in flight the draft is frozen — no mutations, no
   * step changes, no photo ops — so the snapshot being persisted can
   * never diverge from the editor's live state. React state alone lags
   * a frame, hence the synchronous ref checks in EVERY handler plus
   * disabled props on the controls.
   */
  const patchDraft = (patch: Partial<RecipeDraft>) => {
    if (savingRef.current) return false;
    updateDraft(patch);
    return true;
  };

  const goNext = () => {
    if (savingRef.current) return;
    // Trying to advance reveals only the current step's errors.
    reveal(STEP_ERROR_KEYS[step]);
    if (STEP_ERROR_KEYS[step].some((k) => live[k] != null)) return;
    setStep(step + 1);
  };

  const goBack = () => {
    if (savingRef.current) return;
    setStep(Math.max(0, step - 1));
  };

  const goPreview = () => {
    if (savingRef.current) return;
    router.push('/recipe/preview');
  };

  /**
   * Runs one photo pipeline at a time (synchronous guard) and folds its
   * outcome into the draft. `ingest` commits nothing on failure: files
   * written during a failed/partial batch are deleted, and a resolution
   * landing after the draft was discarded or replaced is dropped.
   */
  const ingest = async (
    outcome: Awaited<ReturnType<typeof pickPhotosFromGallery>>,
    session: number,
  ) => {
    if (outcome.kind === 'denied') {
      setPhotoNotice('recipeEditor.photoDenied');
      return;
    }
    if (outcome.kind === 'error') {
      setPhotoNotice('recipeEditor.photoError');
      return;
    }
    if (outcome.kind !== 'assets') return;
    // Files created by THIS attempt — removed wholesale if the batch
    // fails partway or the draft session moved on meanwhile.
    const created: string[] = [];
    try {
      const slots = MAX_RECIPE_PHOTOS - draft.photos.length;
      for (const asset of outcome.assets.slice(0, slots)) {
        created.push(await persistPickedPhoto(asset));
      }
      const current = draftRef.current;
      if (getDraftSession() !== session || current == null) {
        created.forEach(deletePhotoFile);
        return;
      }
      // Re-check room against the live draft — photos may have changed
      // while the pipeline ran (e.g. a removal).
      const room = MAX_RECIPE_PHOTOS - current.photos.length;
      const added = created.slice(0, room).map((fileName) => ({
        id: createId(),
        fileName,
        isNew: true,
      }));
      created.slice(room).forEach(deletePhotoFile);
      if (added.length > 0) {
        const photos = [...current.photos, ...added];
        updateDraft({ photos, coverPhotoId: current.coverPhotoId ?? photos[0]?.id ?? null });
      }
    } catch {
      created.forEach(deletePhotoFile);
      setPhotoNotice('recipeEditor.photoError');
    }
  };

  const runPhotoOp = (op: () => ReturnType<typeof pickPhotosFromGallery>) => {
    // one pipeline at a time, none during a write, none on remote photos
    if (photoBusyRef.current || savingRef.current || photosReadOnly) return;
    photoBusyRef.current = true;
    setPhotosBusy(true);
    setPhotoNotice(null);
    const session = getDraftSession();
    op()
      .then((outcome) => ingest(outcome, session))
      .catch(() => setPhotoNotice('recipeEditor.photoError'))
      .finally(() => {
        photoBusyRef.current = false;
        setPhotosBusy(false);
      });
  };

  const reorderPhotos = (from: number, to: number) => {
    if (savingRef.current || photoBusyRef.current || photosReadOnly) return;
    if (from === to || from < 0 || to < 0) return;
    if (from >= draft.photos.length || to >= draft.photos.length) return;
    const photos = [...draft.photos];
    const [item] = photos.splice(from, 1);
    photos.splice(to, 0, item);
    // Only the order changes — ids, files and the designated cover stay.
    updateDraft({ photos });
  };

  const movePhoto = (photoId: string, direction: -1 | 1) => {
    if (savingRef.current || photoBusyRef.current || photosReadOnly) return false;
    const index = draft.photos.findIndex((p) => p.id === photoId);
    const target = index + direction;
    if (index < 0 || target < 0 || target >= draft.photos.length) return false;
    const photos = [...draft.photos];
    const [item] = photos.splice(index, 1);
    photos.splice(target, 0, item);
    updateDraft({ photos });
    return true;
  };

  const replacePhoto = async (photoId: string) => {
    if (photoBusyRef.current || savingRef.current || photosReadOnly) return;
    photoBusyRef.current = true;
    setPhotosBusy(true);
    setPhotoNotice(null);
    const session = getDraftSession();
    try {
      const outcome = await pickPhotosFromGallery(1);
      if (outcome.kind === 'denied') {
        setPhotoNotice('recipeEditor.photoDenied');
        return;
      }
      if (outcome.kind === 'error') {
        setPhotoNotice('recipeEditor.photoError');
        return;
      }
      if (outcome.kind !== 'assets' || outcome.assets.length === 0) return;
      let fileName: string;
      try {
        fileName = await persistPickedPhoto(outcome.assets[0]!);
      } catch {
        // Old photo stays exactly where it was — nothing swapped.
        setPhotoNotice('recipeEditor.photoError');
        return;
      }
      const current = draftRef.current;
      if (getDraftSession() !== session || current == null) {
        // Stale resolution — the brand-new file is unreferenced.
        deletePhotoFile(fileName);
        return;
      }
      const photos = current.photos.map((p) => {
        if (p.id !== photoId) return p;
        // Same draft id — cover flag and position are preserved; the old
        // file is cleaned now when staged, or post-save when stored.
        // After an uncertain write the file may already be referenced
        // by the persisted snapshot — keep it whatever happens.
        if (p.isNew && p.fileName != null && !uncertainWriteRef.current) {
          deletePhotoFile(p.fileName);
        }
        return { ...p, fileName, isNew: true };
      });
      updateDraft({ photos });
    } finally {
      photoBusyRef.current = false;
      setPhotosBusy(false);
    }
  };

  const removePhoto = (photoId: string) => {
    // Blocked during a save AND while a photo pipeline owns the strip —
    // deleting a file a pending replace is about to reference would
    // leave a dangling entry (or leak the replacement).
    if (savingRef.current || photoBusyRef.current || photosReadOnly) return;
    const photo = draft.photos.find((p) => p.id === photoId);
    // New staged files are deleted now; files referenced by the stored
    // recipe are deleted only after a successful save. After an
    // uncertain write even staged files may already be referenced by
    // the persisted snapshot — they are kept until a confirmed state.
    if (photo?.isNew && photo.fileName != null && !uncertainWriteRef.current) {
      deletePhotoFile(photo.fileName);
    }
    const photos = draft.photos.filter((p) => p.id !== photoId);
    const coverPhotoId =
      draft.coverPhotoId === photoId ? (photos[0]?.id ?? null) : draft.coverPhotoId;
    updateDraft({ photos, coverPhotoId });
  };

  // ── Synced photo ops (Phase 4F.2, D1) — immediate, never tied to
  // Save. The draft is untouched: ops go straight to the store, their
  // overlays come from `photoOps`, and confirmed results arrive as
  // echoes through the provider observer (P1.3 fusion above). ──

  const ingestSynced = async (
    outcome: Awaited<ReturnType<typeof pickPhotosFromGallery>>,
    recipeId: string,
    sessionAtPick: string,
  ) => {
    const sessionLive = () => isOwnerSessionLive(sessionAtPick);
    if (outcome.kind === 'denied') {
      if (sessionLive()) setPhotoNotice('recipeEditor.photoDenied');
      return;
    }
    if (outcome.kind === 'error') {
      if (sessionLive()) setPhotoNotice('recipeEditor.photoError');
      return;
    }
    if (outcome.kind !== 'assets') return;
    // Re-validate right after the picker's await resolved — a session
    // change during picking voids the whole selection before any copy.
    if (!sessionLive()) return;
    // One op per asset — the store enforces capacity fail-closed in
    // dispatch position (D5), so a copy whose op is rejected stays on
    // disk as a retained orphan (NEVER auto-deleted, D3): the
    // user-initiated cleanup flow owns physical deletion.
    for (const asset of outcome.assets) {
      let fileName: string;
      try {
        fileName = await persistPickedPhoto(asset);
      } catch {
        if (sessionLive()) setPhotoNotice('recipeEditor.photoError');
        continue;
      }
      // Re-validate after the persistence await, immediately BEFORE the
      // dispatch — the copied bytes stay retained on disk either way.
      if (!sessionLive()) continue;
      addSyncedPhoto({ recipeId, photoId: createId(), fileName }).catch(() => {
        if (sessionLive()) setSyncedPhotoError(true);
      });
    }
  };

  const runSyncedPhotoPick = (op: () => ReturnType<typeof pickPhotosFromGallery>) => {
    if (syncedEditing == null || photoBusyRef.current) return;
    photoBusyRef.current = true;
    setPhotosBusy(true);
    setPhotoNotice(null);
    setSyncedPhotoError(false);
    const recipeId = syncedEditing.id;
    const sessionAtPick = ownerKey;
    op()
      .then((outcome) => ingestSynced(outcome, recipeId, sessionAtPick))
      .catch(() => {
        if (isOwnerSessionLive(sessionAtPick)) setPhotoNotice('recipeEditor.photoError');
      })
      .finally(() => {
        photoBusyRef.current = false;
        setPhotosBusy(false);
      });
  };

  // D3 — remote deletion NEVER touches the device copy; the dialog
  // copy says exactly that, in both locales.
  const confirmRemoveSyncedPhoto = (photoId: string) => {
    if (syncedEditing == null) return;
    const recipeId = syncedEditing.id;
    Alert.alert(
      t('recipeEditor.photoRemoveConfirmTitle'),
      t('recipeEditor.photoRemoveConfirmBody'),
      [
        { text: t('common.cancel'), style: 'cancel' },
        {
          text: t('recipeEditor.photoRemoveConfirmAction'),
          style: 'destructive',
          onPress: () => {
            removeSyncedPhoto({ recipeId, photoId }).catch(() => setSyncedPhotoError(true));
          },
        },
      ],
    );
  };

  const opAct = (fn: () => Promise<unknown>) => {
    fn().catch(() => setSyncedPhotoError(true));
  };

  const discardOpHonest = (recipeId: string, photoId: string) => {
    discardPhotoOp(recipeId, photoId)
      .then((result) => {
        if (result.remotePhotoPresent) setLandedRemoteNotice(true);
      })
      .catch(() => setSyncedPhotoError(true));
  };

  const onSave = async (copyAsNew = false) => {
    // Synchronous guards — a pending photo pipeline or an in-flight
    // write owns the draft; no second save may start.
    if (savingRef.current || photoBusyRef.current) return;
    const all = validateDraft(draft, { isCategoryResolvable });
    if (!isDraftValid(all)) {
      // A failed save reveals every step's errors and jumps to the first.
      reveal(STEP_ERROR_KEYS.flat());
      const firstBad = STEP_ERROR_KEYS.findIndex((keys) => keys.some((k) => all[k] != null));
      if (firstBad >= 0) setStep(firstBad);
      return;
    }
    savingRef.current = true;
    setSaving(true);
    setSaveFailed(false);
    setCopyOffered(false);
    try {
      const now = new Date().toISOString();
      // A synced source keeps its server id and the snapshot rev —
      // the store PATCHes (never a duplicate create) and a record
      // that moved mid-edit conflicts instead of overwriting.
      const recipe: OwnedRecipe = copyAsNew
        ? {
            ...draftToRecipe(draft),
            // "Guardar como copia" (E4D.53): a NEW `local-` id minted at
            // this act — never the migrated clientId, never the stale
            // record's id, never the edit-base revision. The save is a
            // clean CREATE; remote photo references of the source do not
            // carry (draftToRecipe folds local files only). The id rides
            // pendingIdRef like any create so an UNCERTAIN copy retried
            // through this same act reuses it — never a duplicate.
            id: (pendingIdRef.current ??= `${LOCAL_RECIPE_ID_PREFIX}${createId()}`),
            createdAt: now,
            updatedAt: now,
          }
        : sourceRecipe != null && isSyncedRecipe(sourceRecipe)
          ? { ...draftToSyncedRecipe(draft, sourceRecipe), updatedAt: now }
          : {
              ...draftToRecipe(draft, sourceRecipe ?? undefined),
              id:
                sourceRecipe?.id ??
                (pendingIdRef.current ??= `${LOCAL_RECIPE_ID_PREFIX}${createId()}`),
              createdAt: sourceRecipe?.createdAt ?? now,
              updatedAt: now,
            };
      const saved = await saveLocalRecipe(recipe);
      // Save committed — the provider already reaped files dropped
      // from the stored record against every confirmed recipe; staged
      // files this session ended up not using can leave too.
      const keep = new Set(
        recipe.photos
          .map((p) => ('fileName' in p ? p.fileName : undefined))
          .filter((f): f is string => f != null),
      );
      draft.photos.forEach((p) => {
        if (p.isNew && p.fileName != null && !keep.has(p.fileName)) deletePhotoFile(p.fileName);
      });
      savedRef.current = true;
      uncertainWriteRef.current = false;
      pendingIdRef.current = null;
      const backToDetail = sourceRecipe != null;
      // The draft lifetime ended with a confirmed commit — draft-level
      // photo protection lifts for every file of the session: files in
      // the record are protected by the reference itself, abandoned
      // ones became ordinary orphans above (retained, §7.2).
      draft.photos.forEach((p) => {
        if (p.fileName != null) releaseDraftPhoto(p.fileName);
      });
      clearDraft();
      // Navigate via the SAVED record — a remote save returns the
      // server id, which replaces the local draft id in the collection.
      setSavedTarget({ id: saved.id, backToDetail });
    } catch (error) {
      setSaveFailed(true); // draft untouched — the user can retry
      setSaveErrorDetail(error instanceof Error ? error.message : String(error));
      const reason =
        error instanceof LocalRecipeStoreError || error instanceof RemoteRecipeStoreError
          ? error.reason
          : null;
      if (reason === 'write-uncertain') {
        // The write's landing could not be proven: photo files of this
        // session might already be referenced by stored data. Once
        // armed, the protection survives every later failure — only a
        // confirmed save clears it.
        uncertainWriteRef.current = true;
      }
      // A STALE rejection — the record moved under the draft (synced
      // conflict, migration release, revision fence): the draft stays
      // exactly as-is and the designed recovery is the explicit copy
      // act (E4D.53), never a silent rebase or re-attach.
      if (reason === 'conflict' || reason === 'stale-revision' || reason === 'released') {
        setCopyOffered(true);
      }
      // A COPY attempt whose landing is uncertain: the copy may already
      // exist under the minted id. The offer must persist — a retry
      // through the normal save would re-attack the SOURCE record
      // (its id wins in the non-copy branch), defeating the recovery.
      // Only the copy act, reusing the minted id, is the safe retry.
      if (copyAsNew && reason === 'write-uncertain') {
        setCopyOffered(true);
      }
      if (reason === 'writes-blocked') {
        // The store refuses further writes until a reliable
        // re-hydration — tell the user to restart the app.
        setSaveBlocked(true);
      }
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  };

  const indicator = <StepIndicator current={step} stepKeys={STEP_KEYS} />;

  return (
    <Screen edges={['left', 'right', 'bottom']}>
      <Stack.Screen
        options={{ title: t(sourceRecipe ? 'recipeEditor.editTitle' : 'recipeEditor.title') }}
      />
      <KeyboardAvoidingLayout>
        {step === 0 ? (
          <KeyboardScrollView contentContainerStyle={styles.scrollContent}>
            <View style={styles.stack}>
              {indicator}
              <GeneralInfoStep
                draft={draft}
                errors={errors}
                onPatch={patchDraft}
                syncedStrip={
                  syncedEditing != null && liveSynced != null ? (
                    <View>
                      <SyncedPhotoStrip
                        photos={liveSynced.photos}
                        coverPhotoId={liveSynced.coverPhotoId ?? null}
                        ops={recipeOps}
                        capacityReached={syncedCapacityReached}
                        busy={photosBusy}
                        onPickGallery={() =>
                          runSyncedPhotoPick(() =>
                            // D5 — the picker limit counts in-flight adds
                            // too; the store re-validates fail-closed in
                            // dispatch position regardless.
                            pickPhotosFromGallery(
                              Math.max(
                                1,
                                MAX_RECIPE_PHOTOS -
                                  liveSynced.photos.length -
                                  recipeOps.filter((op) => op.kind === 'photo-add').length,
                              ),
                            ),
                          )
                        }
                        onCaptureCamera={() => runSyncedPhotoPick(capturePhotoFromCamera)}
                        onRemove={confirmRemoveSyncedPhoto}
                        onCancelOp={(photoId) =>
                          opAct(() => cancelPhotoOp(syncedEditing.id, photoId))
                        }
                        onRetryOp={(photoId) =>
                          // §4 — capture the revision the user was
                          // seeing AT THE GESTURE: the store validates
                          // it inside the queue, so a stale/replayed
                          // gesture can never mint a second extension.
                          opAct(() =>
                            retryPhotoOp(
                              syncedEditing.id,
                              photoId,
                              recipeOps.find((op) => op.photoId === photoId)?.revision,
                            ),
                          )
                        }
                        onDiscardOp={(photoId) => discardOpHonest(syncedEditing.id, photoId)}
                        limitHint={t('recipeEditor.photoLimitHint')}
                      />
                      {/* D1 — permanent non-undoability copy, synced editors
                          only: discarding TEXT never reverts photo ops. */}
                      <AppText
                        variant="caption"
                        color="textSecondary"
                        testID="synced-photos-immediate-hint"
                        style={styles.immediateHint}
                      >
                        {t('recipeEditor.photosImmediateHint')}
                      </AppText>
                      {photoNotice ? (
                        <AppText variant="caption" color="error" testID="synced-photos-notice">
                          {t(photoNotice)}
                        </AppText>
                      ) : null}
                      {syncedPhotoError ? (
                        <AppText variant="caption" color="error" testID="synced-photos-error">
                          {t('recipeEditor.photoError')}
                        </AppText>
                      ) : null}
                      {/* P2.4 — cancelled ops never auto-resume; the copy
                          says so explicitly (E4F.35), the tile actions
                          offer the explicit re-drive or discard. */}
                      {recipeOps.some((op) => op.cancelled) ? (
                        <AppText
                          variant="caption"
                          color="textSecondary"
                          accessibilityLiveRegion="polite"
                          testID="synced-photos-cancelled-note"
                        >
                          {t('recipeEditor.photoCancelled')}
                        </AppText>
                      ) : null}
                      {landedRemoteNotice ? (
                        <AppText
                          variant="caption"
                          color="textSecondary"
                          accessibilityLiveRegion="polite"
                          testID="synced-photos-landed-note"
                        >
                          {t('recipeEditor.photoLandedRemote')}
                        </AppText>
                      ) : null}
                    </View>
                  ) : undefined
                }
                photoHandlers={{
                  onPickGallery: () =>
                    runPhotoOp(() =>
                      pickPhotosFromGallery(MAX_RECIPE_PHOTOS - draft.photos.length),
                    ),
                  onCaptureCamera: () => runPhotoOp(capturePhotoFromCamera),
                  onSetCover: (photoId) => {
                    if (photosReadOnly) return;
                    patchDraft({ coverPhotoId: photoId });
                  },
                  onRemove: removePhoto,
                  onReplace: (photoId) => void replacePhoto(photoId),
                  onMove: movePhoto,
                  onReorder: reorderPhotos,
                  notice: photoNotice ? t(photoNotice) : undefined,
                  busy: photosBusy || saving,
                  readOnly: photosReadOnly,
                }}
              />
            </View>
          </KeyboardScrollView>
        ) : null}
        {step === 1 ? (
          <IngredientsEditor
            ingredients={draft.ingredients}
            onChange={(ingredients) => patchDraft({ ingredients })}
            locale={locale}
            error={err('ingredients')}
            header={indicator}
          />
        ) : null}
        {step === 2 ? (
          <StepsEditor
            steps={draft.steps}
            onChange={(steps) => patchDraft({ steps })}
            error={err('steps')}
            header={indicator}
          />
        ) : null}

        {/* Footer stays pinned above the system nav bar and the keyboard
            — navigation actions are never scrolled out of reach. */}
        <View style={styles.footer}>
          {syncedEditing != null &&
          recipeOps.some((op) => op.state === 'held' || op.state === 'recovery-pending') ? (
            <View style={styles.bannerRow}>
              {recipeOps.some((op) => op.state === 'held') ? (
                <View accessibilityLiveRegion="polite" testID="photo-chain-held-banner">
                  <AppText variant="caption" color="error">
                    {t('recipeEditor.photoChainHeld')}
                  </AppText>
                  <View style={styles.bannerActions}>
                    <Button
                      title={t('recipeEditor.photoChainHeldRetry')}
                      variant="secondary"
                      onPress={() => opAct(() => resumeHeldPhotoOps(syncedEditing.id))}
                      testID="photo-chain-held-retry"
                    />
                    <Button
                      title={t('recipeEditor.photoChainHeldDiscard')}
                      variant="ghost"
                      onPress={() => opAct(() => discardHeldPhotoOps(syncedEditing.id))}
                      testID="photo-chain-held-discard"
                    />
                  </View>
                </View>
              ) : null}
              {recipeOps.some((op) => op.state === 'recovery-pending') ? (
                <View accessibilityLiveRegion="polite" testID="photo-recovery-banner">
                  <AppText variant="caption" color="error">
                    {t('recipeEditor.photoRecovery')}
                  </AppText>
                  <AppText variant="caption" color="textSecondary">
                    {recipeOps.some(
                      (op) => op.state === 'recovery-pending' && op.retryOfferable !== false,
                    )
                      ? t('recipeEditor.photoRecoveryHint')
                      : t('recipeEditor.photoRecoveryCappedHint')}
                  </AppText>
                  {/* DEFECTO-2 audit: the resume action renders ONLY when at
                      least one recovery-pending op is actually resumable —
                      capped ops (8 committed signs) are skipped by the store,
                      so a blanket button would be an inert action. Mixed
                      batches still resume only the eligible ones. */}
                  {recipeOps.some(
                    (op) => op.state === 'recovery-pending' && op.retryOfferable !== false,
                  ) ? (
                    <View style={styles.bannerActions}>
                      <Button
                        title={t('recipeEditor.photoRecoveryResume')}
                        variant="secondary"
                        onPress={() => opAct(() => resumePhotoOps(syncedEditing.id))}
                        testID="photo-recovery-resume"
                      />
                    </View>
                  ) : null}
                </View>
              ) : null}
            </View>
          ) : null}
          {echoConflict ? (
            <View accessibilityLiveRegion="polite" testID="echo-conflict-banner">
              <AppText variant="caption" color="error">
                {t('recipeEditor.echoConflict')}
              </AppText>
            </View>
          ) : null}
          {saveBlocked ? (
            <AppText variant="caption" color="error" testID="form-save-blocked">
              {t('recipeEditor.saveBlocked')}
            </AppText>
          ) : saveFailed ? (
            <View style={styles.saveErrorRow}>
              <AppText variant="caption" color="error" testID="form-save-error">
                {copyOffered ? t('recipeEditor.saveConflict') : t('recipeEditor.saveError')}
                {saveErrorDetail ? ` — ${saveErrorDetail}` : ''}
              </AppText>
              {copyOffered ? (
                <View style={styles.copyRow}>
                  <AppText variant="caption" color="textSecondary">
                    {t('recipeEditor.saveConflictHint')}
                  </AppText>
                  <Button
                    title={t('recipeEditor.saveAsCopy')}
                    variant="secondary"
                    disabled={saving || photosBusy}
                    onPress={() => void onSave(true)}
                    testID="form-save-as-copy"
                  />
                </View>
              ) : null}
            </View>
          ) : null}
          <View style={styles.navRow}>
            {step > 0 ? (
              <Button
                title={t('recipeEditor.back')}
                variant="ghost"
                disabled={saving}
                onPress={goBack}
                testID="form-back"
              />
            ) : null}
            <View style={styles.navSpacer} />
            <Button
              title={t('recipeEditor.preview')}
              variant="secondary"
              disabled={saving}
              onPress={goPreview}
              testID="form-preview"
            />
            {step < STEP_KEYS.length - 1 ? (
              <Button
                title={t('recipeEditor.next')}
                disabled={saving}
                onPress={goNext}
                testID="form-next"
              />
            ) : (
              <Button
                title={saving ? t('recipeEditor.saving') : t('recipeEditor.save')}
                loading={saving}
                disabled={photosBusy}
                onPress={() => void onSave()}
                testID="form-save"
              />
            )}
          </View>
        </View>
      </KeyboardAvoidingLayout>
    </Screen>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  scrollContent: { flexGrow: 1 },
  stack: { gap: spacing.lg, paddingBottom: spacing.lg },
  footer: { paddingTop: spacing.sm },
  saveErrorRow: { gap: spacing.xs },
  copyRow: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm, flexWrap: 'wrap' },
  navRow: { flexDirection: 'row', gap: spacing.sm, alignItems: 'center', flexWrap: 'wrap' },
  navSpacer: { flex: 1 },
  immediateHint: { marginTop: spacing.xs },
  bannerRow: { gap: spacing.xs, paddingBottom: spacing.xs },
  bannerActions: { flexDirection: 'row', gap: spacing.sm, alignItems: 'center' },
});
