import { useState } from 'react';
import { Modal, Pressable, ScrollView, StyleSheet, View } from 'react-native';
import { ArrowUpDown, Check, Heart, SlidersHorizontal, X } from 'lucide-react-native';
import type { RecipeDifficulty } from '@recipe-manager/shared';
import { RECIPE_DIFFICULTIES } from '@recipe-manager/shared';
import { AppText, Chip } from '@/design-system/components';
import { useTheme } from '@/design-system/theme/ThemeProvider';
import { iconSizes, iconStrokeWidth, radii, spacing, states } from '@/design-system/tokens';
import { useI18n } from '@/i18n';
import type { RecipeSortOrder } from '../lib/sort';
import { RECIPE_SORT_ORDERS } from '../lib/sort';

/** Sanctioned max-total-time presets (minutes) — inclusive upper bounds. */
export const MAX_TIME_PRESETS: readonly number[] = [15, 30, 45, 60];

export interface FilterBarProps {
  favoritesOnly: boolean;
  onToggleFavorites: () => void;
  sortOrder: RecipeSortOrder;
  onSortChange: (order: RecipeSortOrder) => void;
  difficulty: readonly RecipeDifficulty[];
  onDifficultyChange: (difficulty: readonly RecipeDifficulty[]) => void;
  maxMinutes: number | undefined;
  onMaxMinutesChange: (minutes: number | undefined) => void;
  /** True when ANY filter (incl. text/category upstream) is active. */
  hasActiveFilters: boolean;
  onClearAll: () => void;
}

const SORT_LABEL_KEYS = {
  recent: 'recipes.filters.sort.recent',
  title: 'recipes.filters.sort.title',
  time: 'recipes.filters.sort.time',
} as const;

/**
 * Filter/sort control row for the cookbook collection (Phase 5.3, D7).
 * Purely presentational: every state transition is delegated to the
 * screen, which owns the single source of truth. Selection state uses
 * visible check/icon cues AND accessibility states — never color alone.
 */
