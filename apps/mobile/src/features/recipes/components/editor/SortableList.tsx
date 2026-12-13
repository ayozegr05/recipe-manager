import { useEffect, useRef, useState, type ReactNode } from 'react';
import {
  StyleSheet,
  Text,
  View,
  type LayoutChangeEvent,
  type ScrollView,
  type StyleProp,
  type ViewStyle,
} from 'react-native';
import { GestureDetector, GestureStateManager, usePanGesture } from 'react-native-gesture-handler';
import Animated, {
  Easing as REasing,
  runOnJS,
  scrollTo,
  useAnimatedReaction,
  useAnimatedRef,
  useAnimatedScrollHandler,
  useAnimatedStyle,
  useFrameCallback,
  useSharedValue,
  withTiming,
  type SharedValue,
} from 'react-native-reanimated';
import type { GestureTouchEvent } from 'react-native-gesture-handler';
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
/** Neighbor shift animation — quick enough to track, soft enough to read. */
const NEIGHBOR_MS = 170;
/**
 * Dead-band around a slot boundary: the drop target only changes once
 * the dragged center crossed the boundary by this much. Without it a
 * finger hovering exactly on a boundary flips the target every frame
 * and the neighbor rows stutter back and forth.
 */
const HYSTERESIS_PX = 4;
/** Ease used to land the floating row into its slot on release. */
const SETTLE_MS = 120;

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
  'worklet';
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
  'worklet';
  const min = -tops[index];
  const last = heights.length - 1;
  const max = tops[last] + heights[last] - tops[index] - heights[index];
  const clamped = Math.min(Math.max(dy, min), max);
  // Normalize -0 to 0 (Math.max keeps -0 when min is -0).
  return clamped === 0 ? 0 : clamped;
}

/**
 * Auto-scroll speed for a pointer at `relY` inside a viewport of
 * `viewportHeight` — progressive: it ramps linearly from 0 to
 * AUTO_SCROLL_PX across each edge zone and stays 0 in the middle.
 */
export function autoScrollSpeed(relY: number, viewportHeight: number): number {
  'worklet';
  if (relY < EDGE_ZONE) return -AUTO_SCROLL_PX * (1 - relY / EDGE_ZONE);
  if (relY > viewportHeight - EDGE_ZONE) {
    return AUTO_SCROLL_PX * (1 - (viewportHeight - relY) / EDGE_ZONE);
  }
  return 0;
}

