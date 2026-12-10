import { FlatList, StyleSheet } from 'react-native';
import { router } from 'expo-router';
import { EmptyState } from '@/design-system/components';
import { spacing } from '@/design-system/tokens';
import type { DemoRecipe } from '../data/demo-recipes';
import { RecipeCard } from './RecipeCard';

export interface RecipeGridProps {
  recipes: readonly DemoRecipe[];
  /** Empty-state copy when the list has nothing to show. */
  emptyTitle: string;
  emptyMessage: string;
}

/**
 * Two-column recipe grid. FlatList keeps long collections performant;
 * the single-direction list avoids nested same-axis virtualization —
 * the category row above it scrolls horizontally.
 */
export function RecipeGrid({ recipes, emptyTitle, emptyMessage }: RecipeGridProps) {
  return (
    <FlatList
      data={recipes as DemoRecipe[]}
      keyExtractor={(item) => item.id}
      numColumns={2}
      columnWrapperStyle={styles.row}
      contentContainerStyle={styles.content}
      showsVerticalScrollIndicator={false}
      renderItem={({ item }) => (
        <RecipeCard
          recipe={item}
          onPress={() => router.push({ pathname: '/recipe/[id]', params: { id: item.id } })}
          style={styles.cell}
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