export function FilterBar({
  favoritesOnly,
  onToggleFavorites,
  sortOrder,
  onSortChange,
  difficulty,
  onDifficultyChange,
  maxMinutes,
  onMaxMinutesChange,
  hasActiveFilters,
  onClearAll,
}: FilterBarProps) {
  const { t } = useI18n();
  const { colors } = useTheme();
  const [sortOpen, setSortOpen] = useState(false);
  const [advancedOpen, setAdvancedOpen] = useState(false);

  const advancedCount = difficulty.length + (maxMinutes != null ? 1 : 0);

  const toggleDifficulty = (value: RecipeDifficulty) => {
    if (difficulty.includes(value)) {
      onDifficultyChange(difficulty.filter((d) => d !== value));
    } else {
      onDifficultyChange([...difficulty, value]);
    }
  };

  return (
    <View style={styles.wrapper}>
      <ScrollView
        horizontal
        showsHorizontalScrollIndicator={false}
        contentContainerStyle={styles.row}
      >
        <Pressable
          accessibilityRole="button"
          accessibilityState={{ selected: favoritesOnly }}
          accessibilityLabel={t('recipes.filters.favorites')}
          onPress={onToggleFavorites}
          style={({ pressed }) => [
            styles.controlChip,
            {
              backgroundColor: favoritesOnly ? colors.surfaceSecondary : colors.surface,
              borderColor: favoritesOnly ? colors.primary : colors.borderStrong,
            },
            pressed && { opacity: states.pressedOpacity },
          ]}
          testID="filter-favorites-toggle"
        >
          <Heart
            size={iconSizes.sm}
            strokeWidth={iconStrokeWidth}
            color={favoritesOnly ? colors.primary : colors.textSecondary}
            fill={favoritesOnly ? colors.primary : 'none'}
          />
          <AppText variant="label" color={favoritesOnly ? 'primary' : 'text'}>
            {t('recipes.filters.favorites')}
          </AppText>
        </Pressable>

        <Pressable
          accessibilityRole="button"
          accessibilityState={{ expanded: sortOpen }}
          accessibilityLabel={t('recipes.filters.sort.accessible', {
            sort: t(SORT_LABEL_KEYS[sortOrder]),
          })}
          onPress={() => setSortOpen(true)}
          style={({ pressed }) => [
            styles.controlChip,
            { backgroundColor: colors.surface, borderColor: colors.borderStrong },
            pressed && { opacity: states.pressedOpacity },
          ]}
          testID="filter-sort-button"
        >
          <ArrowUpDown
            size={iconSizes.sm}
            strokeWidth={iconStrokeWidth}
            color={colors.textSecondary}
          />
          <AppText variant="label">{t(SORT_LABEL_KEYS[sortOrder])}</AppText>
        </Pressable>

        <Pressable
          accessibilityRole="button"
          accessibilityState={{ expanded: advancedOpen }}
          accessibilityLabel={t('recipes.filters.advanced')}
          onPress={() => setAdvancedOpen(true)}
          style={({ pressed }) => [
            styles.controlChip,
            {
              backgroundColor: advancedCount > 0 ? colors.surfaceSecondary : colors.surface,
              borderColor: advancedCount > 0 ? colors.primary : colors.borderStrong,
            },
            pressed && { opacity: states.pressedOpacity },
          ]}
          testID="filter-advanced-button"
        >
          <SlidersHorizontal
            size={iconSizes.sm}
            strokeWidth={iconStrokeWidth}
            color={advancedCount > 0 ? colors.primary : colors.textSecondary}
          />
          <AppText variant="label" color={advancedCount > 0 ? 'primary' : 'text'}>
            {advancedCount > 0
              ? t('recipes.filters.advancedCount', { count: advancedCount })
              : t('recipes.filters.advanced')}
          </AppText>
        </Pressable>

        {hasActiveFilters ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={t('recipes.filters.clear')}
            onPress={onClearAll}
            style={({ pressed }) => [
              styles.controlChip,
              { backgroundColor: colors.surface, borderColor: colors.borderStrong },
              pressed && { opacity: states.pressedOpacity },
            ]}
            testID="filter-clear-button"
          >
            <X size={iconSizes.sm} strokeWidth={iconStrokeWidth} color={colors.textSecondary} />
            <AppText variant="label" color="textSecondary">
              {t('recipes.filters.clear')}
            </AppText>
          </Pressable>
        ) : null}
      </ScrollView>

      {/* Sort picker — single-select radio semantics. */}
      <Modal
        visible={sortOpen}
        transparent
        animationType="fade"
        statusBarTranslucent
        onRequestClose={() => setSortOpen(false)}
      >
        <Pressable
          style={styles.overlay}
          onPress={() => setSortOpen(false)}
          accessibilityLabel={t('recipes.filters.dismiss')}
        >
          <Pressable
            style={[styles.sheet, { backgroundColor: colors.surface }]}
            onPress={() => undefined}
          >
            <AppText variant="heading" style={styles.sheetTitle} accessibilityRole="header">
              {t('recipes.filters.sortBy')}
            </AppText>
            {RECIPE_SORT_ORDERS.map((order) => {
              const selected = sortOrder === order;
              return (
                <Pressable
                  key={order}
                  accessibilityRole="radio"
                  accessibilityState={{ selected }}
                  accessibilityLabel={t(SORT_LABEL_KEYS[order])}
                  onPress={() => {
                    onSortChange(order);
                    setSortOpen(false);
                  }}
                  style={({ pressed }) => [
                    styles.optionRow,
                    pressed && { opacity: states.pressedOpacity },
                  ]}
                  testID={`filter-sort-option-${order}`}
                >
                  <AppText variant="body" style={styles.optionLabel}>
                    {t(SORT_LABEL_KEYS[order])}
                  </AppText>
                  {selected ? (
                    <Check
                      size={iconSizes.md}
                      strokeWidth={iconStrokeWidth}
                      color={colors.primary}
                    />
                  ) : null}
                </Pressable>
              );
            })}
          </Pressable>
        </Pressable>
      </Modal>

      {/* Advanced filters — difficulty multi-select + max-time presets. */}
      <Modal
        visible={advancedOpen}
        transparent
        animationType="fade"
        statusBarTranslucent
        onRequestClose={() => setAdvancedOpen(false)}
      >
        <Pressable
          style={styles.overlay}
          onPress={() => setAdvancedOpen(false)}
          accessibilityLabel={t('recipes.filters.dismiss')}
        >
          <Pressable
            style={[styles.sheet, { backgroundColor: colors.surface }]}
            onPress={() => undefined}
          >
            <AppText variant="heading" style={styles.sheetTitle} accessibilityRole="header">
              {t('recipes.filters.advanced')}
            </AppText>

            <AppText variant="label" color="textSecondary" style={styles.sectionLabel}>
              {t('recipes.filters.difficulty')}
            </AppText>
            <View style={styles.chipWrap}>
              {RECIPE_DIFFICULTIES.map((level) => (
                <Chip
                  key={level}
                  label={t(`recipeDetail.difficulty.${level}`)}
                  selected={difficulty.includes(level)}
                  onPress={() => toggleDifficulty(level)}
                  accessibilityLabel={t(`recipeDetail.difficulty.${level}`)}
                  testID={`filter-difficulty-${level}`}
                />
              ))}
            </View>

            <AppText variant="label" color="textSecondary" style={styles.sectionLabel}>
              {t('recipes.filters.maxTime')}
            </AppText>
            <View style={styles.chipWrap}>
              {MAX_TIME_PRESETS.map((minutes) => (
                <Chip
                  key={minutes}
                  label={t('recipes.filters.time.upTo', { count: minutes })}
                  selected={maxMinutes === minutes}
                  onPress={() => onMaxMinutesChange(maxMinutes === minutes ? undefined : minutes)}
                  accessibilityLabel={t('recipes.filters.time.upTo', { count: minutes })}
                  testID={`filter-time-${minutes}`}
                />
              ))}
            </View>

            <Pressable
              accessibilityRole="button"
              accessibilityLabel={t('recipes.filters.done')}
              onPress={() => setAdvancedOpen(false)}
              style={({ pressed }) => [
                styles.doneButton,
                { backgroundColor: colors.primary },
                pressed && { opacity: states.pressedOpacity },
              ]}
              testID="filter-advanced-done"
            >
              <AppText variant="label" color="onPrimary">
                {t('recipes.filters.done')}
              </AppText>
            </Pressable>
          </Pressable>
        </Pressable>
      </Modal>
    </View>
  );
}

