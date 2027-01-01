import { useCallback, useEffect, useRef, useState, type ComponentRef } from 'react';
import {
  ScrollView,
  StyleSheet,
  View,
  type LayoutChangeEvent,
  type NativeScrollEvent,
  type NativeSyntheticEvent,
} from 'react-native';
import { Chip } from '@/design-system/components';
import { spacing } from '@/design-system/tokens';
import { useI18n } from '@/i18n';
import type { MessageKey } from '@/i18n/locales/en';
import { useCategories, useCategoryLabel } from '@/features/categories/lib/CategoriesProvider';
import { CATEGORY_LABEL_KEYS, RECIPE_CATEGORIES, type CategoryId } from '../data/demo-recipes';

export interface CategoryChipsProps {
  selected: CategoryId | undefined;
  onSelect: (id: CategoryId | undefined) => void;
}

interface ChipLayout {
  x: number;
  width: number;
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
 * Auto-scroll contract: chip boxes are measured on layout and compared
 * against the live scroll offset + viewport. The selected chip scrolls
 * into view ONLY when it isn't already fully visible — never a
 * gratuitous jump. Clearing the filter returns to the start.
 */
export function CategoryChips({ selected, onSelect }: CategoryChipsProps) {
  const { t } = useI18n();
  const { customs, status, resolveCategory } = useCategories();
  // The fallback label goes through the sanctioned resolution path —
  // a deep-linked unknown id IS staleness evidence, so the lazy
  // refresh it may trigger is correct here.
  const unknownSelected =
    selected != null && status === 'ready' && resolveCategory(selected).kind === 'unknown'
      ? selected
      : null;
  const unknownLabel = useCategoryLabel(unknownSelected ?? undefined) ?? '';
  const scrollRef = useRef<ComponentRef<typeof ScrollView>>(null);
  const layouts = useRef<Partial<Record<CategoryId, ChipLayout>>>({});
  const scrollX = useRef(0);
  const [viewWidth, setViewWidth] = useState(0);
  const selectedRef = useRef(selected);
  selectedRef.current = selected;

  const ensureVisible = useCallback(
    (id: CategoryId) => {
      const chip = layouts.current[id];
      if (!chip || viewWidth <= 0) return;
      const left = chip.x;
      const right = chip.x + chip.width;
      if (left < scrollX.current + spacing.sm) {
        // Cut off on the left — reveal with a small leading gutter.
        scrollRef.current?.scrollTo({ x: Math.max(left - spacing.lg, 0), animated: true });
      } else if (right > scrollX.current + viewWidth - spacing.sm) {
        // Cut off on the right — reveal flush with a small trailing gutter.
        scrollRef.current?.scrollTo({
          x: right - viewWidth + spacing.lg,
          animated: true,
        });
      }
      // Fully visible — do nothing.
    },
    [viewWidth],
  );

  useEffect(() => {
    if (selected === undefined) {
      if (scrollX.current > 0) scrollRef.current?.scrollTo({ x: 0, animated: true });
    } else {
      ensureVisible(selected);
    }
  }, [selected, ensureVisible]);

  const recordLayout = (id: CategoryId) => (event: LayoutChangeEvent) => {
    const { x, width } = event.nativeEvent.layout;
    layouts.current[id] = { x, width };
    // Deep-link case: selection may arrive before this chip's layout.
    if (selectedRef.current === id) ensureVisible(id);
  };

  const handleScroll = (event: NativeSyntheticEvent<NativeScrollEvent>) => {
    scrollX.current = event.nativeEvent.contentOffset.x;
  };

  const handleViewLayout = (event: LayoutChangeEvent) => {
    const width = event.nativeEvent.layout.width;
    if (width > 0 && width !== viewWidth) setViewWidth(width);
  };

  return (
    <ScrollView
      ref={scrollRef}
      horizontal
      showsHorizontalScrollIndicator={false}
      style={styles.scroll}
      contentContainerStyle={styles.row}
      onScroll={handleScroll}
      scrollEventThrottle={16}
      onLayout={handleViewLayout}
      testID="category-chips"
    >
      <Chip
        label={t('categories.all')}
        selected={selected === undefined}
        onPress={() => onSelect(undefined)}
      />
      {RECIPE_CATEGORIES.map((id) => (
        <View key={id} onLayout={recordLayout(id)} testID={`category-chip-${id}`}>
          <Chip
            label={t(CATEGORY_LABEL_KEYS[id] as MessageKey)}
            selected={selected === id}
            onPress={() => onSelect(id)}
          />
        </View>
      ))}
      {customs.map((custom) => (
        <View
          key={custom.stableId}
          onLayout={recordLayout(custom.stableId)}
          testID={`category-chip-${custom.stableId}`}
        >
          <Chip
            label={custom.name}
            selected={selected === custom.stableId}
            onPress={() => onSelect(custom.stableId)}
          />
        </View>
      ))}
      {/* Unknown-id fallback chip: only when the ACTIVE filter is an
          id the catalog cannot resolve (deep-link staleness) — the
          filter stays visibly labeled with the neutral fallback
          instead of silently showing "everything is unselected"
          (E5B.5). Never rendered for catalog-known ids. */}
      {unknownSelected != null ? (
        <View
          key={unknownSelected}
          onLayout={recordLayout(unknownSelected)}
          testID={`category-chip-${unknownSelected}`}
        >
          <Chip label={unknownLabel} selected onPress={() => onSelect(unknownSelected)} />
        </View>
      ) : null}
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  scroll: { flexGrow: 0, flexShrink: 0, marginTop: spacing.sm },
  row: { gap: spacing.sm },
});
