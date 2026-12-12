import { useState, type ReactNode } from 'react';
import { StyleSheet, View } from 'react-native';
import DragList from 'react-native-draglist';
import { Trash2 } from 'lucide-react-native';
import { useI18n } from '@/i18n';
import { useTheme } from '@/design-system/theme/ThemeProvider';
import { radii, spacing } from '@/design-system/tokens';
import {
  AppText,
  Button,
  IconButton,
  TextInput,
  useListScroller,
} from '@/design-system/components';
import type { RecipeStep } from '../../data/demo-recipes';
import { createId } from '../../lib/recipe-photos';
import { DragHandle } from './DragHandle';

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
 * Step 3 editor — ordered instruction list. The DragList IS the page's
 * scroll surface (header and footer live inside it), which is what lets
 * it auto-scroll while an item is dragged near the edges. Reordering is
 * by long-press on the visible grip; screen-reader users get the same
 * result through "move up/down" accessibility actions on the grip. Step
 * ids are stable regardless of position; the number is derived from the
 * index.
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
  const { viewportRef, listRef, onScroll } = useListScroller<RecipeStep>();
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
    <View ref={viewportRef} collapsable={false} style={styles.viewport} testID={testID}>
      <DragList
        ref={listRef}
        data={steps}
        keyExtractor={(item) => item.id}
        onScroll={onScroll}
        keyboardShouldPersistTaps="handled"
        contentContainerStyle={styles.content}
        onReordered={(from, to) => onChange(moveItem(steps, from, to))}
        ListHeaderComponent={
          <View style={styles.header}>
            {header}
            <AppText variant="caption" color="textSecondary" accessible={false}>
              {t('recipeEditor.dragHint')}
            </AppText>
          </View>
        }
        ListFooterComponent={
          <View style={styles.footer}>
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
        }
        renderItem={({ item, index, isActive, onDragStart, onDragEnd }) => {
          const label = t('recipeEditor.stepLabel', { n: index + 1 });
          return (
            <View
              style={[
                styles.row,
                {
                  backgroundColor: isActive ? colors.surfaceSecondary : colors.surface,
                  borderColor: isActive ? colors.primary : colors.border,
                },
                isActive && styles.lifted,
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
                    onDragStart={onDragStart}
                    onDragEnd={onDragEnd}
                    actions={[
                      ...(index > 0
                        ? [
                            {
                              name: 'moveUp',
                              label: t('recipeEditor.moveUp'),
                              onPerform: () => move(item.id, -1),
                            },
                          ]
                        : []),
                      ...(index < steps.length - 1
                        ? [
                            {
                              name: 'moveDown',
                              label: t('recipeEditor.moveDown'),
                              onPerform: () => move(item.id, 1),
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
                style={styles.input}
                testID={`${testID}-text-${index}`}
              />
            </View>
          );
        }}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  viewport: { flex: 1 },
  content: { paddingBottom: spacing.lg },
  header: { gap: spacing.sm, paddingBottom: spacing.md },
  footer: { gap: spacing.sm, paddingTop: spacing.xs },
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
