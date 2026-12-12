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
import { Carrot } from 'lucide-react-native';
import { MEASUREMENT_UNITS, type MeasurementUnit } from '@recipe-manager/shared';
import { useI18n } from '@/i18n';
import { en } from '@/i18n/locales/en';
import { es } from '@/i18n/locales/es';
import { useTheme } from '@/design-system/theme/ThemeProvider';
import { iconSizes, iconStrokeWidth, radii, spacing } from '@/design-system/tokens';
import { AppText, Button, Chip, SearchInput, TextInput } from '@/design-system/components';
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
  /** Existing entry → edit mode (prefilled). */
  initial?: RecipeIngredient;
  onSubmit: (entry: RecipeIngredient) => void;
  onClose: () => void;
  testID?: string;
}

/**
 * Bottom sheet to add or edit an ingredient: accent/case-insensitive
 * catalog search over EN+ES names and aliases (with bundled photo or
 * fallback), a custom-name path that never mutates the catalog, then
 * quantity/unit/to-taste/note fields. Validation is explicit —
 * catalog XOR custom, quantity+unit XOR toTaste.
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

  const selected = ingredientId != null || customName.trim() !== '';
  const canSubmit = selected && (toTaste || (quantityText.trim() !== '' && unit != null));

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
          <View style={[styles.sheet, { backgroundColor: colors.surface }]}>
            <AppText variant="heading" style={styles.title}>
              {t(initial ? 'recipeEditor.editIngredient' : 'recipeEditor.addIngredient')}
            </AppText>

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
              renderItem={({ item }) => {
                const image = INGREDIENT_IMAGES[item.id];
                const active = ingredientId === item.id && !customMode;
                return (
                  <Pressable
                    onPress={() => {
                      setIngredientId(item.id);
                      setCustomMode(false);
                    }}
                    accessibilityRole="button"
                    accessibilityState={{ selected: active }}
                    accessibilityLabel={nameFor(item.id)}
                    style={[
                      styles.resultRow,
                      active && { borderColor: colors.primary, borderWidth: 1.5 },
                    ]}
                    testID={`${testID}-option-${item.id}`}
                  >
                    {image ? (
                      <Image source={image} style={styles.thumb} />
                    ) : (
                      <View style={[styles.thumb, { backgroundColor: colors.surfaceSecondary }]}>
                        <Carrot
                          size={iconSizes.sm}
                          strokeWidth={iconStrokeWidth}
                          color={colors.textSecondary}
                        />
                      </View>
                    )}
                    <AppText variant="body" style={styles.resultName}>
                      {nameFor(item.id)}
                    </AppText>
                  </Pressable>
                );
              }}
            />

            <Chip
              label={t('recipeEditor.customIngredient')}
              selected={customMode}
              onPress={() => {
                setCustomMode(!customMode);
                if (!customMode) setIngredientId(null);
              }}
              testID={`${testID}-custom`}
            />

            <ScrollView style={styles.fields} keyboardShouldPersistTaps="handled">
              {customMode ? (
                <TextInput
                  label={t('recipeEditor.customName')}
                  value={customName}
                  onChangeText={setCustomName}
                  testID={`${testID}-custom-name`}
                />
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
                  <View style={styles.units}>
                    {MEASUREMENT_UNITS.map((u) => (
                      <Chip
                        key={u}
                        label={t(UNIT_LABEL_KEYS[u], { count: 2 })}
                        selected={unit === u}
                        onPress={() => setUnit(u)}
                        testID={`${testID}-unit-${u}`}
                      />
                    ))}
                  </View>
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

              <Button
                title={t(initial ? 'recipeEditor.save' : 'recipeEditor.addIngredient')}
                disabled={!canSubmit}
                onPress={submit}
                testID={`${testID}-submit`}
              />
            </ScrollView>
          </View>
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
  title: { marginBottom: spacing.xs },
  results: { maxHeight: 220 },
  resultRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
    padding: spacing.xs,
    borderRadius: radii.md,
    borderColor: 'transparent',
    minHeight: 44,
  },
  resultName: { flex: 1 },
  thumb: {
    width: 36,
    height: 36,
    borderRadius: radii.sm,
    alignItems: 'center',
    justifyContent: 'center',
  },
  empty: { paddingVertical: spacing.md },
  units: { flexDirection: 'row', flexWrap: 'wrap', gap: spacing.xs, marginBottom: spacing.sm },
  fields: { marginTop: spacing.sm },
});
