import { useState } from 'react';
import { StyleSheet, View, type TextInputProps as RNTextInputProps } from 'react-native';
import { Eye, EyeOff } from 'lucide-react-native';
import { useI18n } from '@/i18n';
import { spacing } from '@/design-system/tokens';
import { FieldLabel, IconButton, TextInput } from '@/design-system/components';

export interface PasswordFieldProps extends Pick<
  RNTextInputProps,
  | 'value'
  | 'onChangeText'
  | 'autoComplete'
  | 'returnKeyType'
  | 'onSubmitEditing'
  | 'editable'
  | 'testID'
> {
  label: string;
  error?: string;
}

/**
 * Password input with a SEPARATE eye IconButton (the design-system
 * TextInput `suffix` is a read-only string, not an interactive control).
 * The input's accessibilityLabel stays the visible label; the toggle
 * announces "Show/Hide password" and exposes its state.
 */
export function PasswordField({ label, error, ...input }: PasswordFieldProps) {
  const { t } = useI18n();
  const [visible, setVisible] = useState(false);
  return (
    <View>
      <FieldLabel label={label} required />
      <View style={styles.row}>
        <View style={styles.field}>
          <TextInput
            {...input}
            accessibilityLabel={label}
            error={error}
            secureTextEntry={!visible}
            autoCapitalize="none"
            autoCorrect={false}
            textContentType="password"
          />
        </View>
        <IconButton
          icon={visible ? EyeOff : Eye}
          accessibilityLabel={visible ? t('auth.field.hidePassword') : t('auth.field.showPassword')}
          accessibilityState={{ selected: visible }}
          tone="textSecondary"
          onPress={() => setVisible((v) => !v)}
        />
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  row: { flexDirection: 'row', alignItems: 'flex-start', gap: spacing.xs },
  field: { flex: 1 },
});
