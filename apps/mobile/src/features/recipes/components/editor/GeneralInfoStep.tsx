import { useEffect, type ReactNode } from 'react';
import { StyleSheet, View } from 'react-native';
import { RECIPE_DIFFICULTIES, type RecipeDifficulty } from '@recipe-manager/shared';
import { useI18n } from '@/i18n';
import { spacing } from '@/design-system/tokens';
import { AppText, Chip, FieldLabel, Select, TextInput } from '@/design-system/components';
import {
  CATEGORY_LABEL_KEYS,
  RECIPE_CATEGORIES,
  type CategoryId,
  type SeedCategoryId,
} from '../../data/demo-recipes';
import { useCategories } from '@/features/categories/lib/CategoriesProvider';
import { ServingSelector } from '../ServingSelector';
import type { DraftErrors, RecipeDraft } from '../../lib/recipe-draft';
import { clampServings, MIN_SERVINGS, MAX_SERVINGS } from '../../lib/quantity';
import { PhotoManager } from './PhotoManager';
import type { MessageKey } from '@/i18n/locales/en';

export interface GeneralInfoStepProps {
  draft: RecipeDraft;
  errors: DraftErrors;
  onPatch: (patch: Partial<RecipeDraft>) => void;
  photoHandlers: {
    onPickGallery: () => void;
    onCaptureCamera: () => void;
    onSetCover: (id: string) => void;
    onRemove: (id: string) => void;
    onReplace: (id: string) => void;
    onMove: (id: string, direction: -1 | 1) => boolean;
    onReorder: (from: number, to: number) => void;
    notice?: string;
    busy?: boolean;
    /** View-only strip — synced records keep server-managed photos. */
    readOnly?: boolean;
  };
  /**
   * Synced-recipe photo surface (Phase 4F.2) — when present it
   * REPLACES the local PhotoManager wholesale: synced editing has no
   * draft-level photo staging (ops are immediate, D1).
   */
  syncedStrip?: ReactNode;
  testID?: string;
}

function parseMinutes(raw: string): number | undefined {
  if (!/^\d+$/.test(raw.trim())) return undefined;
  const v = Number.parseInt(raw.trim(), 10);
  return Number.isFinite(v) && v > 0 ? v : undefined;
}

/**
 * Step 1 — general info: photos, name, description, category (dropdown),
 * servings (stepper), prep/cook minutes in two columns with an
 * auto-computed total row, and evenly distributed difficulty chips.
 * Inputs keep raw text; numeric validation happens on Next/save.
 */
