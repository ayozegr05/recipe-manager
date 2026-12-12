import type { ReactElement, ReactNode } from 'react';
import { View } from 'react-native';

interface MockItemInfo<T> {
  item: T;
  index: number;
  isActive: boolean;
  onDragStart: () => void;
  onDragEnd: () => void;
}

interface MockProps<T> {
  data: T[];
  keyExtractor: (item: T, index: number) => string;
  renderItem: (info: MockItemInfo<T>) => ReactElement | null;
  ListHeaderComponent?: ReactNode;
  ListFooterComponent?: ReactNode;
  ItemSeparatorComponent?: () => ReactElement | null;
  onReordered?: (from: number, to: number) => void;
}

/**
 * Jest stand-in for react-native-draglist: renders header, rows and
 * footer statically. The gesture itself is native/JS-responder driven
 * and is only verifiable on a device; tests drive `onReordered` through
 * `lastDragListProps()` and the accessibility actions.
 */
export default function MockDragList<T>(props: MockProps<T>) {
  // Shared through globalThis so tests can read it regardless of how the
  // mock module instance was resolved (see src/test-utils/draglist.ts).
  (globalThis as { __lastDragListProps?: unknown }).__lastDragListProps = props;
  return (
    <View>
      {props.ListHeaderComponent}
      {props.data.map((item, index) => (
        <View key={props.keyExtractor(item, index)}>
          {props.renderItem({
            item,
            index,
            isActive: false,
            onDragStart: jest.fn(),
            onDragEnd: jest.fn(),
          })}
        </View>
      ))}
      {props.ListFooterComponent}
    </View>
  );
}
