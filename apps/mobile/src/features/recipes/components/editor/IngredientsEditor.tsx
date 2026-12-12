import { useState } from 'react';
import { Image, Pressable, StyleSheet, View } from 'react-native';
import { ArrowDown, ArrowUp, Carrot, Pencil, Trash2 } from 'lucide-react-native';
import { useI18n } from '@/i18n';
import { useTheme } from '@/design-system/theme/ThemeProvider';
import { iconSizes, iconStrokeWidth, radii, spacing } from '@/design-system/tokens';
import { AppText, Button, IconButton } from '@/design-system/components';
import type { RecipeIngredient } from '../../data/demo-recipes';
import { INGREDIENT_IMAGES } from '../../data/ingredient-assets';
import { getCatalogIngredient } from '../../data/ingredients';
import { formatQuantity } from '../../lib/quantity';
import { IngredientPickerSheet } from './IngredientPickerSheet';
import { UNIT_LABEL_KEYS } from '../IngredientRow';
import type { MessageKey } from '@/i18n/locales/en';

export interface IngredientsEditorProps {
  ingredients: RecipeIngredient[];
  onChange: (ingredients: RecipeIngredient[]) => void;
  locale: string;
  error?: string;
  testID?: string;
}

function moveItem<T>(list: readonly T[], from: number, to: number): T[] {
  const next = [...list];
  const [item] = next.splice(from, 1);
  next.splice(to, 0, item);
  return next;
}

/**
 * Step 2 editor — ordered, editable ingredient list. Rows show the
 * catalog photo/fallback, resolved name, base quantity + unit and prep
 * note (same presentation logic as the detail checklist). Tap opens
 * the sheet in edit mode; arrows reorder; trash deletes.
 */
