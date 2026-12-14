import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type PropsWithChildren,
  type RefObject,
} from 'react';
import {
  FlatList,
  Keyboard,
  Platform,
  ScrollView,
  StyleSheet,
  TextInput,
  View,
  type HostInstance,
  type NativeScrollEvent,
  type NativeSyntheticEvent,
  type ScrollViewInstance,
  type ScrollViewProps,
  type StyleProp,
  type ViewStyle,
} from 'react-native';
import { spacing } from '@/design-system/tokens';

/** Minimal scroll surface the layout needs to bring a field into view. */
export interface ScrollerHandle {
  scrollTo: (offsetY: number) => void;
  getOffset: () => number;
}

interface KeyboardAvoidanceValue {
  /** Wrapper around the scrolling surface — its window rect is the visible region. */
  viewportRef: RefObject<HostInstance | null>;
  /** Scroll the currently focused input into the visible region. */
  reveal: () => void;
  registerScroller: (handle: ScrollerHandle | null) => void;
  /** While true the form's own ScrollView ignores gestures (drag in progress). */
  scrollLocked: boolean;
  setScrollLocked: (locked: boolean) => void;
}

const KeyboardAvoidanceContext = createContext<KeyboardAvoidanceValue | null>(null);

/** Null outside a KeyboardAvoidingLayout — consumers degrade to no-ops. */
export function useKeyboardAvoidance(): KeyboardAvoidanceValue | null {
  return useContext(KeyboardAvoidanceContext);
}

/**
 * Registers a FlatList-style scroller (e.g. a DragList page) with the
 * surrounding layout so focused inputs inside it can be revealed.
 */
export function useListScroller<T>() {
  const kb = useKeyboardAvoidance();
  const listRef = useRef<FlatList<T>>(null);
  const offsetRef = useRef(0);
  const register = kb?.registerScroller;

  useEffect(() => {
    register?.({
      scrollTo: (y) => listRef.current?.scrollToOffset({ offset: y, animated: false }),
      getOffset: () => offsetRef.current,
    });
    return () => register?.(null);
  }, [register]);

  const onScroll = useCallback((e: NativeSyntheticEvent<NativeScrollEvent>) => {
    offsetRef.current = e.nativeEvent.contentOffset.y;
  }, []);

  return { viewportRef: kb?.viewportRef, listRef, onScroll };
}

/** Focus-time hook for inputs: reveals the focused field inside the layout. */
export function useFocusReveal(): (() => void) | undefined {
  return useContext(KeyboardAvoidanceContext)?.reveal;
}

const REVEAL_DELAY_MS = 60;

/** Bottom padding needed so the container clears the keyboard (window coords). */
export function computeKeyboardOverlap(
  container: { y: number; height: number },
  keyboardTop: number,
): number {
  return Math.max(0, container.y + container.height - keyboardTop);
}

/**
 * Scroll delta that brings a focused input fully into the viewport with
 * a margin, never pushing its top out of view (very tall inputs).
 */
export function computeRevealDelta(
  viewport: { y: number; height: number },
  input: { y: number; height: number },
  margin: number = spacing.lg,
): number {
  let delta = 0;
  if (input.y + input.height + margin > viewport.y + viewport.height) {
    delta = input.y + input.height + margin - (viewport.y + viewport.height);
  }
  if (input.y - delta < viewport.y + margin) delta = input.y - (viewport.y + margin);
  return delta;
}

export interface KeyboardAvoidingLayoutProps extends PropsWithChildren {
  style?: StyleProp<ViewStyle>;
}

/**
 * Keyboard-aware container. The keyboard overlap is measured against the
 * real window geometry (so it works with edge-to-edge Android windows
 * that no longer resize, and does nothing extra when the window does
 * resize), padding the bottom of the container so pinned footers and the
 * scroll surface stay above the keyboard. A constant spacing.md gutter
 * keeps bottom chrome (nav rows, pinned add bars, sheet buttons) clear
 * of the system navigation area — one place for every screen on the
 * layout. `reveal` then scrolls the focused input into the visible
 * region — no device-specific offsets.
 */
