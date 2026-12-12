import { useEffect, useRef, useState, type ReactNode } from 'react';
import {
  PanResponder,
  ScrollView,
  StyleSheet,
  View,
  type ScrollViewInstance,
  type StyleProp,
  type ViewStyle,
} from 'react-native';
import { useKeyboardAvoidance } from '@/design-system/components';

/**
 * Row extent used until a real measurement arrives (e.g. in tests where
 * Yoga layout never runs).
 */
const FALLBACK_EXTENT = 64;
/** Distance from the viewport top/bottom that triggers auto-scroll. */
const EDGE_ZONE = 72;
/** Max auto-scroll speed in px per frame. */
const AUTO_SCROLL_PX = 14;

/**
 * Drop slot for a vertical drag, from cumulative tops and per-row
 * extents. The dragged item crosses into slot j once its center passes
 * the boundary between rows j-1 and j (at tops[j], extents include
 * their own gaps). Boundary crossing — not midpoint — so the first and
 * last slots stay reachable at the clamped edges.
 */
export function computeDropIndex(
  tops: number[],
  heights: number[],
  fromIndex: number,
  translate: number,
): number {
  const center = tops[fromIndex] + translate + heights[fromIndex] / 2;
  let target = 0;
  for (let j = 1; j < tops.length; j++) {
    if (tops[j] < center) target++;
  }
  return target;
}

/** Clamped translation so the dragged row never leaves the list. */
export function clampTranslate(
  tops: number[],
  heights: number[],
  index: number,
  dy: number,
): number {
  const min = -tops[index];
  const last = heights.length - 1;
  const max = tops[last] + heights[last] - tops[index] - heights[index];
  const clamped = Math.min(Math.max(dy, min), max);
  // Normalize -0 to 0 (Math.max keeps -0 when min is -0).
  return clamped === 0 ? 0 : clamped;
}

/**
 * Auto-scroll speed for a pointer at `relY` inside a viewport of
 * `viewportHeight` — proportional inside the edge zones, zero elsewhere.
 */
export function autoScrollSpeed(relY: number, viewportHeight: number): number {
  if (relY < EDGE_ZONE) return -AUTO_SCROLL_PX * (1 - relY / EDGE_ZONE);
  if (relY > viewportHeight - EDGE_ZONE) {
    return AUTO_SCROLL_PX * (1 - (viewportHeight - relY) / EDGE_ZONE);
  }
  return 0;
}

/** Auto-scroll can never push content past its real extent. */
export function clampScrollY(y: number, contentHeight: number, viewportHeight: number): number {
  const max = Math.max(0, contentHeight - viewportHeight);
  return Math.min(Math.max(y, 0), max);
}

export interface SortableRowDrag {
  isDragging: boolean;
  /** Wire into a DragHandle's onDragStart/onDragEnd. */
  onDragStart: () => void;
  onDragEnd: () => void;
}

export interface SortableListProps<T> {
  data: T[];
  keyExtractor: (item: T) => string;
  renderItem: (item: T, index: number, drag: SortableRowDrag) => ReactNode;
  onReorder: (from: number, to: number) => void;
  header?: ReactNode;
  footer?: ReactNode;
  contentContainerStyle?: StyleProp<ViewStyle>;
  testID?: string;
}

/**
 * Vertically reorderable list with a bounded long-press drag. Rows are
 * plain siblings inside a single ScrollView — no virtualization (these
 * lists are short) — because a FlatList renders each row in its own
 * cell view, and on Android a translateY inside a cell cannot paint
 * above the sibling cells: the dragged row slid underneath its
 * neighbours and looked detached from the finger. Here elevation and
 * zIndex on the row itself order it against the other rows, every row's
 * extent is measured via onLayout (gaps included), the translation is
 * clamped to the list's real bounds, and the drop index comes from
 * boundary crossing — the row can never escape and the result is always
 * a valid index. Auto-scroll kicks in near the viewport edges.
 */
