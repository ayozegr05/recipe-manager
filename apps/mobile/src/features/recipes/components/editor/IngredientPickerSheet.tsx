import { useMemo, useState } from 'react';
import {
  FlatList,
  Image,
  KeyboardAvoidingView,
  Modal,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  View,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { ArrowLeft, Carrot, X } from 'lucide-react-native';
import { MEASUREMENT_UNITS, type MeasurementUnit } from '@recipe-manager/shared';
import { useI18n } from '@/i18n';
import { en } from '@/i18n/locales/en';
import { es } from '@/i18n/locales/es';
import { useTheme } from '@/design-system/theme/ThemeProvider';
import { iconSizes, iconStrokeWidth, radii, spacing } from '@/design-system/tokens';
import {
  AppText,
  Button,
  Chip,
  IconButton,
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

/**
 * Bottom sheet to add or edit an ingredient, in two states:
 *  A) catalog — accent/case-insensitive EN+ES name/alias search with
 *     bundled photos or fallback, plus the custom-ingredient path.
 *  B) details — quantity, unit dropdown, to-taste and note for the
 *     chosen ingredient. Editing an existing entry opens state B.
 * Validation is explicit — catalog XOR custom, quantity+unit XOR
 * toTaste. Custom entries never mutate the catalog.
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
  const [unit, setUnit] = useState<MeasurementUnit | null>(initial?.unit ?? null);
  const [toTaste, setToTaste] = useState(initial?.toTaste === true);
  const [note, setNote] = useState(initial?.note ?? '');
  const [error, setError] = useState<MessageKey | null>(null);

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
    () =>
      MEASUREMENT_UNITS.map((u) => ({
        value: u,
        // Countable pieces use the catalog noun (garlic → clove/cloves)
        // while the model keeps the canonical 'unit'.
        label:
          u === 'unit' && selectedCatalog?.pieceKey
            ? t(selectedCatalog.pieceKey, { count: 2 })
            : t(UNIT_LABEL_KEYS[u], { count: 2 }),
      })),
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
      <Image source={image} style={[styles.thumb, { width: size, height: size }]} />
    ) : (
      <View
        style={[
          styles.thumb,
          { width: size, height: size, backgroundColor: colors.surfaceSecondary },
        ]}
      >
        <Carrot size={iconSizes.sm} strokeWidth={iconStrokeWidth} color={colors.textSecondary} />
      </View>
    );
  };

  return (
    <Modal
      visible={visible}
      transparent
      animationType="slide"
      onRequestClose={onClose}
      testID={testID}
    >
      <View style={styles.backdrop}>
        <Pressable style={styles.backdropTap} onPress={onClose} accessibilityRole="button" />
        <KeyboardAvoidingView
          behavior={Platform.OS === 'ios' ? 'padding' : undefined}
          style={styles.sheetWrap}
        >
          <SafeAreaView
            edges={['bottom']}
            style={[styles.sheet, { backgroundColor: colors.surface }]}
          >
            {mode === 'pick' ? (
              <View testID={`${testID}-state-pick`}>
                <View style={styles.titleRow}>
                  <AppText variant="heading" style={styles.title}>
                    {t('recipeEditor.searchTitle')}
                  </AppText>
                  <IconButton
                    icon={X}
                    tone="textSecondary"
                    accessibilityLabel={t('common.close')}
                    onPress={onClose}
                    testID={`${testID}-close`}
                  />
                </View>
                <SearchInput
                  value={query}
                  onChangeText={setQuery}
                  onClear={() => setQuery('')}
                  placeholder={t('recipeEditor.searchIngredient')}
                  testID={`${testID}-search`}
                />
                <FlatList
                  data={results}
                  keyExtractor={(item) => item.id}
                  style={styles.results}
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
                      style={styles.resultRow}
                      testID={`${testID}-option-${item.id}`}
                    >
                      {thumb(item.id, 36)}
                      <AppText variant="body" style={styles.resultName}>
                        {nameFor(item.id)}
                      </AppText>
                    </Pressable>
                  )}
                />
                <Pressable
                  onPress={() => pick(null, true)}
                  accessibilityRole="button"
                  accessibilityLabel={t('recipeEditor.customIngredient')}
                  style={[styles.customRow, { borderColor: colors.border }]}
                  testID={`${testID}-custom`}
                >
                  <View
                    style={[
                      styles.thumb,
                      { width: 36, height: 36, backgroundColor: colors.surfaceSecondary },
                    ]}
                  >
                    <Carrot
                      size={iconSizes.sm}
                      strokeWidth={iconStrokeWidth}
                      color={colors.textSecondary}
                    />
                  </View>
                  <AppText variant="body" style={styles.resultName}>
                    {t('recipeEditor.customIngredient')}
                  </AppText>
                </Pressable>
              </View>
            ) : (
              <View testID={`${testID}-state-details`}>
                <View style={styles.titleRow}>
                  <IconButton
                    icon={ArrowLeft}
                    tone="textSecondary"
                    accessibilityLabel={t('recipeEditor.backToCatalog')}
                    onPress={backToCatalog}
                    testID={`${testID}-back`}
                  />
                  <AppText variant="heading" style={styles.title}>
                    {t(initial ? 'recipeEditor.editIngredient' : 'recipeEditor.addIngredient')}
                  </AppText>
                </View>

                <ScrollView
                  style={styles.fields}
                  keyboardShouldPersistTaps="handled"
                  testID={`${testID}-fields`}
                >
                  {customMode ? (
                    <TextInput
                      label={t('recipeEditor.customName')}
                      value={customName}
                      onChangeText={setCustomName}
                      testID={`${testID}-custom-name`}
                    />
                  ) : ingredientId != null ? (
                    <View style={styles.selectedRow}>
                      {thumb(ingredientId, 40)}
                      <AppText variant="label" style={styles.resultName}>
                        {nameFor(ingredientId)}
                      </AppText>
                    </View>
                  ) : null}

                  {!toTaste ? (
                    <>
                      <TextInput
                        label={t('recipeEditor.quantity')}
                        value={quantityText}
                        onChangeText={setQuantityText}
                        keyboardType="decimal-pad"
                        testID={`${testID}-quantity`}
                      />
                      <Select
                        label={t('recipeEditor.unit')}
                        value={unit ?? undefined}
                        options={unitOptions}
                        onChange={(v) => setUnit(v as MeasurementUnit)}
                        placeholder={t('recipeEditor.pickUnit')}
                        testID={`${testID}-unit`}
                      />
                    </>
                  ) : null}
                  <Chip
                    label={t('recipeEditor.toTaste')}
                    selected={toTaste}
                    onPress={() => setToTaste(!toTaste)}
                    testID={`${testID}-toTaste`}
                  />
                  <TextInput
                    label={t('recipeEditor.note')}
                    value={note}
                    onChangeText={setNote}
                    testID={`${testID}-note`}
                  />

                  {error ? (
                    <AppText variant="caption" color="error" testID={`${testID}-error`}>
                      {t(error, { min: 1, max: 12 })}
                    </AppText>
                  ) : null}
                </ScrollView>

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
        </KeyboardAvoidingView>
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  backdrop: { flex: 1, backgroundColor: 'rgba(0,0,0,0.45)', justifyContent: 'flex-end' },
  backdropTap: { flex: 1 },
  sheetWrap: { maxHeight: '88%' },
  sheet: {
    borderTopLeftRadius: radii.xl,
    borderTopRightRadius: radii.xl,
    padding: spacing.lg,
    gap: spacing.sm,
  },
  titleRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginBottom: spacing.xs,
    gap: spacing.sm,
  },
  title: { flex: 1 },
  results: { maxHeight: 280 },
  resultRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
    padding: spacing.xs,
    borderRadius: radii.md,
    minHeight: 44,
  },
  customRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
    padding: spacing.xs,
    borderRadius: radii.md,
    borderTopWidth: 1,
    marginTop: spacing.xs,
    minHeight: 44,
  },
  resultName: { flex: 1 },
  thumb: {
    borderRadius: radii.sm,
    alignItems: 'center',
    justifyContent: 'center',
  },
  empty: { paddingVertical: spacing.md },
  fields: { flexGrow: 0, gap: spacing.sm },
  selectedRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
    paddingVertical: spacing.xs,
  },
  submit: { marginTop: spacing.sm },
});
