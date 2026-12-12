import { useCallback, useRef, useState } from 'react';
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
  isLocalRecipe,
  type LocalRecipe,
} from '@/features/recipes/data/local-recipe';
import { useRecipes } from '@/features/recipes/lib/RecipesProvider';
import { useRecipeDraft } from '@/features/recipes/lib/RecipeDraftProvider';
import {
  draftToRecipe,
  isDraftDirty,
  isDraftValid,
  validateDraft,
  type DraftErrors,
} from '@/features/recipes/lib/recipe-draft';
import {
  capturePhotoFromCamera,
  createId,
  deletePhotoFile,
  persistPickedPhoto,
  pickPhotosFromGallery,
} from '@/features/recipes/lib/recipe-photos';
import { StepIndicator } from '@/features/recipes/components/editor/StepIndicator';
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
  const { id } = useLocalSearchParams<{ id?: string }>();
  const { getRecipe, saveLocalRecipe, status } = useRecipes();
  const { draft, sourceRecipe, startNewDraft, startEditDraft, updateDraft, clearDraft } =
    useRecipeDraft();

  const [step, setStep] = useState(0);
  // Errors are always derived from the live draft, but only the keys the
  // user has "revealed" (by trying to advance/save) are shown — nothing
  // fires prematurely on entering a step, and corrections clear at once.
  const [revealed, setRevealed] = useState<ReadonlySet<keyof DraftErrors>>(new Set());
  const [saving, setSaving] = useState(false);
  const [saveFailed, setSaveFailed] = useState(false);
  const [photoNotice, setPhotoNotice] = useState<MessageKey | null>(null);
  const [photosBusy, setPhotosBusy] = useState(false);
  // The form initializes once per editing session — returning from the
  // preview must not reset the draft.
  const initializedFor = useRef<string | null>(null);

  useFocusEffect(
    useCallback(() => {
      // Wait for store hydration — editing before it would start a NEW
      // draft because getRecipe can't see local recipes yet.
      if (status === 'loading') return;
      const key = id ?? 'new';
      if (initializedFor.current === key && draft != null) return;
      initializedFor.current = key;
      const source = id ? getRecipe(id) : undefined;
      if (source && isLocalRecipe(source)) {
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
    Alert.alert(t('recipeEditor.discard.title'), t('recipeEditor.discard.body'), [
      { text: t('recipeEditor.discard.keep'), style: 'cancel' },
      {
        text: t('recipeEditor.discard.confirm'),
        style: 'destructive',
        onPress: () => {
          // Cancel cleans only NEW photo files never referenced elsewhere.
          draft?.photos.filter((p) => p.isNew).forEach((p) => deletePhotoFile(p.fileName));
          clearDraft();
          navigation.dispatch(data.action);
        },
      },
    ]);
  });

  if (!draft) {
    return (
      <Screen edges={['left', 'right', 'bottom']}>
        <EmptyState title={t('recipeDetail.notFound')} />
      </Screen>
    );
  }

  const live = validateDraft(draft);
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

  const goNext = () => {
    // Trying to advance reveals only the current step's errors.
    reveal(STEP_ERROR_KEYS[step]);
    if (STEP_ERROR_KEYS[step].some((k) => live[k] != null)) return;
    setStep(step + 1);
  };

  const goBack = () => setStep(Math.max(0, step - 1));

  const ingest = async (outcome: Awaited<ReturnType<typeof pickPhotosFromGallery>>) => {
    if (outcome.kind === 'denied') {
      setPhotoNotice('recipeEditor.photoDenied');
      return;
    }
    if (outcome.kind !== 'assets') return;
    setPhotosBusy(true);
    setPhotoNotice(null);
    try {
      const slots = MAX_RECIPE_PHOTOS - draft.photos.length;
      const added = [];
      for (const asset of outcome.assets.slice(0, slots)) {
        const fileName = await persistPickedPhoto(asset);
        added.push({ id: createId(), fileName, isNew: true });
      }
      if (added.length > 0) {
        const photos = [...draft.photos, ...added];
        updateDraft({ photos, coverPhotoId: draft.coverPhotoId ?? photos[0]?.id ?? null });
      }
    } finally {
      setPhotosBusy(false);
    }
  };

  const reorderPhotos = (from: number, to: number) => {
    if (from === to || from < 0 || to < 0) return;
    if (from >= draft.photos.length || to >= draft.photos.length) return;
    const photos = [...draft.photos];
    const [item] = photos.splice(from, 1);
    photos.splice(to, 0, item);
    // Only the order changes — ids, files and the designated cover stay.
    updateDraft({ photos });
  };

  const movePhoto = (photoId: string, direction: -1 | 1) => {
    const index = draft.photos.findIndex((p) => p.id === photoId);
    const target = index + direction;
    if (index < 0 || target < 0 || target >= draft.photos.length) return;
    const photos = [...draft.photos];
    const [item] = photos.splice(index, 1);
    photos.splice(target, 0, item);
    updateDraft({ photos });
  };

  const replacePhoto = async (photoId: string) => {
    const outcome = await pickPhotosFromGallery(1);
    if (outcome.kind === 'denied') {
      setPhotoNotice('recipeEditor.photoDenied');
      return;
    }
    if (outcome.kind !== 'assets' || outcome.assets.length === 0) return;
    setPhotosBusy(true);
    setPhotoNotice(null);
    try {
      const fileName = await persistPickedPhoto(outcome.assets[0]!);
      const photos = draft.photos.map((p) => {
        if (p.id !== photoId) return p;
        // Same draft id — cover flag and position are preserved; the old
        // file is cleaned now when staged, or post-save when stored.
        if (p.isNew) deletePhotoFile(p.fileName);
        return { ...p, fileName, isNew: true };
      });
      updateDraft({ photos });
    } finally {
      setPhotosBusy(false);
    }
  };

  const removePhoto = (photoId: string) => {
    const photo = draft.photos.find((p) => p.id === photoId);
    // New staged files are deleted now; files referenced by the stored
    // recipe are deleted only after a successful save.
    if (photo?.isNew) deletePhotoFile(photo.fileName);
    const photos = draft.photos.filter((p) => p.id !== photoId);
    const coverPhotoId =
      draft.coverPhotoId === photoId ? (photos[0]?.id ?? null) : draft.coverPhotoId;
    updateDraft({ photos, coverPhotoId });
  };

  const onSave = async () => {
    if (saving) return; // duplicate-tap guard
    const all = validateDraft(draft);
    if (!isDraftValid(all)) {
      // A failed save reveals every step's errors and jumps to the first.
      reveal(STEP_ERROR_KEYS.flat());
      const firstBad = STEP_ERROR_KEYS.findIndex((keys) => keys.some((k) => all[k] != null));
      if (firstBad >= 0) setStep(firstBad);
      return;
    }
    setSaving(true);
    setSaveFailed(false);
    try {
      const now = new Date().toISOString();
      const body = draftToRecipe(draft, sourceRecipe ?? undefined);
      const recipe: LocalRecipe = {
        ...body,
        id: sourceRecipe?.id ?? `${LOCAL_RECIPE_ID_PREFIX}${createId()}`,
        createdAt: sourceRecipe?.createdAt ?? now,
        updatedAt: now,
      };
      await saveLocalRecipe(recipe);
      // Save committed — safe to drop files the recipe no longer uses.
      const keep = new Set(recipe.photos.map((p) => p.fileName));
      sourceRecipe?.photos.forEach((p) => {
        if (!keep.has(p.fileName)) deletePhotoFile(p.fileName);
      });
      draft.photos.forEach((p) => {
        if (p.isNew && !keep.has(p.fileName)) deletePhotoFile(p.fileName);
      });
      savedRef.current = true;
      clearDraft();
      router.replace(`/recipe/${recipe.id}` as Href);
    } catch {
      setSaveFailed(true); // draft untouched — the user can retry
    } finally {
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
                onPatch={updateDraft}
                photoHandlers={{
                  onPickGallery: () =>
                    void pickPhotosFromGallery(MAX_RECIPE_PHOTOS - draft.photos.length).then(
                      ingest,
                    ),
                  onCaptureCamera: () => void capturePhotoFromCamera().then(ingest),
                  onSetCover: (photoId) => updateDraft({ coverPhotoId: photoId }),
                  onRemove: removePhoto,
                  onReplace: (photoId) => void replacePhoto(photoId),
                  onMove: movePhoto,
                  onReorder: reorderPhotos,
                  notice: photoNotice ? t(photoNotice) : undefined,
                  busy: photosBusy,
                }}
              />
            </View>
          </KeyboardScrollView>
        ) : null}
        {step === 1 ? (
          <IngredientsEditor
            ingredients={draft.ingredients}
            onChange={(ingredients) => updateDraft({ ingredients })}
            locale={locale}
            error={err('ingredients')}
            header={indicator}
          />
        ) : null}
        {step === 2 ? (
          <StepsEditor
            steps={draft.steps}
            onChange={(steps) => updateDraft({ steps })}
            error={err('steps')}
            header={indicator}
          />
        ) : null}

        {/* Footer stays pinned above the system nav bar and the keyboard
            — navigation actions are never scrolled out of reach. */}
        <View style={styles.footer}>
          {saveFailed ? (
            <AppText variant="caption" color="error" testID="form-save-error">
              {t('recipeEditor.saveError')}
            </AppText>
          ) : null}
          <View style={styles.navRow}>
            {step > 0 ? (
              <Button
                title={t('recipeEditor.back')}
                variant="ghost"
                onPress={goBack}
                testID="form-back"
              />
            ) : null}
            <View style={styles.navSpacer} />
            <Button
              title={t('recipeEditor.preview')}
              variant="secondary"
              onPress={() => router.push('/recipe/preview')}
              testID="form-preview"
            />
            {step < STEP_KEYS.length - 1 ? (
              <Button title={t('recipeEditor.next')} onPress={goNext} testID="form-next" />
            ) : (
              <Button
                title={saving ? t('recipeEditor.saving') : t('recipeEditor.save')}
                loading={saving}
                onPress={onSave}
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
  navRow: { flexDirection: 'row', gap: spacing.sm, alignItems: 'center' },
  navSpacer: { flex: 1 },
});