export function GeneralInfoStep({
  draft,
  errors,
  onPatch,
  photoHandlers,
  syncedStrip,
  testID = 'step-general',
}: GeneralInfoStepProps) {
  const { t } = useI18n();
  const err = (key: keyof DraftErrors, params?: Record<string, string | number>) =>
    errors[key] ? t(`recipeEditor.errors.${errors[key]}` as MessageKey, params) : undefined;

  const prep = parseMinutes(draft.prepMinutes);
  const cook = parseMinutes(draft.cookMinutes);
  const total = (prep ?? 0) + (cook ?? 0);
  const servings = clampServings(Number(draft.servings) || MIN_SERVINGS);

  const categoryError = err('category');
  const difficultyError = err('difficulty');

  // Dynamic catalog options (Phase 5.1b): seeds + the owner's customs
  // in ONE list, customs visually distinguished by the accessory badge
  // (never by color or label-text tricks); selection writes the
  // stableId into the draft exactly as before.
  const { customs, resolveCategory, observeCategoryId } = useCategories();
  // Lazy staleness report (audit correction): a draft whose category the
  // catalog cannot resolve IS the design's staleness evidence — the
  // provider dedups and fires one refresh per id per owner generation,
  // so a merely-stale catalog self-heals while the editor is open and
  // the invalid-on-edit block lifts without any user re-selection.
  useEffect(() => {
    if (draft.categoryId != null && resolveCategory(draft.categoryId).kind === 'unknown') {
      observeCategoryId(draft.categoryId);
    }
  }, [draft.categoryId, resolveCategory, observeCategoryId]);
  const categoryOptions = [
    ...RECIPE_CATEGORIES.map((id: SeedCategoryId) => ({
      value: id as string,
      label: t(CATEGORY_LABEL_KEYS[id] as MessageKey),
    })),
    ...customs.map((custom) => ({
      value: custom.stableId,
      label: custom.name,
      accessoryLabel: t('categories.customBadge'),
    })),
  ];
  const categoryPickerValue =
    draft.categoryId != null && resolveCategory(draft.categoryId).kind !== 'unknown'
      ? draft.categoryId
      : undefined;

  return (
    <View style={styles.stack} testID={testID}>
      {syncedStrip ?? (
        <PhotoManager
          photos={draft.photos}
          coverPhotoId={draft.coverPhotoId}
          onPickGallery={photoHandlers.onPickGallery}
          onCaptureCamera={photoHandlers.onCaptureCamera}
          onSetCover={photoHandlers.onSetCover}
          onRemove={photoHandlers.onRemove}
          onReplace={photoHandlers.onReplace}
          onMove={photoHandlers.onMove}
          onReorder={photoHandlers.onReorder}
          notice={photoHandlers.notice}
          busy={photoHandlers.busy}
          readOnly={photoHandlers.readOnly}
          error={err('photos', { max: 3 })}
        />
      )}

      <TextInput
        label={t('recipeEditor.field.title')}
        required
        emphasizeLabel
        placeholder={t('recipeEditor.placeholder.title')}
        value={draft.title}
        onChangeText={(title) => onPatch({ title })}
        error={err('title')}
        testID={`${testID}-title`}
      />
      <TextInput
        label={t('recipeEditor.field.description')}
        emphasizeLabel
        placeholder={t('recipeEditor.placeholder.description')}
        value={draft.description}
        onChangeText={(description) => onPatch({ description })}
        multiline
        textAlignVertical="top"
        style={styles.multiline}
        testID={`${testID}-description`}
      />

      <Select
        label={t('recipeEditor.field.category')}
        required
        emphasizeLabel
        // Invalid-on-edit doctrine (design §3.4): a draft carrying an
        // id the catalog cannot resolve renders as UNSET — the
        // placeholder shows and the required-validation fires on save,
        // forcing an explicit choice rather than silently preserving
        // a reference the user cannot see. The recipe itself is never
        // blocked outside the editor.
        value={categoryPickerValue}
        options={categoryOptions}
        onChange={(categoryId) => onPatch({ categoryId: categoryId as CategoryId })}
        placeholder={t('recipeEditor.pickCategory')}
        error={categoryError}
        testID={`${testID}-category`}
      />

      <ServingSelector
        servings={servings}
        minServings={MIN_SERVINGS}
        maxServings={MAX_SERVINGS}
        onDecrement={() => onPatch({ servings: String(clampServings(servings - 1)) })}
        onIncrement={() => onPatch({ servings: String(clampServings(servings + 1)) })}
      />
      {errors.servings ? (
        <AppText variant="caption" color="error" testID={`${testID}-servings-error`}>
          {err('servings', { min: MIN_SERVINGS, max: MAX_SERVINGS })}
        </AppText>
      ) : null}

      <View style={styles.rowFields}>
        <View style={styles.fieldHalf}>
          <TextInput
            label={t('recipeEditor.field.prep')}
            required
            emphasizeLabel
            value={draft.prepMinutes}
            onChangeText={(prepMinutes) => onPatch({ prepMinutes })}
            keyboardType="number-pad"
            suffix={t('recipeEditor.minShort')}
            error={err('prepMinutes')}
            testID={`${testID}-prep`}
          />
        </View>
        <View style={styles.fieldHalf}>
          <TextInput
            label={t('recipeEditor.field.cook')}
            emphasizeLabel
            value={draft.cookMinutes}
            onChangeText={(cookMinutes) => onPatch({ cookMinutes })}
            keyboardType="number-pad"
            suffix={t('recipeEditor.minShort')}
            error={err('cookMinutes')}
            testID={`${testID}-cook`}
          />
        </View>
      </View>
      <View style={styles.group}>
        <FieldLabel label={t('recipeEditor.field.total')} emphasis />
        <AppText variant="body" testID={`${testID}-total`}>
          {total > 0 ? t('recipes.minutes', { count: total }) : '—'}
        </AppText>
      </View>

      <View style={styles.group}>
        <FieldLabel label={t('recipeEditor.field.difficulty')} required emphasis />
        <View style={styles.chips}>
          {RECIPE_DIFFICULTIES.map((d: RecipeDifficulty) => (
            <View key={d} style={styles.chipSlot}>
              <Chip
                label={t(`recipeDetail.difficulty.${d}` as MessageKey)}
                selected={draft.difficulty === d}
                onPress={() => onPatch({ difficulty: d })}
                style={styles.chipFill}
                testID={`${testID}-difficulty-${d}`}
              />
            </View>
          ))}
        </View>
        {errors.difficulty ? (
          <AppText variant="caption" color="error" testID={`${testID}-difficulty-error`}>
            {difficultyError}
          </AppText>
        ) : null}
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  stack: { gap: spacing.md },
  group: { gap: spacing.xs },
  multiline: { minHeight: 120 },
  chips: { flexDirection: 'row', gap: spacing.sm },
  chipSlot: { flex: 1 },
  chipFill: { width: '100%', alignItems: 'center', justifyContent: 'center' },
  rowFields: { flexDirection: 'row', gap: spacing.sm },
  fieldHalf: { flex: 1 },
});