export function KeyboardAvoidingLayout({ children, style }: KeyboardAvoidingLayoutProps) {
  const containerRef = useRef<HostInstance>(null);
  const viewportRef = useRef<HostInstance>(null);
  const scrollerRef = useRef<ScrollerHandle | null>(null);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [overlap, setOverlap] = useState(0);
  const [scrollLocked, setScrollLocked] = useState(false);

  const registerScroller = useCallback((handle: ScrollerHandle | null) => {
    scrollerRef.current = handle;
  }, []);

  const reveal = useCallback(() => {
    if (timerRef.current) clearTimeout(timerRef.current);
    timerRef.current = setTimeout(() => {
      const input = TextInput.State?.currentlyFocusedInput?.();
      const viewport = viewportRef.current;
      const scroller = scrollerRef.current;
      if (!input || !viewport || !scroller) return;
      viewport.measureInWindow((_vx, vy, _vw, vh) => {
        input.measureInWindow((_ix, iy, _iw, ih) => {
          const delta = computeRevealDelta({ y: vy, height: vh }, { y: iy, height: ih });
          if (delta !== 0) scroller.scrollTo(Math.max(0, scroller.getOffset() + delta));
        });
      });
    }, REVEAL_DELAY_MS);
  }, []);

  useEffect(() => {
    const ios = Platform.OS === 'ios';
    const show = Keyboard.addListener(ios ? 'keyboardWillChangeFrame' : 'keyboardDidShow', (e) => {
      containerRef.current?.measureInWindow((_x, y, _w, h) => {
        setOverlap(computeKeyboardOverlap({ y, height: h }, e.endCoordinates.screenY));
      });
    });
    const hide = Keyboard.addListener(ios ? 'keyboardWillHide' : 'keyboardDidHide', () =>
      setOverlap(0),
    );
    return () => {
      show.remove();
      hide.remove();
      if (timerRef.current) clearTimeout(timerRef.current);
    };
  }, []);

  // Once the padding has been applied the viewport shrank — re-reveal.
  useEffect(() => {
    if (overlap > 0) reveal();
  }, [overlap, reveal]);

  const value = useMemo<KeyboardAvoidanceValue>(
    () => ({ viewportRef, reveal, registerScroller, scrollLocked, setScrollLocked }),
    [reveal, registerScroller, scrollLocked],
  );

  return (
    <KeyboardAvoidanceContext.Provider value={value}>
      <View
        ref={containerRef}
        collapsable={false}
        style={[styles.container, { paddingBottom: overlap + spacing.md }, style]}
      >
        {children}
      </View>
    </KeyboardAvoidanceContext.Provider>
  );
}

/**
 * ScrollView that registers itself with the surrounding layout: tracks
 * its offset for `reveal`, takes part in the viewport measurement and
 * honors the drag-time scroll lock. Works as a plain ScrollView outside
 * a KeyboardAvoidingLayout.
 */
export interface KeyboardScrollViewProps extends ScrollViewProps {
  /** Style of the measured wrapper; default fills the available space. */
  viewportStyle?: StyleProp<ViewStyle>;
}

export function KeyboardScrollView({
  onScroll,
  scrollEnabled,
  viewportStyle,
  ...rest
}: KeyboardScrollViewProps) {
  const kb = useKeyboardAvoidance();
  const ref = useRef<ScrollViewInstance>(null);
  const offsetRef = useRef(0);
  const register = kb?.registerScroller;

  useEffect(() => {
    register?.({
      scrollTo: (y) => ref.current?.scrollTo({ y, animated: false }),
      getOffset: () => offsetRef.current,
    });
    return () => register?.(null);
  }, [register]);

  return (
    <View ref={kb?.viewportRef} collapsable={false} style={[styles.container, viewportStyle]}>
      <ScrollView
        {...rest}
        ref={ref}
        scrollEnabled={(scrollEnabled ?? true) && !kb?.scrollLocked}
        scrollEventThrottle={16}
        keyboardShouldPersistTaps="handled"
        onScroll={(e) => {
          offsetRef.current = e.nativeEvent.contentOffset.y;
          onScroll?.(e);
        }}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1 },
});
