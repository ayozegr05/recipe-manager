import { useRef } from 'react';
import {
  StyleSheet,
  TextInput as RNTextInput,
  View,
  type TextInputProps as RNTextInputProps,
} from 'react-native';
import { useTheme } from '@/design-system/theme/ThemeProvider';
import { useFontsLoaded } from '@/design-system/fonts';
import { radii, spacing, states, textVariants } from '@/design-system/tokens';
import { AppText } from './AppText';
import { FieldLabel } from './FieldLabel';
import { useFocusReveal } from './KeyboardAvoidingLayout';

export interface TextInputProps extends RNTextInputProps {
  label?: string;
  /** Error message — renders under the field and marks it invalid. */
  error?: string;
  /** Read-only unit hint rendered inside the field's right edge (e.g. "min"). */
  suffix?: string;
  /** Editor styling: semibold label in the primary text role. */
  emphasizeLabel?: boolean;
  /** Marks the field as required with an asterisk on the label. */
  required?: boolean;
}

/**
 * Labeled text field. `borderStrong` keeps the interactive boundary at
 * ≥3:1 contrast vs the background (WCAG non-text AA). Errors are
 * announced via accessibilityState and rendered as visible text —
 * never color alone.
 */
export function TextInput({
  label,
  error,
  suffix,
  emphasizeLabel,
  required,
  style,
  editable,
  ...rest
}: TextInputProps) {
  const { colors } = useTheme();
  const fontsLoaded = useFontsLoaded();
  const reveal = useFocusReveal();
  const focused = useRef(false);
  const disabled = editable === false;
  const v = textVariants.body;

  return (
    <View style={[styles.wrapper, disabled && { opacity: states.disabledOpacity }]}>
      {label ? (
        // The visible label is hidden from the screen reader and exposed
        // as the input's accessibilityLabel instead — one announcement,
        // no duplication.
        <FieldLabel label={label} required={required} emphasis={emphasizeLabel} />
      ) : null}
      <View style={styles.inputWrap}>
        <RNTextInput
          {...rest}
          editable={editable}
          onFocus={(e) => {
            focused.current = true;
            rest.onFocus?.(e);
            reveal?.();
          }}
          onBlur={(e) => {
            focused.current = false;
            rest.onBlur?.(e);
          }}
          onContentSizeChange={(e) => {
            rest.onContentSizeChange?.(e);
            // A growing multiline field must keep its caret line visible.
            if (focused.current) reveal?.();
          }}
          accessibilityLabel={rest.accessibilityLabel ?? label}
          accessibilityState={{ disabled }}
          placeholderTextColor={colors.textSecondary}
          style={[
            styles.input,
            {
              backgroundColor: colors.surface,
              borderColor: error ? colors.error : colors.borderStrong,
              color: colors.text,
              // Same fallback contract as AppText: only name the custom
              // family when the faces actually loaded.
              fontFamily: fontsLoaded ? v.fontFamily : undefined,
              fontSize: v.fontSize,
            },
            suffix ? { paddingRight: spacing.xl + spacing.md } : null,
            error && { borderColor: colors.error },
            style,
          ]}
        />
        {suffix ? (
          <AppText variant="body" color="textSecondary" style={styles.suffix} accessible={false}>
            {suffix}
          </AppText>
        ) : null}
      </View>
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
  inputWrap: { justifyContent: 'center' },
  suffix: { position: 'absolute', right: spacing.md },
  input: {
    minHeight: states.minTouchTarget,
    borderWidth: 1,
    borderRadius: radii.md,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
  },
  error: { marginLeft: spacing.xs },
});
