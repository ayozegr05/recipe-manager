import { ScrollView, StyleSheet } from 'react-native';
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
 */
export function CategoryChips({ selected, onSelect }: CategoryChipsProps) {
  const { t } = useI18n();
  return (
    <ScrollView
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
        <Chip
          key={id}
          label={t(CATEGORY_LABEL_KEYS[id] as MessageKey)}
          selected={selected === id}
          onPress={() => onSelect(id)}
        />
      ))}
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  scroll: { flexGrow: 0, flexShrink: 0, marginTop: spacing.sm },
  row: { gap: spacing.sm },
});
