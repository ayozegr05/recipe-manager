/**
 * Jest stand-in for react-native-gesture-handler (v3 hook API).
 * `usePanGesture` stores its config on `__gestureRegistry.pan` so tests
 * can drive the gesture pipeline directly:
 *   pan().onTouchesMove(evt) → pan().onActivate(evt) →
 *   pan().onUpdate(evt)* → pan().onFinalize({ canceled })
 */
import * as React from 'react';
import { View, type StyleProp, type ViewStyle } from 'react-native';

export const __gestureRegistry = {
  pan: null as Record<string, unknown> | null,
  longPress: null as Record<string, unknown> | null,
};

export function usePanGesture(config: Record<string, unknown>) {
  __gestureRegistry.pan = config;
  return { handlerTag: 1, type: 'PanGestureHandler', config };
}

export function useLongPressGesture(config: Record<string, unknown>) {
  __gestureRegistry.longPress = config;
  return { handlerTag: 2, type: 'LongPressGestureHandler', config };
}

export function GestureDetector({ children }: { children?: React.ReactNode }) {
  return React.createElement(React.Fragment, null, children);
}

export function GestureHandlerRootView({
  children,
  style,
}: {
  children?: React.ReactNode;
  style?: StyleProp<ViewStyle>;
}) {
  return React.createElement(View, { style }, children);
}

export const GestureStateManager = {
  activate: jest.fn(),
  fail: jest.fn(),
  deactivate: jest.fn(),
};

export const State = {
  UNDETERMINED: 0,
  FAILED: 1,
  BEGAN: 2,
  CANCELLED: 3,
  ACTIVE: 4,
  END: 5,
};
