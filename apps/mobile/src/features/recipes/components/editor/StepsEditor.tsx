import { useState, type ReactNode } from 'react';
import { StyleSheet, View } from 'react-native';
import { Trash2 } from 'lucide-react-native';
import { useI18n } from '@/i18n';
import { useTheme } from '@/design-system/theme/ThemeProvider';
import { radii, spacing } from '@/design-system/tokens';
import { AppText, Button, IconButton, TextInput } from '@/design-system/components';
import type { RecipeStep } from '../../data/demo-recipes';
import { createId } from '../../lib/recipe-photos';
import { DragHandle } from './DragHandle';
import { SortableList } from './SortableList';

export interface StepsEditorProps {
  steps: RecipeStep[];
  onChange: (steps: RecipeStep[]) => void;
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
 * Step 3 editor — ordered instruction list. The list IS the page's
 * scroll surface (the header lives inside it) and auto-scrolls while an
 * item is dragged near the edges. Reordering is by long-press on the
 * visible grip; screen-reader users get the same result through
 * "move up/down" accessibility actions on the grip. Step ids are stable
 * regardless of position; the number is derived from the index.
 * The add action is pinned to the bottom so it stays above the
 * keyboard; a new step is focused (focus reveal scrolls its card into
 * view and keeps the keyboard open).
 */
export function StepsEditor({
  steps,
  onChange,
  error,
  header,
  testID = 'steps-editor',
}: StepsEditorProps) {
  const { t } = useI18n();
  const { colors } = useTheme();
  const [addBlocked, setAddBlocked] = useState(false);
  // Newly added step gets autoFocus — reveal() scrolls its card into
  // view and the keyboard stays up so steps can be added in a row.
  const [focusId, setFocusId] = useState<string | null>(null);

  // A blank step must be filled or removed before growing the list —
  // prevents chains of empty steps without losing ids or content.
  const addStep = () => {
    if (steps.some((s) => s.text.trim() === '')) {
      setAddBlocked(true);
      return;
    }
    setAddBlocked(false);
    const id = createId();
    setFocusId(id);
    onChange([...steps, { id, text: '' }]);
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
    <View style={styles.viewport} testID={`${testID}-wrap`}>
      <SortableList
        data={steps}
        keyExtractor={(item) => item.id}
        onReorder={(from, to) => onChange(moveItem(steps, from, to))}
        contentContainerStyle={styles.content}
        testID={testID}
        header={
          <View style={styles.header}>
            {header}
            <AppText variant="caption" color="textSecondary" accessible={false}>
              {t('recipeEditor.dragHint')}
            </AppText>
          </View>
        }
        renderItem={(item, index, drag) => {
          const label = t('recipeEditor.stepLabel', { n: index + 1 });
          return (
            <View
              style={[
                styles.row,
                {
                  backgroundColor: drag.isDragging ? colors.surfaceSecondary : colors.surface,
                  borderColor: drag.isDragging ? colors.primary : colors.border,
                },
                drag.isDragging && styles.lifted,
              ]}
              testID={`${testID}-row-${index}`}
            >
              <View style={styles.rowHeader}>
                <AppText variant="label" testID={`${testID}-num-${index}`}>
                  {label}
                </AppText>
                <View style={styles.rowActions}>
                  <IconButton
                    icon={Trash2}
                    size="sm"
                    tone="error"
                    accessibilityLabel={`${t('recipeEditor.removeStep')} — ${label}`}
                    onPress={() => removeStep(item.id)}
                    testID={`${testID}-remove-${index}`}
                  />
                  <DragHandle
                    label={`${t('recipeEditor.reorder')} — ${label}`}
                    onDragStart={drag.onDragStart}
                    onDragEnd={drag.onDragEnd}
                    actions={[
                      ...(index > 0
                        ? [
                            {
                              name: 'moveUp',
                              label: t('recipeEditor.moveUp'),
                              onPerform: () => move(item.id, -1),
                              announcement: t('recipeEditor.movedTo', {
                                n: index,
                                total: steps.length,
                              }),
                            },
                          ]
                        : []),
                      ...(index < steps.length - 1
                        ? [
                            {
                              name: 'moveDown',
                              label: t('recipeEditor.moveDown'),
                              onPerform: () => move(item.id, 1),
                              announcement: t('recipeEditor.movedTo', {
                                n: index + 2,
                                total: steps.length,
                              }),
                            },
                          ]
                        : []),
                    ]}
                    testID={`${testID}-grip-${index}`}
                  />
                </View>
              </View>
              <TextInput
                value={item.text}
                onChangeText={(text) => updateText(item.id, text)}
                placeholder={t('recipeEditor.stepPlaceholder')}
                multiline
                textAlignVertical="top"
                autoFocus={item.id === focusId}
                onFocus={() => {
                  if (item.id === focusId) setFocusId(null);
                }}
                style={styles.input}
                testID={`${testID}-text-${index}`}
              />
            </View>
          );
        }}
      />
      {/* Pinned above the form footer — the layout's keyboard padding
          lifts it so adding a step never needs closing the keyboard. */}
      <View style={styles.actionBar} testID={`${testID}-actions`}>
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
          testID={`${testID}-add`}
        />
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  viewport: { flex: 1 },
  content: { paddingBottom: spacing.lg },
  header: { gap: spacing.sm, paddingBottom: spacing.md },
  actionBar: { gap: spacing.sm, paddingTop: spacing.xs },
  row: {
    borderWidth: 1,
    borderRadius: radii.md,
    padding: spacing.sm,
    marginBottom: spacing.sm,
  },
  lifted: {
    elevation: 6,
    shadowOpacity: 0.2,
    shadowRadius: 6,
    shadowOffset: { width: 0, height: 3 },
  },
  rowHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginBottom: spacing.xs,
  },
  rowActions: { flexDirection: 'row', alignItems: 'center' },
  input: { minHeight: 96 },
});