/** Auto-scroll can never push content past its real extent. */
export function clampScrollY(y: number, contentHeight: number, viewportHeight: number): number {
  'worklet';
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

interface DragShared {
  /** -1 while idle; the armed/dragged row index while dragging. */
  index: SharedValue<number>;
  /** Current drop slot (hysteresis-filtered). */
  target: SharedValue<number>;
  /** Dragged row translateY — written every frame on the UI thread. */
  translate: SharedValue<number>;
  /** Pan translation since touch-down. */
  gestureDy: SharedValue<number>;
  /** Real scroll offset — single source of truth (scroll handler). */
  scroll: SharedValue<number>;
  /** Scroll offset captured when the drag armed. */
  scroll0: SharedValue<number>;
  /** Last pointer absolute Y (auto-scroll zones). */
  pointerY: SharedValue<number>;
  /** Viewport window metrics captured at arm time. */
  wrapPageY: SharedValue<number>;
  wrapHeight: SharedValue<number>;
  /** Real scrollable content height. */
  contentHeight: SharedValue<number>;
  /** Row geometry — parallel arrays, synced on layout/data changes. */
  tops: SharedValue<number[]>;
  heights: SharedValue<number[]>;
  /** Pan actually activated (vs merely armed). */
  active: SharedValue<boolean>;
  /** Activation already requested to the gesture state manager. */
  activateRequested: SharedValue<boolean>;
  /** DEBUG: last auto-scroll offset COMMANDED (vs scroll, the reported one). */
  scrollCmd: SharedValue<number>;
  /** DEBUG: drop target before the hysteresis filter. */
  rawTarget: SharedValue<number>;
}

interface DragState<T> {
  index: number;
  /** Row top inside the viewport when the drag armed (tops − scroll). */
  armTop: number;
  item: T | null;
}

interface SortableRowProps {
  index: number;
  shared: DragShared;
  zIndex: number;
  elevation: number;
  onLayout: (e: LayoutChangeEvent) => void;
  children: ReactNode;
}

/**
 * One row of the list. Its translateY is DERIVED on the UI thread from
 * the shared drag state — the dragged row reads `translate`, neighbors
 * read a per-row shift that eases to the offset their slot implies.
 * Because the offset is re-derived whenever (index, target) changes and
 * snaps to 0 when no drag is armed, stale offsets cannot survive a drop:
 * rows can never be left at a half-animated or wrong position.
 */
function SortableRow({ index, shared, zIndex, elevation, onLayout, children }: SortableRowProps) {
  const shift = useSharedValue(0);
  const desired = useSharedValue(0);
  useAnimatedReaction(
    () => shared.index.value * 10000 + shared.target.value * 100 + index,
    () => {
      'worklet';
      const d = shared.index.value;
      const t = shared.target.value;
      const dragH = d >= 0 ? (shared.heights.value[d] ?? 0) : 0;
      const next =
        d < 0 || index === d
          ? 0
          : index > d && index <= t
            ? -dragH // make room on the drop side
            : index >= t && index < d
              ? dragH
              : 0;
      if (next === desired.value) return;
      desired.value = next;
      // Instant settle on drop/cancel; eased shift while dragging.
      shift.value =
        d < 0 ? 0 : withTiming(next, { duration: NEIGHBOR_MS, easing: REasing.out(REasing.quad) });
    },
  );
  const style = useAnimatedStyle(() => ({
    // The dragged row renders as a floating overlay outside the
    // ScrollView — its slot here stays as an invisible placeholder that
    // shifted neighbors slide over; the visible gap opens at the target.
    opacity: index === shared.index.value ? 0 : 1,
    transform: [{ translateY: index === shared.index.value ? 0 : shift.value }],
  }));
  return (
    <Animated.View collapsable={false} onLayout={onLayout} style={[style, { zIndex, elevation }]}>
      {children}
    </Animated.View>
  );
}

/**
 * Vertically reorderable list with a bounded long-press drag. Rows are
 * plain siblings inside a single ScrollView — no virtualization (these
 * lists are short) — because a FlatList renders each row in its own
 * cell view, and on Android a translateY inside a cell cannot paint
 * above the sibling cells: the dragged row slid underneath its
 * neighbours and looked detached from the finger.
 *
 * Motion model — everything motion-related runs on the UI thread via
 * RNGH + Reanimated shared values:
 *  - The long-press on the grip ARMS a drag (JS): dragIndex set, rows
 *    lift. The container pan is manualActivation — touches only become
 *    a drag once the arm flag is set, so scrolling and typing stay free.
 *  - Pan updates write gestureDy; the real scroll offset comes from
 *    useAnimatedScrollHandler — one writer, never stale — and the
 *    dragged translate is computed in the same worklet:
 *    finger dy + (scrollNow - scrollAtArm), clamped.
 *  - Neighbor rows derive their shift from (dragIndex, target) in their
 *    own animated reaction and ease with withTiming — no imperative
 *    animation bookkeeping, no residual values across drops.
 *  - Auto-scroll runs in a frame callback on the UI thread: progressive
 *    edge speed, clamped to real content extent, stops at the edge.
 *  - React state only changes at arm/end (zIndex, isDragging, scroll
 *    lock) — never per move frame.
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
  const scrollRef = useAnimatedRef<ScrollView>();
  const heightsRef = useRef(new Map<string, number>());
  const dragRef = useRef<{ index: number } | null>(null);
  const armTopRef = useRef(0);
  const cancelTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  // `drag` exists only to drive render-time concerns (zIndex, isDragging,
  // scroll lock, the floating row) — positions are animated, never state.
  const [drag, setDrag] = useState<DragState<T> | null>(null);
  const dataRef = useRef(data);
  const keyExtractorRef = useRef(keyExtractor);
  dataRef.current = data;
  keyExtractorRef.current = keyExtractor;
  // TEMPORARY instrumentation state — see dbgSample below.
  const dbgRef = useRef({
    frame: 0,
    trFlips: 0,
    tgFlips: 0,
    scBack: 0,
    lastTr: null as number | null,
    lastTg: null as number | null,
    lastSc: null as number | null,
    lastSp: 0,
    lastTrDir: 1,
    lines: [] as string[],
  });
  const wrapYRef = useRef(0);
  const [, setDbgTick] = useState(0);

  const shared: DragShared = {
    index: useSharedValue(-1),
    target: useSharedValue(-1),
    translate: useSharedValue(0),
    gestureDy: useSharedValue(0),
    scroll: useSharedValue(0),
    scroll0: useSharedValue(0),
    pointerY: useSharedValue(0),
    wrapPageY: useSharedValue(0),
    wrapHeight: useSharedValue(0),
    contentHeight: useSharedValue(0),
    tops: useSharedValue<number[]>([]),
    heights: useSharedValue<number[]>([]),
    active: useSharedValue(false),
    activateRequested: useSharedValue(false),
    scrollCmd: useSharedValue(0),
    rawTarget: useSharedValue(-1),
  };

  /** Rebuild the parallel tops/heights arrays from data + measurements. */
  const syncGeometry = () => {
    const tops: number[] = [];
    const heights: number[] = [];
    let acc = 0;
    for (const item of dataRef.current) {
      tops.push(acc);
      const h = heightsRef.current.get(keyExtractorRef.current(item)) ?? FALLBACK_EXTENT;
      heights.push(h);
      acc += h;
    }
    shared.tops.value = tops;
    shared.heights.value = heights;
  };
  const syncGeometryRef = useRef(syncGeometry);
  syncGeometryRef.current = syncGeometry;

  // The list IS the page's scroll surface on the steps that host it, so
  // it registers as the layout's scroller for focus reveal.
  const register = kb?.registerScroller;
  useEffect(() => {
    register?.({
      scrollTo: (y) => scrollRef.current?.scrollTo?.({ y, animated: false }),
      getOffset: () => shared.scroll.value,
    });
    return () => register?.(null);
  }, [register]);

  // Any pending cancel timeout dies with the component.
  useEffect(
    () => () => {
      if (cancelTimerRef.current) clearTimeout(cancelTimerRef.current);
    },
    [],
  );

  // Geometry stays fresh if the data changes outside a drag (add/remove
  // row); mid-drag it is already synced at arm time.
  useEffect(() => {
    syncGeometryRef.current();
  }, [data]);

  /**
   * Single writer for the dragged translate + drop target — runs on the
   * UI thread. Called by pan updates and the auto-scroll frame callback;
   * whoever fires last, the same formula runs: finger dy plus the scroll
   * delta accumulated since arm, clamped to the list bounds.
   */
  const applyDragPosition = () => {
    'worklet';
    const i = shared.index.value;
    if (i < 0) return;
    const tops = shared.tops.value;
    const heights = shared.heights.value;
    if (i >= tops.length) return;
    const translate = clampTranslate(
      tops,
      heights,
      i,
      // Compensate with the COMMANDED offset, not the reported one:
      // scrollTo commands and this transform land in the same vsync,
      // while the reported offset always trails by one frame — mixing
      // the two renders the row `speed` px off and visibly stutters.
      shared.gestureDy.value + (shared.scrollCmd.value - shared.scroll0.value),
    );
    shared.translate.value = translate;
    const next = computeDropIndex(tops, heights, i, translate);
    shared.rawTarget.value = next;
    const cur = shared.target.value;
    if (next !== cur) {
      // Re-target only once the center is firmly across the boundary —
      // hovering exactly on it must not flip the target every frame.
      const center = tops[i] + translate + heights[i] / 2;
      const crossed =
        next > cur ? center - tops[next] > HYSTERESIS_PX : tops[cur] - center > HYSTERESIS_PX;
      if (crossed) shared.target.value = next;
    }
  };

  const scrollHandler = useAnimatedScrollHandler((e) => {
    'worklet';
    shared.scroll.value = e.contentOffset.y;
    // Resync safeguard: if the painted offset ever diverges far from
    // what was commanded (native clamp, dropped command), adopt the
    // real value — otherwise the row would drift away from the finger.
    if (shared.active.value && Math.abs(e.contentOffset.y - shared.scrollCmd.value) > 24) {
      shared.scrollCmd.value = e.contentOffset.y;
    }
  });

  // Auto-scroll ticks on the UI thread, once per frame while the pan is
  // active — a held finger near an edge scrolls progressively and the
  // dragged row tracks the moving content in the same frame.
  useFrameCallback(() => {
    'worklet';
    if (!shared.active.value) return;
    const speed = autoScrollSpeed(
      shared.pointerY.value - shared.wrapPageY.value,
      shared.wrapHeight.value,
    );
    if (speed === 0) return;
    const next = clampScrollY(
      shared.scrollCmd.value + speed,
      shared.contentHeight.value,
      shared.wrapHeight.value,
    );
    if (next === shared.scrollCmd.value) return;
    shared.scrollCmd.value = next;
    scrollTo(scrollRef, 0, next, false);
    applyDragPosition();
  });

  // TEMPORARY instrumentation — samples every motion variable once per
  // frame while a drag is armed, so device recordings reveal which one
  // oscillates. Removed once the root cause is confirmed.
  const dbgSample = (s: {
    dy: number;
    sc: number;
    cmd: number;
    tr: number;
    tg: number;
    rt: number;
    py: number;
  }) => {
    const d = dbgRef.current;
    const f = ++d.frame;
    const rel = s.py - wrapYRef.current;
    const prevTr = d.lastTr;
    if (prevTr != null && Math.abs(s.tr - prevTr) > 0.5 && (s.tr - prevTr) * d.lastTrDir < 0)
      d.trFlips++;
    if (prevTr != null && Math.abs(s.tr - prevTr) > 0.5) d.lastTrDir = Math.sign(s.tr - prevTr);
    if (s.tg !== d.lastTg && d.lastTg != null) d.tgFlips++;
    if (d.lastSc != null && s.sc < d.lastSc - 0.5 && d.lastSp >= 0) d.scBack++;
    if (d.lastSc != null && s.sc > d.lastSc + 0.5 && d.lastSp < 0) d.scBack++;
    d.lastTr = s.tr;
    d.lastTg = s.tg;
    d.lastSc = s.sc;
    d.lastSp = s.cmd - s.sc;
    d.lines.push(
      `f${f} dy${s.dy.toFixed(1)} sc${s.sc.toFixed(0)} cmd${s.cmd.toFixed(0)} tr${s.tr.toFixed(
        1,
      )} tg${s.tg} rt${s.rt} rel${rel.toFixed(0)}`,
    );
    if (d.lines.length > 8) d.lines.shift();
    setDbgTick((c) => c + 1);
  };

  useFrameCallback(() => {
    'worklet';
    if (shared.index.value < 0) return;
    runOnJS(dbgSample)({
      dy: shared.gestureDy.value,
      sc: shared.scroll.value,
      cmd: shared.scrollCmd.value,
      tr: shared.translate.value,
      tg: shared.target.value,
      rt: shared.rawTarget.value,
      py: shared.pointerY.value,
    });
  });

  const resetShared = () => {
    'worklet';
    shared.active.value = false;
    shared.activateRequested.value = false;
    shared.index.value = -1;
    shared.target.value = -1;
    shared.translate.value = 0;
    shared.gestureDy.value = 0;
  };

  /**
   * Idempotent drag end. `commit` means the gesture deactivated normally
   * — apply the drop; otherwise (cancel, termination, press-out without
   * activation) the list simply settles back.
   */
  const endDrag = (from: number, to: number, commit: boolean) => {
    if (dragRef.current == null) return;
    dragRef.current = null;
    setDrag(null);
    if (commit && to !== from) onReorder(from, to);
  };
  const endDragRef = useRef(endDrag);
  endDragRef.current = endDrag;

  /**
   * Landing path for every drag end: the floating row eases to its slot
   * (or back home on cancel), then the shared state resets and — on a
   * committed drop — the reorder fires. Keeping this on JS makes the
   * timer bookkeeping trivial; the row's visual position rides
   * `gestureDy`, which nothing else writes once the gesture finalized.
   */
  const settleTo = (from: number, to: number, commit: boolean) => {
    if (cancelTimerRef.current) clearTimeout(cancelTimerRef.current);
    const tops = shared.tops.value;
    const slotTop = (tops[to] ?? tops[from] ?? 0) - shared.scrollCmd.value;
    shared.gestureDy.value = withTiming(slotTop - armTopRef.current, { duration: SETTLE_MS });
    cancelTimerRef.current = setTimeout(() => {
      resetShared();
      endDragRef.current(from, to, commit);
    }, SETTLE_MS + 40);
  };
  const settleToRef = useRef(settleTo);
  settleToRef.current = settleTo;

  const beginDrag = (index: number) => {
    kb?.viewportRef?.current?.measureInWindow?.((_x, y, _w, h) => {
      shared.wrapPageY.value = y;
      shared.wrapHeight.value = h;
      wrapYRef.current = y;
    });
    syncGeometryRef.current();
    const armTop = (shared.tops.value[index] ?? 0) - shared.scroll.value;
    armTopRef.current = armTop;
    dragRef.current = { index };
    shared.gestureDy.value = 0;
    shared.translate.value = 0;
    shared.pointerY.value = 0;
    shared.active.value = false;
    shared.activateRequested.value = false;
    shared.scroll0.value = shared.scroll.value;
    shared.scrollCmd.value = shared.scroll.value;
    shared.target.value = index;
    shared.rawTarget.value = index;
    shared.index.value = index;
    dbgRef.current = {
      frame: 0,
      trFlips: 0,
      tgFlips: 0,
      scBack: 0,
      lastTr: null,
      lastTg: null,
      lastSc: null,
      lastSp: 0,
      lastTrDir: 1,
      lines: [],
    };
    setDrag({ index, armTop, item: dataRef.current[index] ?? null });
  };

  const pan = usePanGesture({
    // Touches only become a drag once a grip long-press armed one —
    // taps, edits and scroll swipes stay free (manual activation means
    // the handler waits in BEGAN and never claims touches by itself).
    manualActivation: true,
    onTouchesMove: (e: GestureTouchEvent) => {
      'worklet';
      if (!shared.activateRequested.value && shared.index.value >= 0) {
        shared.activateRequested.value = true;
        GestureStateManager.activate(e.handlerTag);
      }
    },
    onActivate: () => {
      'worklet';
      shared.active.value = true;
      // Freshest possible scroll origin — measured at activation, not arm.
      shared.scroll0.value = shared.scrollCmd.value;
    },
    onUpdate: (e) => {
      'worklet';
      shared.gestureDy.value = e.translationY;
      shared.pointerY.value = e.absoluteY;
      applyDragPosition();
    },
    onFinalize: (e) => {
      'worklet';
      const i = shared.index.value;
      const wasActive = shared.active.value;
      if (i < 0) {
        resetShared();
        return;
      }
      const commit = wasActive && !e.canceled;
      // Final target without the hysteresis dead-band — the drop lands
      // exactly where the math puts it.
      const t = commit
        ? computeDropIndex(shared.tops.value, shared.heights.value, i, shared.translate.value)
        : i;
      // The floating row eases to its slot, then the shared state resets
      // and the reorder commits — all on the JS side via settleTo.
      runOnJS(settleToRef.current)(i, t, commit);
    },
  });

  /**
   * Press-out fallback: a release that never activated the pan leaves a
   * BEGAN handler whose finalize may not deliver — give the just-fired
   * activation a couple of frames to propagate, then cancel if the drag
   * is still armed but idle.
   */
  const onDragEndFallback = () => {
    if (cancelTimerRef.current) clearTimeout(cancelTimerRef.current);
    cancelTimerRef.current = setTimeout(() => {
      if (dragRef.current != null && !shared.active.value) {
        settleToRef.current(dragRef.current.index, dragRef.current.index, false);
      }
    }, 32);
  };

  /**
   * The floating row's only driver: the raw pan translation. It lives
   * OUTSIDE the ScrollView so no scroll compensation ever feeds its
   * position — the previous in-content translate had to offset the
   * painted scroll, and when that compensation landed in a different
   * native frame than the scroll offset itself the row visibly strobed.
   * During the settle animation `gestureDy` is eased to the slot.
   */
  const overlayStyle = useAnimatedStyle(() => ({
    transform: [{ translateY: shared.gestureDy.value }],
  }));

  return (
    <GestureDetector gesture={pan}>
      <View ref={kb?.viewportRef} collapsable={false} style={styles.viewport} testID={testID}>
        <Animated.ScrollView
          ref={scrollRef}
          scrollEnabled={drag == null && !kb?.scrollLocked}
          keyboardShouldPersistTaps="handled"
          // No virtualization: keep transformed rows mounted and painted.
          removeClippedSubviews={false}
          onScroll={scrollHandler}
          onContentSizeChange={(_w, h) => {
            shared.contentHeight.value = h;
          }}
          contentContainerStyle={contentContainerStyle}
          testID={`${testID}-scroll`}
        >
          {header}
          {data.map((item, index) => {
            const key = keyExtractor(item);
            const isDragging = drag?.index === index;
            return (
              <SortableRow
                key={key}
                index={index}
                shared={shared}
                zIndex={isDragging ? 10 : 0}
                elevation={isDragging ? 4 : 0}
                onLayout={(e) => {
                  const h = e.nativeEvent.layout.height;
                  if (h > 0) {
                    heightsRef.current.set(key, h);
                    syncGeometryRef.current();
                  }
                }}
              >
                {renderItem(item, index, {
                  isDragging,
                  onDragStart: () => beginDrag(index),
                  onDragEnd: onDragEndFallback,
                })}
              </SortableRow>
            );
          })}
          {footer}
        </Animated.ScrollView>
        {drag != null && drag.item != null && (
          <Animated.View
            pointerEvents="none"
            style={[styles.dragOverlay, { top: drag.armTop }, overlayStyle]}
            testID={`${testID}-overlay`}
          >
            {renderItem(drag.item, drag.index, {
              isDragging: true,
              onDragStart: () => {},
              onDragEnd: () => {},
            })}
          </Animated.View>
        )}
        {drag != null && (
          <View pointerEvents="none" style={styles.debugOverlay}>
            <Text style={styles.debugText}>
              {`trFlips:${dbgRef.current.trFlips} tgFlips:${dbgRef.current.tgFlips} scBack:${dbgRef.current.scBack}`}
            </Text>
            {dbgRef.current.lines.map((l) => (
              <Text key={l} style={styles.debugText}>
                {l}
              </Text>
            ))}
          </View>
        )}
      </View>
    </GestureDetector>
  );
}

const styles = StyleSheet.create({
  viewport: { flex: 1 },
  dragOverlay: {
    position: 'absolute',
    left: 0,
    right: 0,
    zIndex: 30,
    elevation: 8,
  },
  debugOverlay: {
    position: 'absolute',
    top: 4,
    left: 4,
    right: 4,
    padding: 6,
    backgroundColor: 'rgba(0,0,0,0.75)',
    borderRadius: 6,
  },
  debugText: {
    color: '#7fff7f',
    fontSize: 10,
    fontFamily: 'monospace',
  },
});