const styles = StyleSheet.create({
  wrapper: { flexGrow: 0, flexShrink: 0, marginTop: spacing.sm },
  row: {
    flexDirection: 'row',
    gap: spacing.sm,
    alignItems: 'center',
    paddingVertical: spacing.xxs,
  },
  controlChip: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.xs,
    minHeight: states.minTouchTarget,
    paddingHorizontal: spacing.md,
    borderRadius: radii.pill,
    borderWidth: 1,
  },
  overlay: {
    flex: 1,
    backgroundColor: 'rgba(0,0,0,0.4)',
    justifyContent: 'flex-end',
  },
  sheet: {
    borderTopLeftRadius: radii.lg,
    borderTopRightRadius: radii.lg,
    paddingHorizontal: spacing.lg,
    paddingTop: spacing.lg,
    paddingBottom: spacing.xl,
  },
  sheetTitle: { marginBottom: spacing.md },
  sectionLabel: { marginTop: spacing.sm, marginBottom: spacing.xs },
  chipWrap: { flexDirection: 'row', flexWrap: 'wrap', gap: spacing.sm },
  optionRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    minHeight: states.minTouchTarget,
    paddingVertical: spacing.xs,
  },
  optionLabel: { flexShrink: 1 },
  doneButton: {
    marginTop: spacing.lg,
    minHeight: states.minTouchTarget,
    borderRadius: radii.md,
    alignItems: 'center',
    justifyContent: 'center',
  },
});
