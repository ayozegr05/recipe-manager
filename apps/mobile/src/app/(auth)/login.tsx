import { useEffect, useRef, useState } from 'react';
import { StyleSheet, View } from 'react-native';
import { router, type Href } from 'expo-router';
import { dismissAuthFlow } from '@/features/auth/auth-modal';
import { useI18n } from '@/i18n';
import { spacing } from '@/design-system/tokens';
import {
  AppText,
  Button,
  KeyboardAvoidingLayout,
  KeyboardScrollView,
  Screen,
  TextInput,
} from '@/design-system/components';
import { useAuth } from '@/features/auth/AuthProvider';
import { PasswordField } from '@/features/auth/PasswordField';
import {
  emailError,
  messageForResult,
  passwordError,
  type FormMessage,
} from '@/features/auth/auth-form';

type Errors = Partial<Record<FormMessage['field'], FormMessage>>;

export default function LoginScreen() {
  const { t } = useI18n();
  const auth = useAuth();
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [errors, setErrors] = useState<Errors>({});
  const [submitting, setSubmitting] = useState(false);
  const inFlight = useRef(false);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const text = (m?: FormMessage) => (m ? t(m.key, m.params) : undefined);

  const submit = async () => {
    if (inFlight.current) return; // double-tap guard
    const invalid = [emailError(email), passwordError(password)].filter(
      (m): m is FormMessage => m !== null,
    );
    if (invalid.length) {
      setErrors(Object.fromEntries(invalid.map((m) => [m.field, m])));
      return;
    }
    inFlight.current = true;
    setErrors({});
    setSubmitting(true);
    try {
      const result = await auth.signIn(email.trim().toLowerCase(), password);
      if (result.kind === 'ok' || result.kind === 'already-authenticated') {
        dismissAuthFlow();
        return;
      }
      const message = messageForResult(result);
      if (mounted.current && message) setErrors({ [message.field]: message });
    } finally {
      inFlight.current = false;
      if (mounted.current) setSubmitting(false);
    }
  };

  return (
    <Screen edges={['left', 'right', 'bottom']}>
      <KeyboardAvoidingLayout>
        <KeyboardScrollView contentContainerStyle={styles.content}>
          <View style={styles.form}>
            <TextInput
              label={t('auth.field.email')}
              required
              value={email}
              onChangeText={setEmail}
              placeholder={t('auth.field.emailPlaceholder')}
              keyboardType="email-address"
              autoCapitalize="none"
              autoCorrect={false}
              autoComplete="email"
              textContentType="emailAddress"
              returnKeyType="next"
              editable={!submitting}
              error={text(errors.email)}
            />
            <PasswordField
              label={t('auth.field.password')}
              value={password}
              onChangeText={setPassword}
              autoComplete="current-password"
              returnKeyType="go"
              onSubmitEditing={submit}
              editable={!submitting}
              error={text(errors.password)}
            />
            {errors.form ? (
              <AppText variant="body" color="error" accessibilityLiveRegion="polite">
                {text(errors.form)}
              </AppText>
            ) : null}
            <Button
              title={submitting ? t('auth.signIn.submitting') : t('auth.signIn.submit')}
              size="lg"
              loading={submitting}
              onPress={submit}
            />
          </View>

          <AppText variant="caption" color="textSecondary" style={styles.or}>
            {`─── ${t('auth.or')} ───`}
          </AppText>
          <Button
            title={t('auth.register.title')}
            variant="ghost"
            size="lg"
            disabled={submitting}
            onPress={() => router.replace('/register' as Href)}
          />
          <AppText variant="caption" color="textSecondary" style={styles.note}>
            {t('auth.localDataNote')}
          </AppText>
        </KeyboardScrollView>
      </KeyboardAvoidingLayout>
    </Screen>
  );
}

const styles = StyleSheet.create({
  content: { paddingVertical: spacing.lg, gap: spacing.lg },
  form: { gap: spacing.md },
  or: { textAlign: 'center' },
  note: { textAlign: 'center' },
});