export function IngredientsEditor({
  ingredients,
  onChange,
  locale,
  error,
  testID = 'ingredients-editor',
}: IngredientsEditorProps) {
  const { t } = useI18n();
  const { colors } = useTheme();
  const [sheetOpen, setSheetOpen] = useState(false);
  const [editing, setEditing] = useState<RecipeIngredient | undefined>();
  // Each opening mounts a fresh sheet (new key) so search, selection,
  // quantity, unit, note and errors from a previous session never leak.
  const [sheetSession, setSheetSession] = useState(0);

  const nameFor = (entry: RecipeIngredient): string => {
    if (entry.customName) return entry.customName;
    if (entry.ingredientId) return t(`ingredients.${entry.ingredientId}` as MessageKey);
    return '';
  };

  const quantityFor = (entry: RecipeIngredient): string | undefined => {
    if (entry.toTaste) return t('units.toTaste');
    if (entry.quantity == null || !entry.unit) return undefined;
    const q = formatQuantity(entry.quantity, locale, entry.unit);
    const catalog = entry.ingredientId ? getCatalogIngredient(entry.ingredientId) : undefined;
    if (entry.unit === 'unit' && catalog?.pieceKey) {
      return `${q} ${t(catalog.pieceKey, { count: entry.quantity > 1 ? 2 : 1 })}`;
    }
    return `${q} ${t(UNIT_LABEL_KEYS[entry.unit], { count: entry.quantity > 1 ? 2 : 1 })}`;
  };

  const openAdd = () => {
    setEditing(undefined);
    setSheetSession((n) => n + 1);
    setSheetOpen(true);
  };
  const openEdit = (entry: RecipeIngredient) => {
    setEditing(entry);
    setSheetSession((n) => n + 1);
    setSheetOpen(true);
  };
  const submit = (entry: RecipeIngredient) => {
    const exists = ingredients.some((i) => i.id === entry.id);
    onChange(
      exists ? ingredients.map((i) => (i.id === entry.id ? entry : i)) : [...ingredients, entry],
    );
  };
  const remove = (id: string) => onChange(ingredients.filter((i) => i.id !== id));
  const move = (id: string, direction: -1 | 1) => {
    const index = ingredients.findIndex((i) => i.id === id);
    const target = index + direction;
    if (index < 0 || target < 0 || target >= ingredients.length) return;
    onChange(moveItem(ingredients, index, target));
  };

  return (
    <View testID={testID}>
      {ingredients.map((entry, index) => {
        const image = entry.ingredientId ? INGREDIENT_IMAGES[entry.ingredientId] : undefined;
        const quantity = quantityFor(entry);
        return (
          <View
            key={entry.id}
            style={[styles.row, { borderColor: colors.border, backgroundColor: colors.surface }]}
            testID={`${testID}-row-${index}`}
          >
            {image ? (
              <Image source={image} style={styles.thumb} testID={`${testID}-img-${index}`} />
            ) : (
              <View style={[styles.thumb, { backgroundColor: colors.surfaceSecondary }]}>
                <Carrot
                  size={iconSizes.sm}
                  strokeWidth={iconStrokeWidth}
                  color={colors.textSecondary}
                />
              </View>
            )}
            <Pressable
              onPress={() => openEdit(entry)}
              accessibilityRole="button"
              accessibilityLabel={`${t('recipeEditor.editIngredient')}: ${nameFor(entry)}`}
              style={styles.body}
              testID={`${testID}-edit-${index}`}
            >
              <AppText variant="body" numberOfLines={1}>
                {nameFor(entry)}
              </AppText>
              {quantity ? (
                <AppText variant="caption" color="textSecondary" numberOfLines={1}>
                  {quantity}
                </AppText>
              ) : null}
              {entry.note ? (
                <AppText variant="caption" color="textSecondary" numberOfLines={1}>
                  {entry.note}
                </AppText>
              ) : null}
            </Pressable>
            <View style={styles.actions}>
              <IconButton
                icon={Pencil}
                size="sm"
                tone="textSecondary"
                accessibilityLabel={t('recipeEditor.editIngredient')}
                onPress={() => openEdit(entry)}
                testID={`${testID}-pencil-${index}`}
              />
              <IconButton
                icon={ArrowUp}
                size="sm"
                tone="textSecondary"
                accessibilityLabel={t('recipeEditor.moveUp')}
                disabled={index === 0}
                onPress={() => move(entry.id, -1)}
                testID={`${testID}-up-${index}`}
              />
              <IconButton
                icon={ArrowDown}
                size="sm"
                tone="textSecondary"
                accessibilityLabel={t('recipeEditor.moveDown')}
                disabled={index === ingredients.length - 1}
                onPress={() => move(entry.id, 1)}
                testID={`${testID}-down-${index}`}
              />
              <IconButton
                icon={Trash2}
                size="sm"
                tone="error"
                accessibilityLabel={t('recipeEditor.removeIngredient')}
                onPress={() => remove(entry.id)}
                testID={`${testID}-remove-${index}`}
              />
            </View>
          </View>
        );
      })}
      {error ? (
        <AppText variant="caption" color="error" testID={`${testID}-error`}>
          {error}
        </AppText>
      ) : null}
      <Button
        title={t('recipeEditor.addIngredient')}
        variant="secondary"
        onPress={openAdd}
        style={styles.addButton}
        testID={`${testID}-add`}
      />
      <IngredientPickerSheet
        key={sheetSession}
        visible={sheetOpen}
        initial={editing}
        onSubmit={submit}
        onClose={() => setSheetOpen(false)}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
    borderWidth: 1,
    borderRadius: radii.md,
    padding: spacing.xs,
    marginBottom: spacing.xs,
    minHeight: 56,
  },
  thumb: {
    width: 40,
    height: 40,
    borderRadius: radii.sm,
    alignItems: 'center',
    justifyContent: 'center',
  },
  body: { flex: 1, minHeight: 44, justifyContent: 'center' },
  actions: { flexDirection: 'row', alignItems: 'center' },
  addButton: { marginTop: spacing.xs },
});