export function SortableList<T>({
  data,
  keyExtractor,
  renderItem,
  onReorder,
  header,
  footer,
  contentContainerStyle,
  testID = 'sortable-list',
}: SortableListProps<T>) {
  const kb = useKeyboardAvoidance();
  const scrollRef = useRef<ScrollViewInstance>(null);
  const scrollPosRef = useRef(0);
  const heightsRef = useRef(new Map<string, number>());
  const wrapRef = useRef<{ pageY: number; height: number }>({ pageY: 0, height: 0 });
  const dragRef = useRef<{
    index: number;
    dy: number;
    scroll0: number;
    gestureDy: number;
    pointerY: number;
  } | null>(null);
  const panActiveRef = useRef(false);
  const edgeRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const contentHeightRef = useRef(0);
  const [drag, setDrag] = useState<{ index: number; dy: number } | null>(null);
  // PanResponder callbacks are created once — they must read the latest
  // data through refs or a later add/remove would leave stale geometry.
  const dataRef = useRef(data);
  const keyExtractorRef = useRef(keyExtractor);
  dataRef.current = data;
  keyExtractorRef.current = keyExtractor;

  // The list IS the page's scroll surface on the steps that host it, so
  // it registers as the layout's scroller for focus reveal.
  const register = kb?.registerScroller;
  useEffect(() => {
    register?.({
      scrollTo: (y) => scrollRef.current?.scrollTo({ y, animated: false }),
      getOffset: () => scrollPosRef.current,
    });
    return () => register?.(null);
  }, [register]);

  const topsOf = () => {
    const tops: number[] = [];
    const heights: number[] = [];
    let acc = 0;
    for (const item of dataRef.current) {
      tops.push(acc);
      const h = heightsRef.current.get(keyExtractorRef.current(item)) ?? FALLBACK_EXTENT;
      heights.push(h);
      acc += h;
    }
    return { tops, heights };
  };

  const stopAutoScroll = () => {
    if (edgeRef.current) {
      clearInterval(edgeRef.current);
      edgeRef.current = null;
    }
  };

  // The auto-scroll interval dies with the component — a late tick on an
  // unmounted list could still mutate refs and warn on setState.
  useEffect(() => stopAutoScroll, []);

  const updateDrag = (dy: number) => {
    const d = dragRef.current;
    if (!d) return;
    d.dy = dy;
    setDrag({ index: d.index, dy });
  };

  const beginDrag = (index: number) => {
    kb?.viewportRef?.current?.measureInWindow?.((_x, y, _w, h) => {
      wrapRef.current = { pageY: y, height: h };
    });
    dragRef.current = {
      index,
      dy: 0,
      scroll0: scrollPosRef.current,
      gestureDy: 0,
      pointerY: 0,
    };
    setDrag({ index, dy: 0 });
  };

  const finishDrag = () => {
    const d = dragRef.current;
    panActiveRef.current = false;
    stopAutoScroll();
    if (d) {
      const { tops, heights } = topsOf();
      const target = computeDropIndex(tops, heights, d.index, d.dy);
      if (target !== d.index) onReorder(d.index, target);
    }
    dragRef.current = null;
    setDrag(null);
  };
  const finishDragRef = useRef(finishDrag);
  finishDragRef.current = finishDrag;

  // A terminated gesture is a CANCEL, not a drop: the system stole the
  // responder mid-drag, so applying the half-finished reorder would
  // surprise. The list just settles back to a consistent resting state.
  const cancelDrag = () => {
    panActiveRef.current = false;
    stopAutoScroll();
    dragRef.current = null;
    setDrag(null);
  };
  const cancelDragRef = useRef(cancelDrag);
  cancelDragRef.current = cancelDrag;

  const autoScrollTick = () => {
    const d = dragRef.current;
    if (!d) return;
    const viewport = wrapRef.current;
    const rel = d.pointerY - viewport.pageY;
    const speed = autoScrollSpeed(rel, viewport.height);
    if (speed === 0) {
      stopAutoScroll();
      return;
    }
    const next = clampScrollY(
      scrollPosRef.current + speed,
      contentHeightRef.current,
      viewport.height,
    );
    scrollPosRef.current = next;
    scrollRef.current?.scrollTo({ y: next, animated: false });
    const { tops, heights } = topsOf();
    updateDrag(clampTranslate(tops, heights, d.index, d.gestureDy + (next - d.scroll0)));
  };

  const ensureAutoScroll = () => {
    if (!edgeRef.current) edgeRef.current = setInterval(autoScrollTick, 16);
  };

  const panResponder = useRef(
    PanResponder.create({
      // Moves only become a drag after a grip long-press armed one —
      // taps, edits and scroll swipes stay free. shouldSet marks the pan
      // active BEFORE the grip's onPressOut fires on the steal.
      onMoveShouldSetPanResponder: (_e, g) => {
        if (dragRef.current != null && Math.abs(g.dy) > 4) {
          panActiveRef.current = true;
          return true;
        }
        return false;
      },
      onPanResponderGrant: () => {
        panActiveRef.current = true;
      },
      onPanResponderMove: (_e, g) => {
        const d = dragRef.current;
        if (!d) return;
        d.pointerY = g.moveY;
        d.gestureDy = g.dy;
        const { tops, heights } = topsOf();
        const translate = clampTranslate(
          tops,
          heights,
          d.index,
          g.dy + (scrollPosRef.current - d.scroll0),
        );
        updateDrag(translate);
        ensureAutoScroll();
      },
      onPanResponderRelease: () => finishDragRef.current(),
      onPanResponderTerminate: () => cancelDragRef.current(),
      onPanResponderTerminationRequest: () => false,
    }),
  ).current;

  const targetIndex = (() => {
    if (drag == null) return -1;
    const { tops, heights } = topsOf();
    return computeDropIndex(tops, heights, drag.index, drag.dy);
  })();
  const dragHeights = drag != null ? topsOf().heights : [];

  return (
    <View
      ref={kb?.viewportRef}
      collapsable={false}
      style={styles.viewport}
      {...panResponder.panHandlers}
      testID={testID}
    >
      <ScrollView
        ref={scrollRef}
        scrollEnabled={drag == null && !kb?.scrollLocked}
        scrollEventThrottle={16}
        keyboardShouldPersistTaps="handled"
        // No virtualization: keep transformed rows mounted and painted.
        removeClippedSubviews={false}
        onScroll={(e) => {
          scrollPosRef.current = e.nativeEvent.contentOffset.y;
          // Auto-scroll moves content under a still finger — recompute.
          const d = dragRef.current;
          if (d != null && panActiveRef.current) {
            const { tops, heights } = topsOf();
            updateDrag(
              clampTranslate(
                tops,
                heights,
                d.index,
                d.gestureDy + (scrollPosRef.current - d.scroll0),
              ),
            );
          }
        }}
        onContentSizeChange={(_w, h) => {
          contentHeightRef.current = h;
        }}
        contentContainerStyle={contentContainerStyle}
      >
        {header}
        {data.map((item, index) => {
          const isDragging = drag?.index === index;
          let offset = 0;
          if (drag != null) {
            if (isDragging) {
              offset = drag.dy;
            } else if (index > drag.index && index <= targetIndex) {
              offset = -dragHeights[drag.index]; // make room on the drop side
            } else if (index >= targetIndex && index < drag.index) {
              offset = dragHeights[drag.index];
            }
          }
          const key = keyExtractor(item);
          return (
            <View
              key={key}
              collapsable={false}
              onLayout={(e) => {
                const h = e.nativeEvent.layout.height;
                if (h > 0) heightsRef.current.set(key, h);
              }}
              style={{
                transform: [{ translateY: offset }],
                zIndex: isDragging ? 10 : 0,
                elevation: isDragging ? 4 : 0,
              }}
            >
              {renderItem(item, index, {
                isDragging,
                onDragStart: () => beginDrag(index),
                // When the pan responder stole the move this release is
                // only a cancel — the real end comes from release.
                onDragEnd: () => {
                  if (!panActiveRef.current) finishDrag();
                },
              })}
            </View>
          );
        })}
        {footer}
      </ScrollView>
    </View>
  );
}

const styles = StyleSheet.create({
  viewport: { flex: 1 },
});
