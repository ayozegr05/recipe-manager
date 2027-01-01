import { useEffect, useRef, useState, type ReactElement } from 'react';
import {
  FlatList,
  StyleSheet,
  type LayoutChangeEvent,
  type RefreshControlProps,
} from 'react-native';
import { router } from 'expo-router';
import { EmptyState } from '@/design-system/components';
import { spacing } from '@/design-system/tokens';
import type { Recipe } from '../data/local-recipe';
import { RecipeCard } from './RecipeCard';

export interface RecipeGridProps {
  recipes: readonly Recipe[];
  /** Empty-state copy when the list has nothing to show. */
  emptyTitle: string;
  emptyMessage: string;
  /**
   * When this key changes, the list scrolls back to the top. Pass a
   * filter signature so a search/category change never leaves cards
   * partially hidden behind a stale scroll offset.
   */
  listResetKey?: string;
  /**
   * Optional pull-to-refresh control forwarded verbatim to the list.
   * The grid does not own refresh semantics — the screen composes
   * which lanes (recipes, categories) the gesture revalidates
   * (Phase 5.1b §3.1b).
   */
  refreshControl?: ReactElement<RefreshControlProps>;
}

/**
 * Two-column recipe grid. FlatList keeps long collections performant;
 * the single-direction list avoids nested same-axis virtualization —
 * the category row above it scrolls horizontally.
 *
 * Cell width is derived from the measured list width minus the column
 * gap: `flex: 1` cells let a lone item in the last row stretch to the
 * full row width, so an explicit pixel width keeps every card at one
 * column regardless of row occupancy.
 */
export function RecipeGrid({
  recipes,
  emptyTitle,
  emptyMessage,
  listResetKey,
  refreshControl,
}: RecipeGridProps) {
  const listRef = useRef<FlatList<Recipe>>(null);
  const [listWidth, setListWidth] = useState(0);
  const itemWidth = listWidth > 0 ? (listWidth - spacing.md) / 2 : 0;

  useEffect(() => {
    listRef.current?.scrollToOffset({ offset: 0, animated: false });
  }, [listResetKey]);

  const handleLayout = (event: LayoutChangeEvent) => {
    const width = event.nativeEvent.layout.width;
    if (width > 0 && width !== listWidth) setListWidth(width);
  };

  return (
    <FlatList
      ref={listRef}
      testID="recipe-grid"
      onLayout={handleLayout}
      data={recipes as Recipe[]}
      keyExtractor={(item) => item.id}
      numColumns={2}
      refreshControl={refreshControl}
      columnWrapperStyle={styles.row}
      contentContainerStyle={styles.content}
      showsVerticalScrollIndicator={false}
      renderItem={({ item }) => (
        <RecipeCard
          recipe={item}
          onPress={() => router.push({ pathname: '/recipe/[id]', params: { id: item.id } })}
          style={itemWidth > 0 ? { width: itemWidth } : styles.cell}
        />
      )}
      ListEmptyComponent={<EmptyState title={emptyTitle} message={emptyMessage} />}
    />
  );
}

const styles = StyleSheet.create({
  row: { gap: spacing.md },
  content: { gap: spacing.md, paddingBottom: spacing.xl },
  cell: { flex: 1 },
});
