import { useState } from 'react';
import { Pressable, ScrollView, StyleSheet, View } from 'react-native';
import { Check, ChevronDown } from 'lucide-react-native';
import { useTheme } from '@/design-system/theme/ThemeProvider';
import { iconSizes, iconStrokeWidth, radii, spacing, states } from '@/design-system/tokens';
import { AppText } from './AppText';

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
  testID?: string;
}

/**
 * Labeled full-width dropdown. The option list expands inline under the
 * field — deliberately not a native Modal so it works inside sheets and
 * forms without stacking modal windows. Selection is announced via
 * accessibilityState plus a check mark, never color alone.
 */
export function Select({
  label,
  value,
  options,
  onChange,
  placeholder = '',
  error,
  testID = 'select',
}: SelectProps) {
  const { colors } = useTheme();
  const [open, setOpen] = useState(false);
  const current = options.find((o) => o.value === value);

  return (
    <View style={styles.wrapper}>
      {label ? (
        <AppText variant="label" color="textSecondary" style={styles.label} accessible={false}>
          {label}
        </AppText>
      ) : null}
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={label}
        accessibilityState={{ expanded: open }}
        onPress={() => setOpen(!open)}
        style={[
          styles.field,
          {
            backgroundColor: colors.surface,
            borderColor: error ? colors.error : colors.borderStrong,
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
          color={colors.textSecondary}
          style={open && styles.chevronUp}
        />
      </Pressable>
      {open ? (
        <View
          style={[styles.list, { backgroundColor: colors.surface, borderColor: colors.border }]}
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
                  style={[styles.option, selected && { backgroundColor: colors.surfaceSecondary }]}
                  testID={`${testID}-option-${option.value}`}
                >
                  <AppText variant="body" style={styles.optionText}>
                    {option.label}
                  </AppText>
                  {selected ? (
                    <Check
                      size={iconSizes.sm}
                      strokeWidth={iconStrokeWidth}
                      color={colors.primary}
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
  label: { marginLeft: spacing.xs },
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
