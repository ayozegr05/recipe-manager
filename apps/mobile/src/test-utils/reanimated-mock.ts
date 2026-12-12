/**
 * Jest stand-in for react-native-reanimated: shared values become plain
 * boxes, worklets execute synchronously on JS, and the frame/scroll
 * machinery is exposed through `__reanimatedRegistry` so tests can drive
 * ticks and scroll events deterministically.
 */
import * as React from 'react';
import { ScrollView, View } from 'react-native';

export const __reanimatedRegistry = {
  /** Last callback registered via useFrameCallback (auto-scroll tick). */
  frameCallback: null as null | (() => void),
  /** Handler registered via useAnimatedScrollHandler. */
  scrollHandler: null as null | ((e: { contentOffset: { x: number; y: number } }) => void),
  /** scrollTo() calls from worklets. */
  scrollToCalls: [] as Array<{ x: number; y: number; animated: boolean }>,
};

export function useSharedValue<T>(initial: T) {
  return React.useRef({ value: initial }).current;
}

export function makeMutable<T>(initial: T) {
  return { value: initial };
}

export function useAnimatedStyle(_cb: () => object) {
  return {};
}

export function useAnimatedReaction(
  prepare: () => unknown,
  react: (prepared: unknown, previous: unknown) => void,
) {
  react(prepare(), null);
}

export function useAnimatedScrollHandler(
  handler: (e: { contentOffset: { x: number; y: number } }) => void,
) {
  __reanimatedRegistry.scrollHandler = handler;
  // RN onScroll delivers { nativeEvent: { contentOffset } }; the
  // reanimated handler consumes { contentOffset } — accept either.
  return (
    e:
      | { nativeEvent?: { contentOffset: { x: number; y: number } } }
      | { contentOffset: { x: number; y: number } },
  ) =>
    handler(
      'nativeEvent' in e && e.nativeEvent
        ? e.nativeEvent
        : (e as { contentOffset: { x: number; y: number } }),
    );
}

export function useAnimatedRef<T>() {
  return React.useRef<T | null>(null);
}

export function useFrameCallback(callback: () => void) {
  __reanimatedRegistry.frameCallback = callback;
}

export function scrollTo(_ref: unknown, x: number, y: number, animated: boolean) {
  __reanimatedRegistry.scrollToCalls.push({ x, y, animated });
  // A real scrollTo emits an onScroll which feeds the tracked offset —
  // mirror that so gesture math sees the new offset immediately.
  __reanimatedRegistry.scrollHandler?.({ contentOffset: { x, y } });
}

export function runOnJS<A extends unknown[]>(fn: (...args: A) => void) {
  return (...args: A) => fn(...args);
}

export function withTiming(value: unknown) {
  return value;
}

export function withSpring(value: unknown) {
  return value;
}

export function cancelAnimation() {
  // no-op
}

export const Easing = {
  linear: (t: number) => t,
  quad: (t: number) => t * t,
  out: (f: (t: number) => number) => f,
  inOut: (f: (t: number) => number) => f,
};

export function useReducedMotion() {
  return false;
}

export function measure() {
  return null;
}

const Animated = {
  View,
  ScrollView,
  createAnimatedComponent: (c: unknown) => c,
};

export default Animated;
