/** Props of the most recently rendered (mocked) DragList. */
export function lastDragListProps(): {
  onReordered: (from: number, to: number) => void;
} {
  const props = (globalThis as { __lastDragListProps?: unknown }).__lastDragListProps;
  if (!props) throw new Error('No DragList has been rendered');
  return props as { onReordered: (from: number, to: number) => void };
}
