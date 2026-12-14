import {
  AccessibilityInfo,
  StyleSheet,
  Pressable,
  type AccessibilityActionEvent,
} from 'react-native';
import { GripVertical } from 'lucide-react-native';
import { useI18n } from '@/i18n';
import { useTheme } from '@/design-system/theme/ThemeProvider';
import { iconSizes, iconStrokeWidth, radii, states } from '@/design-system/tokens';
import { useKeyboardAvoidance } from '@/design-system/components';

/** Hold time before a drag starts — short taps and scroll swipes stay free. */
export const DRAG_LONG_PRESS_MS = 200;

export interface ReorderAction {
  name: string;
  label: string;
  /** Returns whether the move was accepted — rejected moves stay silent. */
  onPerform: () => boolean;
  /** Spoken only when the move was accepted — the item's resulting position. */
  announcement?: string;
}

/**
 * Long-press → drag wiring shared by every reorderable list. The drag
 * starts only after a deliberate hold (so it never competes with normal
 * scrolling, typing or taps) and any enclosing form scroll is locked for
 * its duration, preventing the native ScrollView from stealing the
 * gesture mid-drag.
 */
export function useLongPressDrag(onDragStart: () => void, onDragEnd: () => void) {
  const kb = useKeyboardAvoidance();
  return {
    delayLongPress: DRAG_LONG_PRESS_MS,
    onLongPress: () => {
      kb?.setScrollLocked(true);
      onDragStart();
    },
    onPressOut: () => {
      kb?.setScrollLocked(false);
      onDragEnd();
    },
  };
}

/** Accessibility props exposing reorder as TalkBack/VoiceOver custom actions. */
export function reorderAccessibility(actions: ReorderAction[]) {
  return {
    accessibilityActions: actions.map(({ name, label }) => ({ name, label })),
    onAccessibilityAction: (event: AccessibilityActionEvent) => {
      const action = actions.find((a) => a.name === event.nativeEvent.actionName);
      if (!action) return;
      if (action.onPerform() && action.announcement) {
        AccessibilityInfo.announceForAccessibility(action.announcement);
      }
    },
  };
}

export interface DragHandleProps {
  /** Spoken name, e.g. "Reorder step 2". */
  label: string;
  onDragStart: () => void;
  onDragEnd: () => void;
  /** Non-gesture alternatives surfaced as accessibility actions. */
  actions: ReorderAction[];
  testID?: string;
}

/**
 * Visible drag grip (44 dp target). Hold to lift, then drag; the grip
 * highlights while held. Screen-reader users reorder through the custom
 * accessibility actions instead of a gesture.
 */
export function DragHandle({ label, onDragStart, onDragEnd, actions, testID }: DragHandleProps) {
  const { t } = useI18n();
  const { colors } = useTheme();
  const drag = useLongPressDrag(onDragStart, onDragEnd);

  return (
    <Pressable
      {...drag}
      {...reorderAccessibility(actions)}
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityHint={t('recipeEditor.dragHandleHint')}
      style={({ pressed }) => [
        styles.handle,
        pressed && { backgroundColor: colors.surfaceSecondary },
      ]}
      testID={testID}
    >
      {({ pressed }) => (
        <GripVertical
          size={iconSizes.md}
          strokeWidth={iconStrokeWidth}
          color={pressed ? colors.primary : colors.textSecondary}
        />
      )}
    </Pressable>
  );
}

const styles = StyleSheet.create({
  handle: {
    width: states.minTouchTarget,
    height: states.minTouchTarget,
    alignItems: 'center',
    justifyContent: 'center',
    borderRadius: radii.md,
  },
});
