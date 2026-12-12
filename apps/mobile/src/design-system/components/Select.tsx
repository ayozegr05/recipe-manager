import { useState } from 'react';
import { Pressable, ScrollView, StyleSheet, View } from 'react-native';
import { Check, ChevronDown } from 'lucide-react-native';
import { useTheme } from '@/design-system/theme/ThemeProvider';
import { iconSizes, iconStrokeWidth, radii, spacing, states } from '@/design-system/tokens';
import { AppText } from './AppText';
import { FieldLabel } from './FieldLabel';

export interface SelectOption {
  value: string;
  label: string;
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
  /** Marks the field as required with an asterisk on the label. */
  required?: boolean;
  testID?: string;
}

/**
 * Labeled full-width dropdown. The option list expands inline under the
 * field — deliberately not a native Modal so it works inside sheets and
 * forms without stacking modal windows. Pressed/expanded states use the
 * brand green (`primary` border, `surfaceSecondary` fill); the selected
 * option shows a soft green fill AND a check mark, never color alone.
 */
export function Select({
  label,
  value,
  options,
  onChange,
  placeholder = '',
  error,
  emphasizeLabel,
  required,
  testID = 'select',
}: SelectProps) {
  const { colors } = useTheme();
  const [open, setOpen] = useState(false);
  const current = options.find((o) => o.value === value);

  return (
    <View style={styles.wrapper}>
      {label ? <FieldLabel label={label} required={required} emphasis={emphasizeLabel} /> : null}
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={label}
        accessibilityState={{ expanded: open }}
        onPress={() => setOpen(!open)}
        style={({ pressed }) => [
          styles.field,
          {
            backgroundColor: pressed || open ? colors.surfaceSecondary : colors.surface,
            borderColor: error ? colors.error : open ? colors.primary : colors.borderStrong,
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
      {open ? (
        <View
          style={[styles.list, { backgroundColor: colors.surface, borderColor: colors.primary }]}
        >
          <ScrollView style={styles.listScroll} nestedScrollEnabled>
            {options.map((option) => {
              const selected = option.value === value;
              return (
                <Pressable
                  key={option.value}
                  accessibilityRole="button"
                  accessibilityState={{ selected }}
                  onPress={() => {
                    onChange(option.value);
                    setOpen(false);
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
      ) : null}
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
    borderWidth: 1,
    borderRadius: radii.md,
    overflow: 'hidden',
  },
  listScroll: { maxHeight: 5 * states.minTouchTarget },
  option: {
    minHeight: states.minTouchTarget,
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: spacing.md,
    gap: spacing.sm,
  },
  optionText: { flex: 1 },
  error: { marginLeft: spacing.xs },
});
