import { useEffect, useRef, type ComponentRef } from 'react';
import { ScrollView, StyleSheet, View, type LayoutChangeEvent } from 'react-native';
import { Chip } from '@/design-system/components';
import { spacing } from '@/design-system/tokens';
import { useI18n } from '@/i18n';
import type { MessageKey } from '@/i18n/locales/en';
import { CATEGORY_LABEL_KEYS, RECIPE_CATEGORIES, type CategoryId } from '../data/demo-recipes';

export interface CategoryChipsProps {
  selected: CategoryId | undefined;
  onSelect: (id: CategoryId | undefined) => void;
}

/**
 * Horizontally scrollable category filter row. Selection is by stable
 * category id — translated labels are display-only.
 *
 * The row must NOT participate in the screen's flex distribution:
 * inside a `flex: 1` column the ScrollView shrinks when the list below
 * demands space (clipping the chips) and grows when results are few
 * (leaving a gap between chips and the count). `flexGrow: 0` +
 * `flexShrink: 0` pins it to its content height — the chip row — so
 * leftover space always lands below the last result. Vertical spacing
 * lives on the ScrollView's own margin, not on container padding.
 *
 * Chip x-offsets are captured per layout so a selection arriving from a
 * deep link (categories screen) scrolls the selected chip into view;
 * clearing the filter scrolls back to "All".
 */
export function CategoryChips({ selected, onSelect }: CategoryChipsProps) {
  const { t } = useI18n();
  const scrollRef = useRef<ComponentRef<typeof ScrollView>>(null);
  const offsets = useRef<Partial<Record<CategoryId, number>>>({});
  const selectedRef = useRef(selected);
  selectedRef.current = selected;

  useEffect(() => {
    const x = selected === undefined ? 0 : offsets.current[selected];
    if (x != null) {
      scrollRef.current?.scrollTo({ x: Math.max(x - spacing.lg, 0), animated: true });
    }
  }, [selected]);

  const recordOffset = (id: CategoryId) => (event: LayoutChangeEvent) => {
    const x = event.nativeEvent.layout.x;
    offsets.current[id] = x;
    // Deep-link case: selection arrived before this chip's first layout.
    if (selectedRef.current === id) {
      scrollRef.current?.scrollTo({ x: Math.max(x - spacing.lg, 0), animated: true });
    }
  };

  return (
    <ScrollView
      ref={scrollRef}
      horizontal
      showsHorizontalScrollIndicator={false}
      style={styles.scroll}
      contentContainerStyle={styles.row}
      testID="category-chips"
    >
      <Chip
        label={t('categories.all')}
        selected={selected === undefined}
        onPress={() => onSelect(undefined)}
      />
      {RECIPE_CATEGORIES.map((id) => (
        <View key={id} onLayout={recordOffset(id)} testID={`category-chip-${id}`}>
          <Chip
            label={t(CATEGORY_LABEL_KEYS[id] as MessageKey)}
            selected={selected === id}
            onPress={() => onSelect(id)}
          />
        </View>
      ))}
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  scroll: { flexGrow: 0, flexShrink: 0, marginTop: spacing.sm },
  row: { gap: spacing.sm },
});
