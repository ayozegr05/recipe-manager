import { useRef, useState } from 'react';
import {
  Keyboard,
  Modal,
  Pressable,
  ScrollView,
  StyleSheet,
  useWindowDimensions,
  View,
  type HostInstance,
} from 'react-native';
import { Check, ChevronDown } from 'lucide-react-native';
import { useTheme } from '@/design-system/theme/ThemeProvider';
import { iconSizes, iconStrokeWidth, radii, spacing, states } from '@/design-system/tokens';
import { AppText } from './AppText';
import { FieldLabel } from './FieldLabel';

export interface SelectOption {
  value: string;
  label: string;
  /**
   * Optional trailing accessory label rendered dimmed after the option
   * text (e.g. the custom-category distinction badge, Phase 5.1b) —
   * visual distinction never relies on the label text itself, and the
   * accessory is part of the accessibility label.
   */
  accessoryLabel?: string;
}

export interface SelectProps {
  label?: string;
  /** Currently selected option value; undefined shows the placeholder. */
  value?: string;
  options: SelectOption[];
  onChange: (value: string) => void;
  placeholder?: string;
  error?: string;
  /** Editor styling: semibold label in the primary text role. */
  emphasizeLabel?: boolean;
  /** Disabled: dimmed and non-interactive (e.g. unit while "to taste"). */
  disabled?: boolean;
  /** Marks the field as required with an asterisk on the label. */
  required?: boolean;
  testID?: string;
}

export interface Anchor {
  x: number;
  y: number;
  width: number;
  height: number;
}

const OPTION_HEIGHT = states.minTouchTarget;
const MAX_VISIBLE_OPTIONS = 5;
const GAP = spacing.xs;
const EDGE_MARGIN = spacing.lg;

export interface PopoverLayout {
  placement: 'below' | 'above';
  maxHeight: number;
  /** Absolute offset: `top` when below the field, `bottom` when above. */
  top?: number;
  bottom?: number;
}

/**
 * Where to put the option list relative to the field's window rect. It
 * opens below unless the space there (minus the keyboard) cannot show
 * the list and the space above is larger; the height is capped to what
 * actually fits, so the list scrolls internally instead of overflowing.
 */
export function computePopoverLayout(
  anchor: Anchor,
  windowHeight: number,
  keyboardHeight: number,
  optionCount: number,
): PopoverLayout {
  const needed = Math.min(optionCount, MAX_VISIBLE_OPTIONS) * OPTION_HEIGHT;
  const below = windowHeight - keyboardHeight - (anchor.y + anchor.height) - GAP - EDGE_MARGIN;
  const above = anchor.y - GAP - EDGE_MARGIN;
  const placeAbove = below < needed && above > below;
  const maxHeight = Math.max(OPTION_HEIGHT * 2, Math.min(needed, placeAbove ? above : below));
  return placeAbove
    ? { placement: 'above', maxHeight, bottom: windowHeight - anchor.y + GAP }
    : { placement: 'below', maxHeight, top: anchor.y + anchor.height + GAP };
}

/**
 * Labeled full-width dropdown. Options render in an overlay anchored to
 * the field (a transparent Modal positioned from the field's window
 * rect) so opening never changes the height of the surrounding form or
 * bottom sheet. The list opens upward when there is not enough room
 * below (keyboard included), scrolls internally, and closes on select,
 * outside tap or Android back. Pressed/expanded states use the brand
 * green; the selected option shows a soft green fill AND a check mark,
 * never color alone.
 */
