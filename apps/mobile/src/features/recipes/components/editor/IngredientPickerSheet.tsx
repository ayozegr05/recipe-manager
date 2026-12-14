import { useMemo, useState } from 'react';
import {
  FlatList,
  Image,
  Modal,
  Pressable,
  StyleSheet,
  useWindowDimensions,
  View,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { ArrowLeft, Carrot, Check, Plus, X } from 'lucide-react-native';
import { MEASUREMENT_UNITS, type MeasurementUnit } from '@recipe-manager/shared';
import { useI18n } from '@/i18n';
import { en } from '@/i18n/locales/en';
import { es } from '@/i18n/locales/es';
import { useTheme } from '@/design-system/theme/ThemeProvider';
import { iconSizes, iconStrokeWidth, radii, spacing, states } from '@/design-system/tokens';
import {
  AppText,
  Button,
  IconButton,
  KeyboardAvoidingLayout,
  KeyboardScrollView,
  SearchInput,
  Select,
  TextInput,
} from '@/design-system/components';
import type { RecipeIngredient } from '../../data/demo-recipes';
import { INGREDIENT_CATALOG, type IngredientId } from '../../data/ingredients';
import { INGREDIENT_IMAGES } from '../../data/ingredient-assets';
import { UNIT_LABEL_KEYS } from '../IngredientRow';
import { normalizeText } from '../../lib/filter';
import { parseQuantityInput } from '../../lib/quantity-input';
import { createId } from '../../lib/recipe-photos';
import type { MessageKey } from '@/i18n/locales/en';

export interface IngredientPickerSheetProps {
  visible: boolean;
  /** Existing entry → edit mode (prefilled, opens on the details state). */
  initial?: RecipeIngredient;
  onSubmit: (entry: RecipeIngredient) => void;
  onClose: () => void;
  testID?: string;
}

/** Side-by-side quantity/unit needs width and a non-enlarged font scale. */
const TWO_COLUMN_MIN_WIDTH = 360;
const TWO_COLUMN_MAX_FONT_SCALE = 1.3;

const capitalize = (s: string) => (s === '' ? s : s[0].toUpperCase() + s.slice(1));
/** Noun units are capitalized as standalone option names; symbols stay. */
const NOUN_UNITS = new Set(['unit', 'cup', 'pinch']);

/**
 * Bottom sheet to add or edit an ingredient, in two states:
 *  A) catalog — accent/case-insensitive EN+ES name/alias search with
 *     bundled photos or fallback, plus the custom-ingredient path.
 *  B) details — quantity, unit dropdown, an "to taste" checkbox that
 *     disables both, and a note for the chosen ingredient. Editing an
 *     existing entry opens state B.
 * Callers mount a fresh instance per opening (see IngredientsEditor) so
 * no state leaks between sessions. Validation is explicit — catalog XOR
 * custom, quantity+unit XOR toTaste. Custom entries never mutate the
 * catalog.
 */
export function IngredientPickerSheet({
  visible,
  initial,
  onSubmit,
  onClose,
  testID = 'ingredient-sheet',
}: IngredientPickerSheetProps) {
  const { t } = useI18n();
  const { colors } = useTheme();
  const { width, fontScale } = useWindowDimensions();
  const twoColumns = width >= TWO_COLUMN_MIN_WIDTH && fontScale <= TWO_COLUMN_MAX_FONT_SCALE;

  const [mode, setMode] = useState<'pick' | 'details'>(initial ? 'details' : 'pick');
  const [query, setQuery] = useState('');
  const [ingredientId, setIngredientId] = useState<IngredientId | null>(
    initial?.ingredientId ?? null,
  );
  const [customMode, setCustomMode] = useState(initial?.customName != null);
  const [customName, setCustomName] = useState(initial?.customName ?? '');
  const [quantityText, setQuantityText] = useState(
    initial?.quantity != null ? String(initial.quantity) : '',
  );
  const [unitChoice, setUnitChoice] = useState<MeasurementUnit | null>(initial?.unit ?? null);
  const [toTaste, setToTaste] = useState(initial?.toTaste ?? false);
  const [note, setNote] = useState(initial?.note ?? '');
  const [error, setError] = useState<MessageKey | null>(null);

  const unit = unitChoice;

  const results = useMemo(() => {
    const q = normalizeText(query);
    if (!q) return INGREDIENT_CATALOG;
    return INGREDIENT_CATALOG.filter((entry) => {
      const names = [en[entry.labelKey], es[entry.labelKey], ...entry.aliases];
      return names.some((name) => normalizeText(String(name)).includes(q));
    });
  }, [query]);

  const selectedCatalog = useMemo(
    () => INGREDIENT_CATALOG.find((e) => e.id === ingredientId),
    [ingredientId],
  );
  const selected = ingredientId != null || customName.trim() !== '';
  const canSubmit = selected && (toTaste || (quantityText.trim() !== '' && unit != null));

  const unitOptions = useMemo(
    () => [
      ...MEASUREMENT_UNITS.map((u) => ({
        value: u as string,
        // Countable pieces use the catalog noun (garlic → clove/cloves)
        // while the model keeps the canonical 'unit'. Noun labels are
        // capitalized so the field text matches the option; measurement
        // symbols (g, ml, cda.) keep their conventional casing.
        label: (() => {
          const raw =
            u === 'unit' && selectedCatalog?.pieceKey
              ? t(selectedCatalog.pieceKey, { count: 2 })
              : t(UNIT_LABEL_KEYS[u], { count: 2 });
          return NOUN_UNITS.has(u) ? capitalize(raw) : raw;
        })(),
      })),
    ],
    [selectedCatalog, t],
  );

  const pick = (id: IngredientId | null, custom: boolean) => {
    setIngredientId(id);
    setCustomMode(custom);
    setError(null);
    setMode('details');
  };

  const backToCatalog = () => {
    setError(null);
    setMode('pick');
  };

  const submit = () => {
    if (!selected) {
      setError('recipeEditor.errors.nameRequired');
      return;
    }
    let quantity: number | undefined;
    if (!toTaste) {
      quantity = parseQuantityInput(quantityText);
      if (quantity == null || unit == null) {
        setError('recipeEditor.errors.quantityInvalid');
        return;
      }
    }
    onSubmit({
      id: initial?.id ?? createId(),
      ingredientId: customMode || ingredientId == null ? undefined : ingredientId,
      customName: customMode || ingredientId == null ? customName.trim() : undefined,
      quantity: toTaste ? undefined : quantity,
      unit: toTaste ? undefined : (unit ?? undefined),
      toTaste: toTaste || undefined,
      note: note.trim() === '' ? undefined : note.trim(),
    });
    onClose();
  };

  const nameFor = (id: IngredientId) => t(`ingredients.${id}` as MessageKey);

  const thumb = (id: IngredientId, size: number) => {
    const image = INGREDIENT_IMAGES[id];
    return image ? (
      <Image
        source={image}
        style={[styles.thumb, { width: size, height: size }]}
        accessible={false}
      />
    ) : (
      <View
        accessible={false}
        style={[
          styles.thumb,
          { width: size, height: size, backgroundColor: colors.surfaceSecondary },
        ]}
      >
        <Carrot size={iconSizes.sm} strokeWidth={iconStrokeWidth} color={colors.textSecondary} />
      </View>
    );
  };

  const closeButton = (
    <IconButton
      icon={X}
      tone="textSecondary"
      accessibilityLabel={t('common.close')}
      onPress={onClose}
      testID={`${testID}-close`}
    />
  );

  return (
    <Modal
      visible={visible}
      transparent
      animationType="slide"
      statusBarTranslucent
      navigationBarTranslucent
      onRequestClose={onClose}
      testID={testID}
    >
      <View style={[styles.backdrop, { backgroundColor: colors.scrim }]}>
        <Pressable
          style={styles.backdropTap}
          onPress={onClose}
          accessibilityRole="button"
          accessibilityLabel={t('common.close')}
        />
        <KeyboardAvoidingLayout style={mode === 'pick' ? styles.wrapPick : styles.wrapDetails}>
          <SafeAreaView
            edges={['bottom']}
            accessibilityViewIsModal
            style={[styles.sheet, styles.sheetFill, { backgroundColor: colors.surface }]}
          >
            {mode === 'pick' ? (
              <View style={styles.fill} testID={`${testID}-state-pick`}>
                <View style={styles.header}>
                  <AppText variant="heading" accessibilityRole="header" style={styles.title}>
                    {t('recipeEditor.searchTitle')}
                  </AppText>
                  {closeButton}
                </View>
                <View style={styles.searchWrap}>
                  <SearchInput
                    value={query}
                    onChangeText={setQuery}
                    onClear={() => setQuery('')}
                    placeholder={t('recipeEditor.searchIngredient')}
                    testID={`${testID}-search`}
                  />
                </View>
                <FlatList
                  data={results}
                  keyExtractor={(item) => item.id}
                  style={styles.list}
                  contentContainerStyle={styles.listContent}
                  keyboardShouldPersistTaps="handled"
                  ListEmptyComponent={
                    <AppText variant="caption" color="textSecondary" style={styles.empty}>
                      {t('recipeEditor.noResults')}
                    </AppText>
                  }
                  renderItem={({ item }) => (
                    <Pressable
                      onPress={() => pick(item.id, false)}
                      accessibilityRole="button"
                      accessibilityLabel={nameFor(item.id)}
                      style={({ pressed }) => [
                        styles.resultRow,
                        pressed && { backgroundColor: colors.surfaceSecondary },
                      ]}
                      testID={`${testID}-option-${item.id}`}
                    >
                      {thumb(item.id, 40)}
                      <AppText variant="body" style={styles.flex1}>
                        {nameFor(item.id)}
                      </AppText>
                    </Pressable>
                  )}
                />
                <Pressable
                  onPress={() => pick(null, true)}
                  accessibilityRole="button"
                  accessibilityLabel={t('recipeEditor.customIngredient')}
                  style={({ pressed }) => [
                    styles.customRow,
                    {
                      borderColor: colors.primary,
                      backgroundColor: pressed ? colors.surfaceSecondary : colors.surface,
                    },
                  ]}
                  testID={`${testID}-custom`}
                >
                  <Plus size={iconSizes.md} strokeWidth={iconStrokeWidth} color={colors.primary} />
                  <AppText variant="label" color="primary" style={styles.flex1}>
                    {t('recipeEditor.customIngredient')}
                  </AppText>
                </Pressable>
              </View>
            ) : (
              <View style={styles.details} testID={`${testID}-state-details`}>
                <View style={styles.header}>
                  <IconButton
                    icon={ArrowLeft}
                    tone="textSecondary"
                    accessibilityLabel={t('recipeEditor.backToCatalog')}
                    onPress={backToCatalog}
                    testID={`${testID}-back`}
                  />
                  <AppText variant="heading" accessibilityRole="header" style={styles.title}>
                    {t(initial ? 'recipeEditor.editIngredient' : 'recipeEditor.addIngredient')}
                  </AppText>
                  {closeButton}
                </View>

                <KeyboardScrollView
                  viewportStyle={styles.scroll}
                  contentContainerStyle={styles.fields}
                  testID={`${testID}-fields`}
                >
                  {customMode ? (
                    <TextInput
                      label={t('recipeEditor.customName')}
                      required
                      emphasizeLabel
                      value={customName}
                      onChangeText={setCustomName}
                      testID={`${testID}-custom-name`}
                    />
                  ) : ingredientId != null ? (
                    <View style={styles.selectedRow} testID={`${testID}-selected`}>
                      {thumb(ingredientId, 56)}
                      <AppText variant="heading" style={styles.flex1}>
                        {nameFor(ingredientId)}
                      </AppText>
                    </View>
                  ) : null}

                  <View style={[styles.pair, twoColumns && styles.pairRow]}>
                    <View style={twoColumns ? styles.flex1 : undefined}>
                      <TextInput
                        label={t('recipeEditor.quantity')}
                        required={!toTaste}
                        emphasizeLabel
                        value={quantityText}
                        onChangeText={setQuantityText}
                        placeholder={t('recipeEditor.placeholder.quantity')}
                        keyboardType="default"
                        autoCapitalize="none"
                        autoCorrect={false}
                        editable={!toTaste}
                        testID={`${testID}-quantity`}
                      />
                    </View>
                    <View style={twoColumns ? styles.flex1 : undefined}>
                      <Select
                        label={t('recipeEditor.unit')}
                        required={!toTaste}
                        emphasizeLabel
                        disabled={toTaste}
                        value={toTaste ? undefined : (unitChoice ?? undefined)}
                        options={unitOptions}
                        onChange={(v) => {
                          setError(null);
                          setUnitChoice(v as MeasurementUnit);
                        }}
                        placeholder={t('recipeEditor.pickUnit')}
                        testID={`${testID}-unit`}
                      />
                    </View>
                  </View>

                  <Pressable
                    onPress={() => {
                      setError(null);
                      setToTaste((v) => !v);
                    }}
                    accessibilityRole="checkbox"
                    accessibilityState={{ checked: toTaste }}
                    accessibilityLabel={t('recipeEditor.toTaste')}
                    style={({ pressed }) => [
                      styles.checkRow,
                      pressed && { backgroundColor: colors.surfaceSecondary },
                    ]}
                    testID={`${testID}-toTaste`}
                  >
                    <View
                      style={[
                        styles.checkbox,
                        {
                          borderColor: toTaste ? colors.primary : colors.borderStrong,
                          backgroundColor: toTaste ? colors.primary : 'transparent',
                        },
                      ]}
                    >
                      {toTaste ? (
                        <Check
                          size={iconSizes.sm}
                          strokeWidth={iconStrokeWidth}
                          color={colors.onPrimary}
                        />
                      ) : null}
                    </View>
                    <View style={styles.flex1}>
                      <AppText variant="body">{t('recipeEditor.toTaste')}</AppText>
                      {toTaste ? (
                        <AppText
                          variant="caption"
                          color="textSecondary"
                          testID={`${testID}-toTaste-hint`}
                        >
                          {t('recipeEditor.toTasteHint')}
                        </AppText>
                      ) : null}
                    </View>
                  </Pressable>

                  <TextInput
                    label={t('recipeEditor.note')}
                    emphasizeLabel
                    value={note}
                    onChangeText={setNote}
                    placeholder={t('recipeEditor.placeholder.note')}
                    multiline
                    textAlignVertical="top"
                    style={styles.noteInput}
                    testID={`${testID}-note`}
                  />

                  {error ? (
                    <AppText variant="caption" color="error" testID={`${testID}-error`}>
                      {t(error, { min: 1, max: 12 })}
                    </AppText>
                  ) : null}
                </KeyboardScrollView>

                <Button
                  title={t(initial ? 'recipeEditor.save' : 'recipeEditor.addIngredient')}
                  disabled={!canSubmit}
                  onPress={submit}
                  style={styles.submit}
                  testID={`${testID}-submit`}
                />
              </View>
            )}
          </SafeAreaView>
        </KeyboardAvoidingLayout>
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  backdrop: { flex: 1, justifyContent: 'flex-end' },
  backdropTap: { flex: 1 },
  // Both states get a definite height — Yoga cannot be trusted to
  // measure a ScrollView intrinsically inside a hug-to-content sheet
  // (it collapsed the fields area to zero on device). Percentages keep
  // it independent of the device.
  wrapPick: { flex: 0, height: '88%' },
  wrapDetails: { flex: 0, height: '85%' },
  sheet: {
    borderTopLeftRadius: radii.xl,
    borderTopRightRadius: radii.xl,
    paddingHorizontal: spacing.lg,
    paddingTop: spacing.md,
    paddingBottom: spacing.lg,
    flexShrink: 1,
  },
  sheetFill: { flex: 1 },
  fill: { flex: 1 },
  flex1: { flex: 1 },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
    marginBottom: spacing.sm,
  },
  title: { flex: 1 },
  searchWrap: { marginBottom: spacing.md },
  list: { flex: 1 },
  listContent: { paddingVertical: spacing.xs },
  resultRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.md,
    paddingHorizontal: spacing.sm,
    paddingVertical: spacing.xs,
    borderRadius: radii.md,
    minHeight: states.minTouchTarget + spacing.sm,
  },
  customRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
    borderWidth: 1,
    borderRadius: radii.md,
    paddingHorizontal: spacing.md,
    marginTop: spacing.md,
    minHeight: states.minTouchTarget,
  },
  thumb: { borderRadius: radii.sm, alignItems: 'center', justifyContent: 'center' },
  empty: { paddingVertical: spacing.md },
  details: { flex: 1 },
  // Definite-height column: the scroll area fills whatever remains
  // between header and submit button.
  scroll: { flex: 1 },
  fields: { gap: spacing.lg, paddingVertical: spacing.xs },
  selectedRow: { flexDirection: 'row', alignItems: 'center', gap: spacing.md },
  pair: { gap: spacing.lg },
  pairRow: { flexDirection: 'row', alignItems: 'flex-start' },
  checkRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.md,
    minHeight: states.minTouchTarget,
    paddingHorizontal: spacing.xs,
    borderRadius: radii.md,
  },
  checkbox: {
    width: 24,
    height: 24,
    borderWidth: 2,
    borderRadius: radii.sm,
    alignItems: 'center',
    justifyContent: 'center',
  },
  noteInput: { minHeight: 96 },
  submit: { marginTop: spacing.lg },
});
