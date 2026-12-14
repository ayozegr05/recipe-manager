import { useState, type ReactNode } from 'react';
import { Image, Pressable, StyleSheet, View } from 'react-native';
import { Carrot, Pencil, Trash2 } from 'lucide-react-native';
import { useI18n } from '@/i18n';
import { useTheme } from '@/design-system/theme/ThemeProvider';
import { iconSizes, iconStrokeWidth, radii, spacing } from '@/design-system/tokens';
import { AppText, Button, IconButton } from '@/design-system/components';
import type { RecipeIngredient } from '../../data/demo-recipes';
import { INGREDIENT_IMAGES } from '../../data/ingredient-assets';
import { getCatalogIngredient } from '../../data/ingredients';
import { formatQuantity } from '../../lib/quantity';
import { DragHandle } from './DragHandle';
import { DuplicateIngredientDialog } from './DuplicateIngredientDialog';
import { IngredientPickerSheet } from './IngredientPickerSheet';
import { SortableList } from './SortableList';
import { findDuplicateIngredient, sumQuantities } from '../../lib/ingredient-match';
import { UNIT_LABEL_KEYS } from '../IngredientRow';
import type { MessageKey } from '@/i18n/locales/en';

export interface IngredientsEditorProps {
  ingredients: RecipeIngredient[];
  onChange: (ingredients: RecipeIngredient[]) => void;
  locale: string;
  error?: string;
  /** Content rendered above the list inside the same scroll surface. */
  header?: ReactNode;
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
 * note (same presentation logic as the detail checklist). Tap opens the
 * sheet in edit mode; trash deletes; the visible grip reorders by
 * long-press drag (or through accessibility actions for screen readers).
 * The list is the page's scroll surface so it can auto-scroll while an
 * item is dragged near the edges.
 */
export function IngredientsEditor({
  ingredients,
  onChange,
  locale,
  error,
  header,
  testID = 'ingredients-editor',
}: IngredientsEditorProps) {
  const { t } = useI18n();
  const { colors } = useTheme();
  const [sheetOpen, setSheetOpen] = useState(false);
  const [editing, setEditing] = useState<RecipeIngredient | undefined>();
  // Each opening mounts a fresh sheet (new key) so search, selection,
  // quantity, unit, note and errors from a previous session never leak.
  const [sheetSession, setSheetSession] = useState(0);
  // A submitted entry colliding with an existing row waits here for the
  // user's call — nothing merges silently.
  const [collision, setCollision] = useState<{
    entry: RecipeIngredient;
    match: RecipeIngredient;
  } | null>(null);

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
  const applySubmit = (entry: RecipeIngredient) => {
    const exists = ingredients.some((i) => i.id === entry.id);
    onChange(
      exists ? ingredients.map((i) => (i.id === entry.id ? entry : i)) : [...ingredients, entry],
    );
  };

  const submit = (entry: RecipeIngredient) => {
    const match = findDuplicateIngredient(ingredients, entry);
    if (!match) {
      applySubmit(entry);
      return;
    }
    setCollision({ entry, match });
  };

  /**
   * 'sum' folds the submitted quantity into the matched row (exact
   * metric conversion applied when the units differ) — its id and
   * position are preserved; an edited row being merged is removed.
   * 'separate' commits the entry as its own row. 'dismiss' simply
   * drops the pending entry — the user lands back on the list, never
   * on a half-remembered sheet.
   */
  const resolveCollision = (action: 'sum' | 'separate' | 'dismiss') => {
    const pending = collision;
    setCollision(null);
    if (!pending) return;
    if (action === 'sum') {
      const merged = sumQuantities(pending.match, pending.entry);
      if (merged != null) {
        onChange(
          ingredients
            .filter((i) => i.id !== pending.entry.id)
            .map((i) => (i.id === pending.match.id ? { ...i, quantity: merged } : i)),
        );
      }
    } else if (action === 'separate') {
      applySubmit(pending.entry);
    }
  };
  const remove = (id: string) => onChange(ingredients.filter((i) => i.id !== id));
  const move = (id: string, direction: -1 | 1) => {
    const index = ingredients.findIndex((i) => i.id === id);
    const target = index + direction;
    if (index < 0 || target < 0 || target >= ingredients.length) return;
    onChange(moveItem(ingredients, index, target));
  };

  return (
    <View style={styles.viewport} testID={`${testID}-wrap`}>
      <SortableList
        data={ingredients}
        keyExtractor={(item) => item.id}
        onReorder={(from, to) => onChange(moveItem(ingredients, from, to))}
        contentContainerStyle={styles.content}
        testID={testID}
        header={header ? <View style={styles.header}>{header}</View> : undefined}
        renderItem={(entry, index, drag) => {
          const image = entry.ingredientId ? INGREDIENT_IMAGES[entry.ingredientId] : undefined;
          const quantity = quantityFor(entry);
          const name = nameFor(entry);
          return (
            <View
              style={[
                styles.row,
                {
                  borderColor: drag.isDragging ? colors.primary : colors.border,
                  backgroundColor: drag.isDragging ? colors.surfaceSecondary : colors.surface,
                },
                drag.isDragging && styles.lifted,
              ]}
              testID={`${testID}-row-${index}`}
            >
              {image ? (
                <Image
                  source={image}
                  style={styles.thumb}
                  accessible={false}
                  testID={`${testID}-img-${index}`}
                />
              ) : (
                <View
                  accessible={false}
                  style={[styles.thumb, { backgroundColor: colors.surfaceSecondary }]}
                >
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
                accessibilityLabel={`${t('recipeEditor.editIngredient')}: ${name}`}
                style={styles.body}
                testID={`${testID}-edit-${index}`}
              >
                <AppText variant="body" numberOfLines={1}>
                  {name}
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
                  icon={Trash2}
                  size="sm"
                  tone="error"
                  accessibilityLabel={t('recipeEditor.removeIngredient')}
                  onPress={() => remove(entry.id)}
                  testID={`${testID}-remove-${index}`}
                />
                <DragHandle
                  label={`${t('recipeEditor.reorder')}: ${name}`}
                  onDragStart={drag.onDragStart}
                  onDragEnd={drag.onDragEnd}
                  actions={[
                    ...(index > 0
                      ? [
                          {
                            name: 'moveUp',
                            label: t('recipeEditor.moveUp'),
                            onPerform: () => move(entry.id, -1),
                            announcement: t('recipeEditor.movedTo', {
                              n: index,
                              total: ingredients.length,
                            }),
                          },
                        ]
                      : []),
                    ...(index < ingredients.length - 1
                      ? [
                          {
                            name: 'moveDown',
                            label: t('recipeEditor.moveDown'),
                            onPerform: () => move(entry.id, 1),
                            announcement: t('recipeEditor.movedTo', {
                              n: index + 2,
                              total: ingredients.length,
                            }),
                          },
                        ]
                      : []),
                  ]}
                  testID={`${testID}-grip-${index}`}
                />
              </View>
            </View>
          );
        }}
      />
      {/* Pinned above the form footer so the action stays reachable
          over the keyboard, like the steps editor. */}
      <View style={styles.actionBar} testID={`${testID}-actions`}>
        {error ? (
          <AppText variant="caption" color="error" testID={`${testID}-error`}>
            {error}
          </AppText>
        ) : null}
        <Button
          title={t('recipeEditor.addIngredient')}
          variant="secondary"
          onPress={openAdd}
          testID={`${testID}-add`}
        />
      </View>
      <IngredientPickerSheet
        key={sheetSession}
        visible={sheetOpen}
        initial={editing}
        onSubmit={submit}
        onClose={() => setSheetOpen(false)}
      />
      {collision ? (
        <DuplicateIngredientDialog
          visible
          name={nameFor(collision.match)}
          existing={quantityFor(collision.match)}
          variant={
            collision.match.toTaste === true
              ? 'notice'
              : sumQuantities(collision.match, collision.entry) != null
                ? 'merge'
                : 'separate'
          }
          onSum={() => resolveCollision('sum')}
          onSeparate={() => resolveCollision('separate')}
          onDismiss={() => resolveCollision('dismiss')}
          testID={`${testID}-duplicate`}
        />
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  viewport: { flex: 1 },
  content: { paddingBottom: spacing.lg },
  header: { paddingBottom: spacing.md },
  actionBar: { gap: spacing.sm, paddingTop: spacing.xs },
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
  lifted: {
    elevation: 6,
    shadowOpacity: 0.2,
    shadowRadius: 6,
    shadowOffset: { width: 0, height: 3 },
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
});