export function Select({
  label,
  value,
  options,
  onChange,
  placeholder = '',
  error,
  emphasizeLabel,
  disabled,
  required,
  testID = 'select',
}: SelectProps) {
  const { colors } = useTheme();
  const { width: windowWidth, height: windowHeight } = useWindowDimensions();
  const fieldRef = useRef<HostInstance>(null);
  const [open, setOpen] = useState(false);
  const [anchor, setAnchor] = useState<Anchor>({
    x: 0,
    y: 0,
    width: windowWidth,
    height: OPTION_HEIGHT,
  });
  const current = options.find((o) => o.value === value);

  const openList = () => {
    setOpen(true);
    fieldRef.current?.measureInWindow((x, y, width, height) => {
      setAnchor({ x, y, width, height });
    });
  };
  const close = () => setOpen(false);

  const popover = computePopoverLayout(
    anchor,
    windowHeight,
    Keyboard.metrics()?.height ?? 0,
    options.length,
  );

  return (
    <View style={styles.wrapper}>
      {label ? <FieldLabel label={label} required={required} emphasis={emphasizeLabel} /> : null}
      <Pressable
        ref={fieldRef}
        collapsable={false}
        accessibilityRole="button"
        accessibilityLabel={label}
        accessibilityState={{ expanded: open, disabled: disabled ?? false }}
        disabled={disabled}
        onPress={openList}
        style={({ pressed }) => [
          styles.field,
          {
            backgroundColor: pressed || open ? colors.surfaceSecondary : colors.surface,
            borderColor: error ? colors.error : open ? colors.primary : colors.borderStrong,
            opacity: disabled ? 0.5 : 1,
          },
        ]}
        testID={`${testID}-field`}
      >
        <AppText
          variant="body"
          color={current ? 'text' : 'textSecondary'}
          style={styles.fieldText}
          testID={`${testID}-value`}
        >
          {current ? current.label : placeholder}
        </AppText>
        <ChevronDown
          size={iconSizes.md}
          strokeWidth={iconStrokeWidth}
          color={open ? colors.primary : colors.textSecondary}
          style={open && styles.chevronUp}
        />
      </Pressable>
      {error ? (
        <AppText
          variant="caption"
          color="error"
          style={styles.error}
          accessibilityLiveRegion="polite"
          testID={`${testID}-error`}
        >
          {error}
        </AppText>
      ) : null}

      <Modal
        visible={open}
        transparent
        animationType="fade"
        statusBarTranslucent
        navigationBarTranslucent
        onRequestClose={close}
        testID={`${testID}-popover`}
      >
        <Pressable
          style={StyleSheet.absoluteFill}
          onPress={close}
          accessibilityRole="button"
          accessibilityLabel={label}
          testID={`${testID}-backdrop`}
        />
        <View
          accessibilityViewIsModal
          style={[
            styles.list,
            popover.placement === 'above' ? { bottom: popover.bottom } : { top: popover.top },
            {
              left: anchor.x,
              width: anchor.width,
              maxHeight: popover.maxHeight,
              backgroundColor: colors.surface,
              borderColor: colors.primary,
            },
          ]}
        >
          <ScrollView nestedScrollEnabled keyboardShouldPersistTaps="handled">
            {options.map((option) => {
              const selected = option.value === value;
              return (
                <Pressable
                  key={option.value}
                  accessibilityRole="button"
                  accessibilityState={{ selected }}
                  accessibilityLabel={
                    option.accessoryLabel
                      ? `${option.label}, ${option.accessoryLabel}`
                      : option.label
                  }
                  onPress={() => {
                    onChange(option.value);
                    close();
                  }}
                  style={({ pressed }) => [
                    styles.option,
                    (selected || pressed) && { backgroundColor: colors.surfaceSecondary },
                  ]}
                  testID={`${testID}-option-${option.value}`}
                >
                  <AppText
                    variant={selected ? 'label' : 'body'}
                    color={selected ? 'primary' : 'text'}
                    style={styles.optionText}
                  >
                    {option.label}
                  </AppText>
                  {option.accessoryLabel ? (
                    <AppText
                      variant="caption"
                      color="textSecondary"
                      testID={`${testID}-accessory-${option.value}`}
                    >
                      {option.accessoryLabel}
                    </AppText>
                  ) : null}
                  {selected ? (
                    <Check
                      size={iconSizes.sm}
                      strokeWidth={iconStrokeWidth}
                      color={colors.primary}
                      testID={`${testID}-check-${option.value}`}
                    />
                  ) : null}
                </Pressable>
              );
            })}
          </ScrollView>
        </View>
      </Modal>
    </View>
  );
}

const styles = StyleSheet.create({
  wrapper: { gap: spacing.xs },
  field: {
    minHeight: states.minTouchTarget,
    borderWidth: 1,
    borderRadius: radii.md,
    paddingHorizontal: spacing.md,
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
  },
  fieldText: { flex: 1 },
  chevronUp: { transform: [{ rotate: '180deg' }] },
  list: {
    position: 'absolute',
    borderWidth: 1,
    borderRadius: radii.md,
    overflow: 'hidden',
    elevation: 6,
  },
  option: {
    minHeight: OPTION_HEIGHT,
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: spacing.md,
    gap: spacing.sm,
  },
  optionText: { flex: 1 },
  error: { marginLeft: spacing.xs },
});
