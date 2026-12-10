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
 */
export function CategoryChips({ selected, onSelect }: CategoryChipsProps) {
  const { t } = useI18n();
  return (
    <ScrollView
      horizontal
      showsHorizontalScrollIndicator={false}
      contentContainerStyle={styles.row}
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
  row: { gap: spacing.sm, paddingVertical: spacing.sm },
});
