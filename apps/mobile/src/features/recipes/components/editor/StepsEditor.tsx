import { useState } from 'react';
import { StyleSheet, View } from 'react-native';
import DragList from 'react-native-draglist';
import { ArrowDown, ArrowUp, GripVertical, Trash2 } from 'lucide-react-native';
import { useI18n } from '@/i18n';
import { useTheme } from '@/design-system/theme/ThemeProvider';
import { iconSizes, iconStrokeWidth, radii, spacing } from '@/design-system/tokens';
import { AppText, Button, IconButton, TextInput } from '@/design-system/components';
import type { RecipeStep } from '../../data/demo-recipes';
import { createId } from '../../lib/recipe-photos';

export interface StepsEditorProps {
  steps: RecipeStep[];
  onChange: (steps: RecipeStep[]) => void;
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
 * Step 3 editor — ordered instruction list with THREE reorder paths:
 * long-press drag (PanResponder via react-native-draglist, Expo Go
 * safe) on the grip handle, and accessible up/down buttons for
 * screen-reader and no-gesture users. Step ids are stable regardless
 * of position; the visible number is derived from index.
 */
export function StepsEditor({ steps, onChange, error, testID = 'steps-editor' }: StepsEditorProps) {
  const { t } = useI18n();
  const { colors } = useTheme();
  const [addBlocked, setAddBlocked] = useState(false);

  // A blank step must be filled or removed before growing the list —
  // prevents chains of empty steps without losing ids or content.
  const addStep = () => {
    if (steps.some((s) => s.text.trim() === '')) {
      setAddBlocked(true);
      return;
    }
    setAddBlocked(false);
    onChange([...steps, { id: createId(), text: '' }]);
  };
  const removeStep = (id: string) => onChange(steps.filter((s) => s.id !== id));
  const updateText = (id: string, text: string) => {
    if (text.trim() !== '') setAddBlocked(false);
    onChange(steps.map((s) => (s.id === id ? { ...s, text } : s)));
  };
  const move = (id: string, direction: -1 | 1) => {
    const index = steps.findIndex((s) => s.id === id);
    const target = index + direction;
    if (index < 0 || target < 0 || target >= steps.length) return;
    onChange(moveItem(steps, index, target));
  };

  return (
    <View testID={testID}>
      <AppText variant="caption" color="textSecondary" style={styles.hint} accessible={false}>
        {t('recipeEditor.dragHint')}
      </AppText>
      <DragList
        data={steps}
        keyExtractor={(item) => item.id}
        scrollEnabled={false}
        onReordered={(from, to) => onChange(moveItem(steps, from, to))}
        renderItem={({ item, index, isActive, onDragStart, onDragEnd }) => (
          <View
            style={[
              styles.row,
              {
                backgroundColor: isActive ? colors.surfaceSecondary : colors.surface,
                borderColor: colors.border,
              },
            ]}
            testID={`${testID}-row-${index}`}
          >
            <View style={styles.rowHeader}>
              <AppText variant="label" testID={`${testID}-num-${index}`}>
                {t('recipeEditor.stepLabel', { n: index + 1 })}
              </AppText>
              <View style={styles.rowActions}>
                <IconButton
                  icon={ArrowUp}
                  size="sm"
                  tone="textSecondary"
                  accessibilityLabel={`${t('recipeEditor.moveUp')} — ${t('recipeEditor.stepLabel', { n: index + 1 })}`}
                  disabled={index === 0}
                  onPress={() => move(item.id, -1)}
                  testID={`${testID}-up-${index}`}
                />
                <IconButton
                  icon={ArrowDown}
                  size="sm"
                  tone="textSecondary"
                  accessibilityLabel={`${t('recipeEditor.moveDown')} — ${t('recipeEditor.stepLabel', { n: index + 1 })}`}
                  disabled={index === steps.length - 1}
                  onPress={() => move(item.id, 1)}
                  testID={`${testID}-down-${index}`}
                />
                <IconButton
                  icon={Trash2}
                  size="sm"
                  tone="error"
                  accessibilityLabel={`${t('recipeEditor.removeStep')} — ${t('recipeEditor.stepLabel', { n: index + 1 })}`}
                  onPress={() => removeStep(item.id)}
                  testID={`${testID}-remove-${index}`}
                />
                <View
                  accessible
                  accessibilityRole="button"
                  accessibilityLabel={`${t('recipeEditor.dragHint')} — ${t('recipeEditor.stepLabel', { n: index + 1 })}`}
                  onTouchStart={onDragStart}
                  onTouchEnd={onDragEnd}
                  style={styles.grip}
                  testID={`${testID}-grip-${index}`}
                >
                  <GripVertical
                    size={iconSizes.md}
                    strokeWidth={iconStrokeWidth}
                    color={colors.textSecondary}
                  />
                </View>
              </View>
            </View>
            <TextInput
              value={item.text}
              onChangeText={(text) => updateText(item.id, text)}
              placeholder={t('recipeEditor.stepPlaceholder')}
              multiline
              testID={`${testID}-text-${index}`}
            />
          </View>
        )}
      />
      {error ? (
        <AppText variant="caption" color="error" testID={`${testID}-error`}>
          {error}
        </AppText>
      ) : null}
      {addBlocked ? (
        <AppText variant="caption" color="error" testID={`${testID}-empty-warning`}>
          {t('recipeEditor.errors.stepPending')}
        </AppText>
      ) : null}
      <Button
        title={t('recipeEditor.addStep')}
        variant="secondary"
        onPress={addStep}
        style={styles.addButton}
        testID={`${testID}-add`}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  hint: { marginBottom: spacing.sm },
  row: {
    borderWidth: 1,
    borderRadius: radii.md,
    padding: spacing.sm,
    marginBottom: spacing.sm,
  },
  rowHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginBottom: spacing.xs,
  },
  rowActions: { flexDirection: 'row', alignItems: 'center' },
  grip: { minWidth: 44, minHeight: 44, alignItems: 'center', justifyContent: 'center' },
  addButton: { marginTop: spacing.xs },
});
