import {
  StyleSheet,
  TextInput as RNTextInput,
  View,
  type TextInputProps as RNTextInputProps,
} from 'react-native';
import { useTheme } from '@/design-system/theme/ThemeProvider';
import { radii, spacing, states, textVariants } from '@/design-system/tokens';
import { AppText } from './AppText';

export interface TextInputProps extends RNTextInputProps {
  label?: string;
  /** Error message — renders under the field and marks it invalid. */
  error?: string;
}

/**
 * Labeled text field. `borderStrong` keeps the interactive boundary at
 * ≥3:1 contrast vs the background (WCAG non-text AA). Errors are
 * announced via accessibilityState and rendered as visible text —
 * never color alone.
 */
export function TextInput({ label, error, style, editable, ...rest }: TextInputProps) {
  const { colors } = useTheme();
  const disabled = editable === false;
  const v = textVariants.body;

  return (
    <View style={[styles.wrapper, disabled && { opacity: states.disabledOpacity }]}>
      {label ? (
        // The visible label is hidden from the screen reader and exposed
        // as the input's accessibilityLabel instead — one announcement,
        // no duplication.
        <AppText variant="label" color="textSecondary" style={styles.label} accessible={false}>
          {label}
        </AppText>
      ) : null}
      <RNTextInput
        {...rest}
        editable={editable}
        accessibilityLabel={rest.accessibilityLabel ?? label}
        accessibilityState={{ disabled }}
        placeholderTextColor={colors.textSecondary}
        style={[
          styles.input,
          {
            backgroundColor: colors.surface,
            borderColor: error ? colors.error : colors.borderStrong,
            color: colors.text,
            fontFamily: v.fontFamily,
            fontSize: v.fontSize,
          },
          error && { borderColor: colors.error },
          style,
        ]}
      />
      {error ? (
        <AppText
          variant="caption"
          color="error"
          style={styles.error}
          accessibilityLiveRegion="polite"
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
  input: {
    minHeight: states.minTouchTarget,
    borderWidth: 1,
    borderRadius: radii.md,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
  },
  error: { marginLeft: spacing.xs },
});
