import { Stack } from 'expo-router';
import { X } from 'lucide-react-native';
import { useI18n } from '@/i18n';
import { useTheme } from '@/design-system/theme/ThemeProvider';
import { useFontsLoaded } from '@/design-system/fonts';
import { IconButton } from '@/design-system/components';
import { dismissAuthFlow } from '@/features/auth/auth-modal';

/** Modal auth flow (guest-first: reachable only from Settings → Account). */
export default function AuthLayout() {
  const { t } = useI18n();
  const { colors } = useTheme();
  const fontsLoaded = useFontsLoaded();
  return (
    <Stack
      screenOptions={{
        headerStyle: { backgroundColor: colors.background },
        headerTintColor: colors.text,
        headerTitleStyle: { fontFamily: fontsLoaded ? 'Lora_600SemiBold' : undefined },
        contentStyle: { backgroundColor: colors.background },
        headerRight: () => (
          <IconButton
            icon={X}
            tone="text"
            accessibilityLabel={t('common.close')}
            onPress={dismissAuthFlow}
          />
        ),
      }}
    >
      <Stack.Screen name="login" options={{ title: t('auth.signIn.title') }} />
      <Stack.Screen name="register" options={{ title: t('auth.register.title') }} />
    </Stack>
  );
}
