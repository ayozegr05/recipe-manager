import { StyleSheet } from 'react-native';
import { useFontsLoaded } from '@/design-system/fonts';
import { fontFamily, spacing } from '@/design-system/tokens';
import { AppText } from './AppText';

export interface FieldLabelProps {
  label: string;
  /** Appends a required-field asterisk. */
  required?: boolean;
  /**
   * Editor emphasis: Inter semibold in the primary `text` role. Default
   * keeps the original muted secondary label used across the app.
   */
  emphasis?: boolean;
}

/**
 * Visible field label. Hidden from the screen reader — the owning input
 * exposes the same text as its accessibilityLabel, so announcing it twice
 * would only add noise.
 */
export function FieldLabel({ label, required = false, emphasis = false }: FieldLabelProps) {
  const fontsLoaded = useFontsLoaded();
  return (
    <AppText
      variant="label"
      color={emphasis ? 'text' : 'textSecondary'}
      style={[styles.label, emphasis && fontsLoaded && { fontFamily: fontFamily.interSemiBold }]}
      accessible={false}
    >
      {required ? `${label} *` : label}
    </AppText>
  );
}

const styles = StyleSheet.create({
  label: { marginLeft: spacing.xs },
});
