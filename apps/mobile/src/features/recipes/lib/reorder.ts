/** Immutable move: the element at `from` lands at `to`. */
export function moveItem<T>(list: readonly T[], from: number, to: number): T[] {
  const next = [...list];
  const [item] = next.splice(from, 1);
  next.splice(to, 0, item);
  return next;
}

/**
 * Move the item with this `id` one slot; returns the reordered list, or
 * `null` when the move cannot be accepted — unknown/stale id, or the
 * item already sits at the list edge. Callers announcing a resulting
 * position to assistive tech must treat `null` as "stay silent".
 */
export function reorderById<T extends { id: string }>(
  list: readonly T[],
  id: string,
  direction: -1 | 1,
): T[] | null {
  const index = list.findIndex((i) => i.id === id);
  const target = index + direction;
  if (index < 0 || target < 0 || target >= list.length) return null;
  return moveItem(list, index, target);
}
